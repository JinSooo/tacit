import { receiptWritten } from "../history-durability.ts";
import type { HubDB } from "../db.ts";
import { WireError } from "../devices/envelope.ts";
import { projectionHead, projectionInvalidationSince, projectionWithdrawal } from "../devices/projection-store.ts";
import { InputError } from "../input-error.ts";
import { localDateString } from "../local-date.ts";
import { recordRoot } from "../record-catalog.ts";
import { segmentMembers, segmentStart, segmentTarget } from "./segment-target.ts";
import type { DistillStore } from "./store.ts";

export const distillExclusionPrefix = "distill_excluded:";
const eligibleRoot = (root: string) => `NOT EXISTS (SELECT 1 FROM distill_state excluded WHERE excluded.k='${distillExclusionPrefix}' || (${root}))`;
export const eligibleDistillRoot = eligibleRoot("r.id");
export const eligibleDistillVersion = eligibleRoot(recordRoot("r"));

export function excludedDistillRoot(hub: HubDB, root: string) {
  return !!hub.db.prepare("SELECT 1 FROM distill_state WHERE k=?").get(distillExclusionPrefix + root);
}

export function anyExcludedRoots(hub: HubDB, roots: readonly string[]) {
  return roots.length > 0 && !!hub.db.prepare(`SELECT 1 FROM json_each(?) ids
    CROSS JOIN distill_state s ON s.k='${distillExclusionPrefix}' || ids.value LIMIT 1`).get(JSON.stringify(roots));
}

export function excludedDistillRecord(hub: HubDB, id: string) {
  return excludedDistillRoot(hub, hub.rootId(id) ?? id);
}

/** Call in the same write transaction as the records or segment being changed. */
export function markDistillExclusions(store: DistillStore, roots: ReadonlySet<string>, now: number, date = localDateString(now)) {
  const mark = store.hub.db.prepare("INSERT OR IGNORE INTO distill_state(k,v) VALUES (?, 'true')");
  const added = new Set<string>();
  for (const root of roots) if (mark.run(distillExclusionPrefix + root).changes) added.add(root);
  if (added.size) {
    store.withdrawExcludedEvidence(added, date, now);
    receiptWritten(store.hub.db);
  }
  return added.size;
}

export function validSegmentExclusionDate(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const at = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === date;
}

export function excludeTimelineSegment(store: DistillStore, date: string, id: string, input: unknown, now = Date.now(),
  { historicalDrafts = false } = {}) {
  if (store.hub.frozen) throw new WireError(409, "当前只能查看记录，无法退出整理");
  if (!validSegmentExclusionDate(date)) throw new InputError("日期无效");
  const { t_start, record_ids } = (input ?? {}) as { t_start?: unknown; record_ids?: unknown };
  const invalid = "缺少有效的段时刻或段内记录";
  // Keep the exclusion endpoint's validation and conflict response.
  const start = segmentStart(t_start, invalid);
  const members = segmentMembers(record_ids, invalid);
  const changed = () => new WireError(409, "这段记录已更新，请刷新后再确认退出整理");

  const sql = store.hub.db;
  return projectionWithdrawal(sql, () => {
    const before = projectionHead(sql).seq;
    const target = segmentTarget(store, date, id, { start, members }, { now, historicalDrafts }, "exclude");
    if (!target || "changed" in target) throw changed();
    const roots = new Set<string>();
    for (const member of target.item.record_ids) {
      const root = store.hub.rootId(member);
      if (!root) throw changed();
      roots.add(root);
    }
    markDistillExclusions(store, roots, now, date);
    return { excluded: roots.size, invalidation: projectionInvalidationSince(sql, before) };
  });
}
