import { type ModelConfig, type Tier } from "../../../packages/model-settings/index.ts";
import { mkdir, chmod } from "node:fs/promises";
import { resolve } from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import Ajv from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { ulid, toLocalIso } from "../../../packages/record/index.ts";
import { hubModeOf, type HubMode } from "../hub-json.ts";
import { isCliProvider, loadModelFile, ModelConfigError, readKey as defaultReadKey, SERVER_CLI_ERROR } from "./config.ts";
import { revision, slotFor } from "./credentials.ts";
import { claudeCLI } from "./claude-cli.ts";
import { codexCLI } from "./codex-cli.ts";
import { httpComplete } from "./http.ts";
import { beginMacSummary, beginWindowsSummary, writesSummary } from "./mac-summary.ts";
import { classifyModelError, modelErrorCategory, ModelError, type ModelErrorCode } from "./error-category.ts";
import { TruncatedModelResponse } from "./process.ts";
import conversationContract from "../distill/prompts/conversation-summary.json";
import type { RuntimeLog } from "../runtime-log.ts";
import type { BackendContext, LLMRequest, LLMResult as BaseLLMResult, ReadKey, Spawn, UsageRow } from "./types.ts";
export type { LLMRequest, UsageRow, ReadKey, Spawn } from "./types.ts";

type RetryFailure = { error: ModelErrorCode; retryAfterMs?: number };
export type LLMResult<T> = BaseLLMResult<T> & { conversationRetryFailure?: RetryFailure };

const conversationGlobalErrors = new Set([
  "auth", "key_unbound", "config_error", "rate_limited", "quota",
  "cli_missing", "cli_not_logged_in", "cli_outdated", "cli_model_unavailable", "cli_runtime_missing",
]);

export function conversationPausesForError(code: ModelErrorCode): boolean {
  return conversationGlobalErrors.has(modelErrorCategory(code));
}

/**
 * 不强制 schema 的 HTTP 服务（MiniMax 等）常见的小偏差，在校验前按 schema 修补（2026-11-18）：
 * 去掉 additionalProperties=false 时多出的字段；枚举不收 "" 但收 null 时把 "" 改成 null；超出 maxItems 的列表截断。
 * 不改文字内容，超长等其他问题仍交给校验和重试。
 */
export function repairToSchema(value: unknown, schema: any): unknown {
  if (!schema || typeof schema !== "object") return value;
  if (value === "" && Array.isArray(schema.enum) && schema.enum.includes(null) && !schema.enum.includes("")) return null;
  if (Array.isArray(value)) {
    const items = schema.items ? value.map(v => repairToSchema(v, schema.items)) : value;
    return typeof schema.maxItems === "number" && items.length > schema.maxItems ? items.slice(0, schema.maxItems) : items;
  }
  if (value && typeof value === "object" && schema.properties && typeof schema.properties === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k in schema.properties) out[k] = repairToSchema(v, schema.properties[k]);
      else if (schema.additionalProperties !== false) out[k] = v;
    }
    return out;
  }
  return value;
}

/** 单次调用上限。默认仍是 180 秒；当天整理输入最长，MiniMax 一次 35–70 秒、偶尔超过 180 秒（2026-11-18），单独放宽到 300 秒。 */
export const MAX_TIMEOUT_MS = 300_000;
// 跨实例共用队列，失败不会堵塞后续调用。
let queue: Promise<unknown> = Promise.resolve();
function conversationFormatProblem(error: unknown, prompt: typeof conversationContract.zh): string | null {
  if (error instanceof TruncatedModelResponse) return prompt.truncated;
  switch (modelErrorCategory(classifyModelError(error))) {
    case "invalid_json": return prompt.invalidJson;
    case "schema_mismatch": return prompt.invalidFormat;
    default: return null;
  }
}

/** configs：不传时每次调用都重新读 models.json（改完下一次调用即生效）；设置页"测试连接"用它传入未保存的配置。 */
export function createLLM(options: { dataDir: string; recordUsage: (row: UsageRow) => void | Promise<void>; journal?: RuntimeLog; readKey?: ReadKey; spawn?: Spawn; configs?: () => Promise<Record<Tier, ModelConfig>>; mode?: HubMode }) {
  const mode = () => options.mode ?? hubModeOf();
  const getFile = async () => options.configs ? { tiers: await options.configs() } : loadModelFile(options.dataDir, { mode: mode() });
  async function execute<T>(req: LLMRequest): Promise<LLMResult<T>> {
    const start = performance.now();
    const row: UsageRow = { id: ulid(), at: toLocalIso(Date.now()), tier: req.tier, task: req.task ?? null, provider: "", model: "", input_chars: Array.from(req.system).length + Array.from(req.prompt).length, output_chars: 0, input_tokens: null, output_tokens: null, ms: 0, ok: 0, error: null };
    const metrics = { outputChars: 0, inputTokens: null as number | null, outputTokens: null as number | null };
    let data: unknown, validated = false, retryAfterMs: number | undefined;
    let summaryModelKey: string | undefined;
    let conversationRetryFailure: RetryFailure | undefined;
    let endSummary: (() => void) | undefined;
    const identity = options.journal ? { call_id: row.id } : {};
    try {
      const file = await getFile();
      if (req.task === "project" || req.task === "thread_brief" || req.task === "project_brief") summaryModelKey = revision(file);
      const config = file.tiers[req.tier];
      if (!config) throw new Error("不支持的模型档位");
      if (mode() === "server" && isCliProvider(config.provider)) throw new ModelConfigError(SERVER_CLI_ERROR);
      row.provider = config.provider; row.model = config.model;
      const timeoutMs = req.timeoutMs ?? 180_000;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) throw new ModelError("bad_request");
      const ajv = (req.schema as { $schema?: string }).$schema?.includes("2020-12") ? new Ajv2020({ strict: false, allErrors: true }) : new Ajv({ strict: false, allErrors: true });
      (addFormats as unknown as (a: unknown) => void)(ajv);
      let validate;
      try { validate = ajv.compile(req.schema); } catch { throw new Error("请求 schema 无效"); }
      const cwd = resolve(options.dataDir, "distill-work");
      await mkdir(cwd, { recursive: true, mode: 0o700 }); await chmod(cwd, 0o700);
      let observer;
      try { observer = options.journal?.begin(row.id,req,config); }
      catch (error) { throw error instanceof ModelError ? error : new ModelError("usage_record_failed"); }
      const ctx: BackendContext = { req, config, cwd, timeoutMs, metrics, observer, spawn: options.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts)) };
      const beginSummary = process.platform === "darwin" ? () => beginMacSummary(options.dataDir)
        : process.platform === "win32" ? beginWindowsSummary : undefined;
      if (beginSummary && mode() === "mac" && observer && writesSummary(req.task)) {
        // Start at the first actual send. A retry belongs to the same summary.
        ctx.observer = { ...observer, request(transport, payload) {
          observer.request(transport, payload);
          endSummary ??= beginSummary();
        } };
      }
      const http = config.provider === "anthropic" || config.provider === "openai-compatible";
      const call = async (c: BackendContext) => {
        const raw = config.provider === "claude-cli" ? await claudeCLI(c) : config.provider === "codex-cli" ? await codexCLI(c) :
          await httpComplete(c, async () => {
            // Injected drafts provide their own key resolver. Resolve every production retry
            // against the latest bindings, always using the request's original destination.
            const injected = options.configs && options.readKey;
            const stored = injected ? file : await loadModelFile(options.dataDir, { mode: mode() });
            const slot = slotFor(stored, config);
            const read = options.readKey ?? defaultReadKey;
            try { return await read(slot); }
            catch (error) {
              if (injected || options.configs) throw error;
              // Key rotation may have retired this account between the file and Keychain reads.
              const latest = slotFor(await loadModelFile(options.dataDir, { mode: mode() }), config);
              if (slot === latest) throw error;
              return read(latest);
            }
          });
        // 先按任务规整（会把旧字段转成 schema 里的字段），再按 schema 修补。
        const out = req.normalizeOutput ? req.normalizeOutput(raw) : raw;
        return http ? repairToSchema(out, req.schema) : out;
      };
      const conversation = req.task === "conversation_summary"
        ? req.system.startsWith(conversationContract.en.systemLines[0]!) ? conversationContract.en : conversationContract.zh
        : null;
      let formatProblem: string | null = null;
      try { data = await call(ctx); }
      catch (error) {
        formatProblem = conversation && conversationFormatProblem(error, conversation);
        if (!formatProblem) throw error;
        if (timeoutMs - (performance.now() - start) < 1_000) throw error;
      }
      // HTTP 接口（如经 Anthropic 兼容接口接入的 MiniMax）不强制 maxLength 等约束，偶尔超长就整次作废。
      // 把不合格的位置（只有路径和规则，不含内容）告诉模型重试一次；两次的用量合计。
      // CLI 后端自己强制 schema，只有允许纯文本回退的任务也重试本地 schema 校验失败。
      // 通过 schema 但 recheck 报问题（如概述字数）时任何后端都重试一次；重试不合格、出错或时间不够时用第一次的。
      const valid = !formatProblem && validate(data);
      let problem = valid ? req.recheck?.(data) ?? null : formatProblem;
      if (!valid && !problem && (http || req.plainTextField || conversation)) {
        if (conversation) problem = conversation.invalidFormat;
        else {
          const errors = (validate.errors ?? []).map(e => `${e.instancePath || "/"} ${e.message ?? "不符合"}`);
          problem = `不符合 JSON schema：${[...new Set(errors)].slice(0, 8).join("；")}`;
        }
      }
      // 两次共用 timeoutMs，免得一次调用占住串行队列两倍时间。
      const remainingMs = timeoutMs - (performance.now() - start);
      if (problem && (conversation ? remainingMs >= 1_000 : !valid || remainingMs >= 15_000)) {
        const first = { ...metrics }, firstData = data;
        // 后端只在拿到用量时写 metrics；清零后再合计，第二次缺用量时不会把第一次的记两遍。
        Object.assign(metrics, { outputChars: 0, inputTokens: null, outputTokens: null });
        try {
          const instruction = conversation
            ? conversation.retryInstruction.replace("{reason}", problem)
            : `上一次输出：${problem}。修正这些问题后重新完整输出。`;
          data = await call({ ...ctx, timeoutMs: Math.max(1_000, remainingMs), req: { ...req, prompt: `${req.prompt}\n\n${instruction}` } });
          if (valid && (!validate(data) || req.recheck?.(data, firstData))) data = firstData;
        } catch (error) {
          if (!valid) throw error;
          if (conversation) {
            const code = classifyModelError(error);
            const category = modelErrorCategory(code);
            if (category === "content_refused" || category === "usage_record_failed") throw error;
            // A conversation recheck accepts an overlong reply on the second pass
            // only if it has a usable four-sentence prefix.
            if (req.recheck?.(firstData, firstData) !== null && !conversationFormatProblem(error, conversation)) throw error;
            if (conversationPausesForError(code)) {
              conversationRetryFailure = { error: code, retryAfterMs: error instanceof ModelError ? error.retryAfterMs : undefined };
            }
          }
          data = firstData;
        } finally {
          const sum = (a: number | null, b: number | null) => a === null && b === null ? null : (a ?? 0) + (b ?? 0);
          metrics.inputTokens = sum(first.inputTokens, metrics.inputTokens); metrics.outputTokens = sum(first.outputTokens, metrics.outputTokens);
          metrics.outputChars += first.outputChars;
        }
      }
      if (!validate(data)) throw new ModelError("schema_mismatch");
      validated = true;
      row.ok = 1;
      row.error = conversationRetryFailure?.error ?? null;
    } catch (error) {
      row.error = classifyModelError(error);
      if (error instanceof ModelError) retryAfterMs = error.retryAfterMs;
    } finally {
      endSummary?.();
    }
    row.ms = Math.round(performance.now() - start);
    row.output_chars = metrics.outputChars; row.input_tokens = metrics.inputTokens; row.output_tokens = metrics.outputTokens;
    // Settings need to see the provider failure even when there is validated output to apply.
    try { await options.recordUsage(conversationRetryFailure ? { ...row, ok: 0 } : row); }
    catch { row.ok = 0; row.error = "usage_record_failed"; }
    try { options.journal?.finish(row,validated); }
    catch { return { ok: false, error: "usage_record_failed", ms: row.ms, ...identity }; }
    return row.ok ? { ok: true, data: data as T, ms: row.ms, ...identity,
      ...(summaryModelKey ? { summaryModelKey } : {}),
      ...(conversationRetryFailure ? { conversationRetryFailure } : {}) }
      : { ok: false, error: row.error!, ms: row.ms, ...(retryAfterMs === undefined ? {} : { retryAfterMs }), ...identity };
  }
  return {
    async summaryModelKey(): Promise<string | null> {
      try { return revision(await getFile()); }
      catch { return null; } // A missing configuration must never look like a cache hit.
    },
    async conversationModelKey(): Promise<string | null> {
      try { return JSON.stringify((await getFile()).tiers.minute); }
      catch { return null; } // Let the normal model call report the configuration failure.
    },
    complete<T>(req: LLMRequest): Promise<LLMResult<T>> {
      const result = queue.then(() => execute<T>(req));
      queue = result.catch(() => {});
      return result;
    },
  };
}
