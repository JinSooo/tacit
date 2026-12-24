import { createHash } from "node:crypto";
import { toLocalIso } from "../../../packages/record/index.ts";
import { readGeneral } from "../general-settings.ts";
import { classifyModelError, modelErrorCategory } from "../llm/error-category.ts";
import type { LLMRequest, LLMResult } from "../llm/types.ts";
import { localDayStartAt } from "../local-date.ts";
import { modelUsageRows, usageTokens } from "../model-usage.ts";
import type { LLM } from "./run.ts";
import type { DistillStore } from "./store.ts";

const KEY = "llm_cooldown";
const MIN = 60_000;
const MAX_COOLDOWN = 6 * 60 * MIN;
// server_error 只由过载（529）触发；timeout、network 是一轮内连续两次没回应或连不上。
const duration = { rate_limited: 30 * MIN, quota: 120 * MIN, network: 15 * MIN, timeout: 15 * MIN, server_error: 15 * MIN };
export type CooldownKind = keyof typeof duration | "budget" | "config_error";
type Cooldown = { until: string; kind: CooldownKind };

/** 用量冷却随今天的用量和当前上限现算，与提供商冷却独立。 */
export function budgetCooldown(now: number, limit: number | null, used: number): Cooldown | null {
  return limit !== null && used >= limit ? { kind: "budget", until: toLocalIso(localDayStartAt(now, 1)) } : null;
}

export function providerCooldown(value: unknown, now: number): Cooldown | null {
  if (!value || typeof value !== "object") return null;
  const { until, kind } = value as Partial<Cooldown>;
  return typeof until === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(until)
    && Date.parse(until) > now && kind && Object.hasOwn(duration, kind) ? { until, kind } : null;
}

export function activeCooldown(store: DistillStore, now: number): Cooldown | null {
  const limit = readGeneral(store.hub).daily_token_limit;
  if (limit !== null) {
    const used = modelUsageRows(store.hub, localDayStartAt(now), now).reduce((sum, row) => sum + usageTokens(row), 0);
    const budget = budgetCooldown(now, limit, used);
    if (budget) return budget;
  }
  return readProviderCooldown(store, now);
}

/**
 * What "organize now" reports back: an active cooldown or daily limit, else a model that is not set up yet. The distill
 * loop re-checks the model settings every few seconds and keeps llm_config_error current, so the button is never silent.
 */
export function organizeNowCooldown(store: DistillStore, now: number): Cooldown | null {
  return activeCooldown(store, now)
    ?? (store.getState("llm_config_error") ? { kind: "config_error", until: toLocalIso(now + MIN) } : null);
}

function readProviderCooldown(store: DistillStore, now: number): Cooldown | null {
  const state = store.getState<Cooldown>(KEY);
  return providerCooldown(state, now);
}

const REFUSED = "content_refused";
const REFUSED_DAYS = 7, REFUSED_KEEP = 200;
/** day、thread：绕开这一段先收了尾的那一天或那条事项，保存模型设置时靠它们找回去再试。 */
type RefusalOwner = { day?: string; thread?: string };
type Refusal = { key: string; at: number } & RefusalOwner;

/** 同一档、同样的系统提示和正文（已脱敏）。内容一变就是新的一段，会再试。 */
function refusalKey(req: LLMRequest): string {
  return createHash("sha256").update(`${req.tier}\n${req.system}\n${req.prompt}`).digest("hex").slice(0, 32);
}

function refusals(store: DistillStore, now: number): Refusal[] {
  const list = store.getState<Refusal[]>(REFUSED);
  return Array.isArray(list) ? list.filter(r => r && typeof r.key === "string" && typeof r.at === "number" && now - r.at < REFUSED_DAYS * 24 * 60 * MIN) : [];
}

export function cachedContentRefusals(store: DistillStore, now: number) {
  const keys = new Set(refusals(store, now).map(r => r.key));
  // 没有拒绝记录时，不需要为了检查合批前的单独请求再拼装两次提示。
  return (request: LLMRequest | (() => LLMRequest)) =>
    keys.size > 0 && keys.has(refusalKey(typeof request === "function" ? request() : request));
}

export function rememberContentRefusal(store: DistillStore, request: LLMRequest, now: number, owner: RefusalOwner = {}) {
  const key = refusalKey(request);
  store.hub.db.transaction(() => {
    store.setState(REFUSED, [...refusals(store, now).filter(r => r.key !== key), { key, at: now, ...owner }].slice(-REFUSED_KEEP));
  }).immediate();
}

/**
 * 保存模型设置时调用：换了模型或服务，被拦过的内容再试一次。
 * 只跳过被拒那一段之后，别的段照常写完，那一天或那条事项就不再待整理；不把它们重新标上，被拦的那一段没人再发。
 */
export function clearContentRefusals(hub: DistillStore["hub"]) {
  hub.db.transaction(() => {
    const row = hub.db.prepare<[string], { v: string }>("SELECT v FROM distill_state WHERE k=?").get(REFUSED);
    let list: unknown;
    try { list = row ? JSON.parse(row.v) : []; } catch { list = []; }
    for (const entry of Array.isArray(list) ? list as Partial<Refusal>[] : []) {
      if (typeof entry?.day === "string") hub.db.prepare("UPDATE days SET needs_regen=1 WHERE date=?").run(entry.day);
      if (typeof entry?.thread === "string") hub.db.prepare("UPDATE threads SET needs_regen=1 WHERE id=? AND status!='abandoned'").run(entry.thread);
    }
    hub.db.prepare("DELETE FROM distill_state WHERE k=?").run(REFUSED);
  })();
}

/** 只取决于一段自身材料的记号，从不发给模型：换一批、换个顺序仍认得出是被拒过的那一段。 */
export const refusalMarker = (tier: LLMRequest["tier"], kind: string, material: unknown): LLMRequest =>
  ({ tier, system: kind, prompt: JSON.stringify(material), schema: {} });

export const CONTENT_REFUSALS_KEY = REFUSED;

export class ModelCooldown extends Error {
  constructor(readonly kind: CooldownKind) { super(kind); }
}

/** 每次轮次/手动任务独立统计连续失败，同一个库持久化停用时间。单场总结用不含词表的请求记内容审核。 */
export function withModelCooldown(llm: LLM, store: DistillStore, now: () => number, refusalInput?: LLMRequest): LLM {
  let networkFailures = 0;
  return {
    conversationModelKey: llm.conversationModelKey?.bind(llm),
    summaryModelKey: llm.summaryModelKey?.bind(llm),
    async complete<T>(req: LLMRequest): Promise<LLMResult<T>> {
      const active = activeCooldown(store, now());
      if (active) throw new ModelCooldown(active.kind);
      // 内容审核拦过的同一段不再发：每轮重发只会被再拦一次（2026-12-05，MiniMax 1026）。
      if (cachedContentRefusals(store, now())(refusalInput ?? req)) return { ok: false, error: "content_refused", ms: 0, notSent: true };
      let result: LLMResult<T>;
      try { result = await llm.complete<T>(req); }
      catch (error) { result = { ok: false, error: classifyModelError(error), ms: 0 }; }
      if (result.ok) {
        networkFailures = 0;
        // 仅清掉已过期且未被另一个调用延长的冷却。
        const state = store.getState<Cooldown>(KEY);
        if (state && Date.parse(state.until) <= now()) {
          store.hub.db.prepare("DELETE FROM distill_state WHERE k=? AND v=?").run(KEY, JSON.stringify(state));
        }
        return result;
      }
      const error = classifyModelError(result.error), category = modelErrorCategory(error);
      if (category === "content_refused") {
        networkFailures = 0;
        rememberContentRefusal(store, refusalInput ?? req, now());
        return { ...result, error };
      }
      if (category === "config_error") throw new ModelCooldown("config_error");
      networkFailures = category === "network" || category === "timeout" ? networkFailures + 1 : 0;
      // 529 是服务明说自己过载，这一轮剩下的请求只会一个个被拒（2026-12-14 MiniMax 一小时 529 了 38 次）。
      // 503 等其他 5xx 常是中转站对单个请求出错，照旧只算这一次失败。
      const overloaded = error === "server_error:529";
      const kind: keyof typeof duration | null = category === "quota" || category === "rate_limited" ? category
        : overloaded ? "server_error"
        : networkFailures >= 2 ? category === "timeout" ? "timeout" : "network" : null;
      if (kind) {
        const clock = now();
        const retry = kind !== "network" && kind !== "timeout" && result.retryAfterMs ? result.retryAfterMs : 0;
        const delay = Math.max(duration[kind], Math.min(retry, MAX_COOLDOWN));
        // 本地 ISO 字符串的精度是秒。通常向上取整，且严格遵守 6 小时上限。
        const until = Math.min(Math.ceil((clock + delay) / 1000), Math.floor((clock + MAX_COOLDOWN) / 1000)) * 1000;
        store.hub.db.transaction(() => {
          const existing = readProviderCooldown(store, clock);
          if (!existing || Date.parse(existing.until) < until) store.setState(KEY, { until: toLocalIso(until), kind });
        }).immediate();
        throw new ModelCooldown(kind);
      }
      return { ...result, error };
    },
  };
}
