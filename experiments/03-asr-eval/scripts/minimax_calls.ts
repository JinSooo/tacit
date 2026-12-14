// Explicit, metered replay. Only the fingerprinted public/fictional benchmark is allowed.
// Use the Mac's current minute-tier model, destination binding, request rules and response parser.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dataDirOf } from "../../../packages/platform/paths.ts";
import { loadModelFile, readKey } from "../../../hub/src/llm/config.ts";
import { modelBase, slotFor } from "../../../hub/src/llm/credentials.ts";
import { ModelError, modelErrorCategory } from "../../../hub/src/llm/error-category.ts";
import { httpComplete } from "../../../hub/src/llm/http.ts";
import type { LLMRequest } from "../../../hub/src/llm/types.ts";

const model = "MiniMax-M3.1-Flash";
const corpusHash = "2ce7496797ba962cfa3011321e278160321bbf34cf28cf0f38880bee4afe3dfc";
export type Trial = { id: string; req: LLMRequest };
type Inputs = {
  system: string;
  terms: string[];
  prompts: { text: string[]; context: string[] };
  drafts: string[];
  fast: string[];
};

process.umask(0o077);
export const root = process.argv[2]!;
export function inputs(): Inputs {
  const blob = readFileSync(join(root, "test-cases.json"));
  if (createHash("sha256").update(blob).digest("hex") !== corpusHash)
    throw new Error("Expected the fixed ASR test cases. Nothing sent.");
  return JSON.parse(blob.toString());
}

export async function run(trials: Trial[], name: string) {
  // Never copy the credential to env, a subprocess, the transcript directory or stdout.
  const file = await loadModelFile(dataDirOf());
  const config = file.tiers.minute;
  if (
    config.provider !== "openai-compatible" ||
    config.model !== model ||
    modelBase(config) !== "https://api.minimax.cn/v1"
  )
    throw new Error("Expected the configured MiniMax endpoint");
  const key = await readKey(slotFor(file, config));
  const log = join(root, name + ".jsonl");
  const previous = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((s) => JSON.parse(s))
    : [];
  const hash = (t: Trial) => createHash("sha256").update(JSON.stringify(t.req)).digest("hex");
  const transient = new Set(["rate_limited", "server_error", "timeout", "network", "invalid_json"]);
  const counts = new Map<string, number>();
  for (const r of previous) counts.set(r.id, (counts.get(r.id) ?? 0) + 1);
  const last = new Map(previous.map((r) => [r.id, r]));
  const pendingAttempts = (id: string) => (counts.get(id) ?? 0) < 3;
  const pending = trials.filter((t) => {
    const r = last.get(t.id);
    if (r && r.hash !== hash(t)) throw new Error("Inputs changed");
    return !r || (transient.has(r.error) && pendingAttempts(t.id));
  });
  let index = 0,
    completed = 0,
    halt = false,
    failed = 0,
    consecutive = 0;
  const start = performance.now();
  let next = 0;
  async function worker() {
    while (!halt && index < pending.length) {
      const t = pending[index++]!;
      // Space starts across both workers. A throttled response pauses the entire queue.
      while (!halt && Date.now() < next) await Bun.sleep(next - Date.now());
      if (halt) return;
      next = Date.now() + 1600;
      counts.set(t.id, (counts.get(t.id) ?? 0) + 1);
      const begin = performance.now();
      const metrics = { outputChars: 0, inputTokens: null, outputTokens: null };
      let cached: number | null = null,
        exact = false,
        error = "",
        result: unknown;
      let status: number | null = null;
      let providerCode: number | null = null;
      try {
        result = await httpComplete(
          {
            req: t.req,
            config,
            metrics,
            cwd: root,
            timeoutMs: 90_000,
            spawn() {
              throw new Error("CLI disabled");
            },
            observer: {
              request() {},
              response(body) {
                let reply;
                try {
                  reply = JSON.parse(body);
                } catch {
                  return;
                }
                const code = reply?.base_resp?.status_code ?? reply?.error?.code;
                if (Number.isSafeInteger(code)) providerCode = code;
                exact = reply.model === model;
                const n = reply.usage?.prompt_tokens_details?.cached_tokens;
                if (Number.isSafeInteger(n)) cached = n;
              },
            },
          },
          () => key,
        );
        if (!exact || JSON.stringify(result).includes(key)) {
          halt = true;
          error = "unexpected_response";
        }
      } catch (cause) {
        error = cause instanceof ModelError ? modelErrorCategory(cause.code) : "unknown";
        if (cause instanceof ModelError) status = Number(cause.code.split(":")[1]) || null;
        if (error === "rate_limited") {
          const delay = Math.max(65_000, (cause instanceof ModelError && cause.retryAfterMs) || 0);
          next = Date.now() + delay;
          console.log("pausing", Math.round(delay / 1000), "seconds");
        }
        if (transient.has(error) && pendingAttempts(t.id)) pending.push(t);
        if (["auth", "quota", "key_unbound", "bad_request"].includes(error)) halt = true;
      }
      if (error) {
        failed++;
        console.log(t.id, error, status, providerCode);
        if (++consecutive >= 3 || failed >= 16) halt = true;
      } else consecutive = 0;
      appendFileSync(
        log,
        JSON.stringify({
          id: t.id,
          hash: hash(t),
          ms: Math.round(performance.now() - begin),
          error,
          status,
          providerCode,
          exact,
          cached,
          ...metrics,
          result: error ? undefined : result,
        }) + "\n",
        { mode: 0o600 },
      );
      completed++;
      if (completed === 1 || completed % 20 === 0 || completed === pending.length)
        console.log(
          name,
          completed,
          "/",
          pending.length,
          "seconds",
          ((performance.now() - start) / 1000).toFixed(2),
          "failures",
          failed,
        );
    }
  }
  await Promise.all(Array.from({ length: name === "single" ? 3 : 1 }, worker));
  if (halt) throw new Error("Stopped before further calls");
}

if (import.meta.main) {
  const src = inputs();
  const system = src.system.replace("只输出目标句的可读稿", "只在 text 字段输出目标句的可读稿");
  const schema = {
    type: "object",
    properties: { text: { type: "string", minLength: 1 } },
    required: ["text"],
    additionalProperties: false,
  };
  // Reuse literally identical prompts. Paired counts still reflect each original clip.
  const tasks = new Map<string, Trial>();
  const lookup: Record<string, string[]> = {};
  for (const arm of ["text", "context"] as const) {
    lookup[arm] = src.prompts[arm].map((prompt, i) => {
      if (!tasks.has(prompt))
        tasks.set(prompt, {
          id: arm + "-" + i,
          req: { tier: "minute", task: "conversation_summary", system, prompt, schema },
        });
      return tasks.get(prompt)!.id;
    });
  }
  const single = [...tasks.values()];
  const mobile: Trial[] = [];
  lookup.fast = src.fast.slice(170).map((text, i) => {
    const prefix = src.prompts.context[170 + i]!.split("目标句：")[0]!;
    const prompt = prefix + "目标句：" + text;
    if (!tasks.has(prompt)) {
      const trial: Trial = {
        id: "fast-" + (170 + i),
        req: { tier: "minute", task: "conversation_summary", system, prompt, schema },
      };
      mobile.push(trial);
      tasks.set(prompt, trial);
    }
    return tasks.get(prompt)!.id;
  });
  await Bun.write(join(root, "lookup.json"), JSON.stringify(lookup));
  if (process.argv[3] === "single") await run(single, "single");
  if (process.argv[3] === "fast") await run(mobile, "fastcase");
}
