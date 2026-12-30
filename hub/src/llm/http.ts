import { isLoopback } from "../../../packages/model-settings/index.ts";
import { openAIRequestRule } from "../../../packages/model-settings/openai-presets.ts";
import { observeRequest, parseModelOutput, stripLeadingThinking, tokens, TruncatedModelResponse } from "./process.ts";
import { contentRefused, httpModelError, ModelError, modelErrorCategory } from "./error-category.ts";
import type { BackendContext } from "./types.ts";
import { modelBase } from "./credentials.ts";
import { proxiedFetch, proxyFor } from "../net/system-proxy.ts";

// 思考型模型（如经 Anthropic 兼容接口接入的 MiniMax）的思考 token 也算在输出里，8192 对当天整理偏紧（2026-11-18）。
const ANTHROPIC_MAX_TOKENS = 16384;
// 同一中转地址下不同模型的结构化输出能力可能不同，按地址和模型记住降级。
const noResponseFormat = new Set<string>();
const SCHEMA_NOTE = "只输出一个 JSON 对象，必须符合下面的 JSON Schema：键名照抄，必填字段都要有，不加别的字段，枚举只能从给定值里选，遵守长度和条数上限。";

function errorHints(body: any): unknown[] {
  return [body?.error?.type, body?.error?.code, body?.type, body?.base_resp?.status_msg];
}

export async function httpComplete(ctx: BackendContext, readKey: () => string | Promise<string>): Promise<unknown> {
  const anthropic = ctx.config.provider === "anthropic";
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new ModelError("timeout")); }, ctx.timeoutMs);
  });
  let networkDetail = "The connection to the model service failed.";
  try {
    return await Promise.race([deadline, (async () => {
      const local = isLoopback(ctx.config.base_url);
      const key = local ? "" : await Promise.resolve().then(readKey).catch(error => {
        if (error instanceof ModelError && error.code === "key_unbound") throw error;
        throw new ModelError("auth");
      });
      if (controller.signal.aborted) throw new ModelError("timeout");
      if (!local && !key.trim()) throw new ModelError("auth");
      // 用户常把完整接口地址填进来（如 …/v1/chat/completions，2026-11-18 设置页 404），去掉末尾的接口路径再拼。
      const base = modelBase(ctx.config);
      const formatKey = JSON.stringify([base, ctx.config.model]);
      const preset = anthropic ? undefined : openAIRequestRule(base, ctx.config.model);
      // 连接测试不用采样和思考参数，但也要使用服务接受的 JSON 格式。
      const rule = ctx.req.task === "connection_test" ? undefined : preset;
      const requestBody = anthropic ? {
          model: ctx.config.model, max_tokens: ANTHROPIC_MAX_TOKENS, system: ctx.req.system, messages: [{ role: "user", content: ctx.req.prompt }],
          tools: [{ name: "emit_result", description: "返回符合 schema 的结果", input_schema: ctx.req.schema }], tool_choice: { type: "tool", name: "emit_result" },
        } : {
          // 有的兼容服务（MiniMax 等）不读 response_format，模型看不到格式要求；schema 同时写进系统提示。
          model: ctx.config.model, messages: [{ role: "system", content: `${ctx.req.system}\n\n${SCHEMA_NOTE}\n${JSON.stringify(ctx.req.schema)}` }, { role: "user", content: ctx.req.prompt }],
          ...(ctx.config.reasoning_effort === undefined ? {} : { reasoning_effort: ctx.config.reasoning_effort }),
          response_format: preset?.parameters.response_format ?? { type: "json_schema", json_schema: { name: "result", strict: true, schema: ctx.req.schema } },
        } as Record<string, unknown>;
      if (rule) {
        delete requestBody.reasoning_effort;
        for (const field of rule.omit) delete requestBody[field];
        Object.assign(requestBody, rule.parameters);
      }
      if (rule?.omit_response_format || noResponseFormat.has(formatKey)) delete requestBody.response_format;
      const target = new URL(`${base}/${anthropic ? "messages" : "chat/completions"}`);
      const send = (body: Record<string, unknown>) => {
        observeRequest(ctx, "api", body);
        const proxy = proxyFor(target);
        return proxiedFetch(target, {
          method: "POST", signal: controller.signal, redirect: "error",
          headers: { "content-type": "application/json", ...(anthropic ? { "x-api-key": key, "anthropic-version": "2023-06-01" } : local ? {} : { authorization: `Bearer ${key}` }) },
          body: JSON.stringify(body),
        }, proxy ?? false).catch(() => {
          if (proxy) {
            const { hostname, port, protocol } = new URL(proxy);
            networkDetail = `Could not connect to proxy ${hostname}:${port || (protocol === "https:" ? "443" : "80")}.`;
          } else {
            networkDetail = `Could not connect to model service at ${target.host}.`;
          }
          throw new ModelError("network");
        });
      };
      const receive = async (body: Record<string, unknown>) => {
        const response = await send(body);
        const text = await response.text().catch(() => { throw new ModelError("network"); });
        if (controller.signal.aborted) throw new ModelError("timeout");
        try { ctx.observer?.response(text, key); } catch { throw new ModelError("usage_record_failed"); }
        ctx.metrics.outputChars = Array.from(text).length;
        let parsed: any;
        try { parsed = JSON.parse(text); } catch { if (response.ok) throw new ModelError("invalid_json"); }
        if (contentRefused(parsed)) return { response, parsed, error: new ModelError(`content_refused:${response.status}`) };
        const failed = !response.ok || parsed?.error ||
          (parsed?.base_resp?.status_code != null && parsed.base_resp.status_code !== 0);
        return { response, parsed, error: failed ? httpModelError(response.status, errorHints(parsed), response.headers.get("retry-after")) : null };
      };
      let reply = await receive(requestBody);
      if (!anthropic && reply.response.status === 400 && reply.error && modelErrorCategory(reply.error.code) === "bad_request" && "response_format" in requestBody) {
        // schema 已经写进系统提示，去掉 response_format 再发一次；仍失败则照常报错。
        const { response_format: _dropped, ...plain } = requestBody;
        reply = await receive(plain);
        if (!reply.error) noResponseFormat.add(formatKey);
      }
      if (reply.error) throw reply.error;
      const body = reply.parsed;
      const u = body?.usage ?? {};
      // Anthropic 格式的 input_tokens 只是未命中缓存的部分，真实输入量要加上缓存读写（与 claude-cli 一致）。
      ctx.metrics.inputTokens = tokens(anthropic
        ? [u.input_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens].reduce((n: number, v: unknown) => n + (typeof v === "number" ? v : 0), 0)
        : u.prompt_tokens);
      ctx.metrics.outputTokens = tokens(anthropic ? body?.usage?.output_tokens : body?.usage?.completion_tokens);
      if (anthropic) {
        if (body.stop_reason === "max_tokens") throw new TruncatedModelResponse();
        const tool = body?.content?.find((part: any) => part.type === "tool_use" && part.name === "emit_result");
        if (!tool && ctx.req.plainTextField && body.stop_reason === "end_turn") {
          const parts: { type: string; text?: string }[] = body.content ?? [];
          const text = parts.filter(part => part.type === "text" && typeof part.text === "string").map(part => part.text).join("\n");
          ctx.metrics.outputChars = Array.from(text).length;
          return parseModelOutput(text, ctx.req.plainTextField);
        }
        if (!tool || body.stop_reason !== "tool_use") throw new ModelError("schema_mismatch");
        ctx.metrics.outputChars = Array.from(JSON.stringify(tool.input)).length;
        return tool.input;
      }
      const choice = body?.choices?.[0];
      if (choice?.finish_reason === "length") throw new TruncatedModelResponse();
      if (choice?.finish_reason !== "stop" || choice.message?.refusal || typeof choice.message?.content !== "string") throw new ModelError("schema_mismatch");
      ctx.metrics.outputChars = Array.from(choice.message.content).length;
      // 部分思考型模型把思考过程用 <think> 包在正文开头。
      return parseModelOutput(stripLeadingThinking(choice.message.content), ctx.req.plainTextField);
    })()]);
  } catch (error) {
    const failure = controller.signal.aborted ? new ModelError("timeout") : error;
    // 有响应的服务错误已进快照。这里只补没有响应正文时的固定说明。
    if (failure instanceof ModelError && (failure.code === "timeout" || failure.code === "network")) {
      const detail = failure.code === "timeout" ? "The model service did not reply before the time limit." : networkDetail;
      try { ctx.observer?.failure?.(detail); } catch { throw new ModelError("usage_record_failed"); }
    }
    throw failure;
  } finally { clearTimeout(timer); }
}
