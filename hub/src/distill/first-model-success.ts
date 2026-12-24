import type { HubDB } from "../db.ts";
import { localDateString, localDayStartAt } from "../local-date.ts";
import type { LLMRequest } from "../llm/types.ts";
import { inOperation } from "../operation-log.ts";
import type { LLM } from "./run.ts";
import { incrementalReview } from "./day-review.ts";
import { DistillRequests } from "./requests.ts";
import { DistillStore } from "./store.ts";

const key = "first_distill_model_success";

export function firstModelSuccess(hub: HubDB, now: number) {
  if (hub.db.prepare("SELECT 1 FROM distill_state WHERE k=?").get(key)) return;
  hub.db.transaction(() => {
    const { changes } = hub.db.prepare("INSERT OR IGNORE INTO distill_state(k,v) VALUES(?,?)").run(key, "true");
    if (!changes) return;
    // 升级前已经整理过的库不算第一次用：只记标记，不替用户把今天正在进行的一段提前切开。
    if (hub.db.prepare("SELECT 1 FROM days WHERE detail IS NOT NULL LIMIT 1").get()) return;
    const store = new DistillStore(hub), start = localDayStartAt(now), date = localDateString(start);
    const detail = store.day(date)?.detail ?? null;
    if (!incrementalReview(hub, start, now, detail).drafts().length) return;
    // The reserved queue item has its own trace, even when a connection test triggered it.
    inOperation(null, () => new DistillRequests(hub).organizeNow(now));
  }).immediate();
}

export function watchFirstModelSuccess(hub: HubDB, llm: LLM, clock: () => number): LLM {
  return {
    conversationModelKey: llm.conversationModelKey?.bind(llm),
    summaryModelKey: llm.summaryModelKey?.bind(llm),
    async complete<T>(request: LLMRequest) {
      const result = await llm.complete<T>(request);
      if (result.ok) firstModelSuccess(hub, clock());
      return result;
    },
  };
}
