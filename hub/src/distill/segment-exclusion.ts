import type { HubDB } from "../db.ts";
import { WireError } from "../devices/envelope.ts";
import { projectionHead, projectionInvalidationSince, projectionWithdrawal } from "../devices/projection-store.ts";
import { InputError } from "../input-error.ts";
import { localDateString } from "../local-date.ts";
import { recordRoot } from "../record-catalog.ts";
import type { ReviewItem } from "./day-review.ts";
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
  if (added.size) store.withdrawExcludedEvidence(added, date, now);
  return added.size;
}

type Segment = Pick<ReviewItem, "id" | "t_start" | "record_ids">;
const recordID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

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
  const start = typeof t_start === "string" ? Date.parse(t_start) : NaN;
  if (!Number.isFinite(start) || !Array.isArray(record_ids) || !record_ids.length ||
      record_ids.some(id => typeof id !== "string" || !recordID.test(id))) throw new InputError("缺少有效的段时刻或段内记录");
  const expected = new Set<string>(record_ids);
  if (expected.size !== record_ids.length) throw new InputError("段内记录不能重复");
  const changed = () => new WireError(409, "这段记录已更新，请刷新后再确认退出整理");

  const sql = store.hub.db;
  return projectionWithdrawal(sql, () => {
    const before = projectionHead(sql).seq;
    const row = store.dayView(date, { now, historicalDrafts });
    const drafts: Segment[] = row?.drafts?.filter((segment: Segment) => segment.id === id) ?? [];
    // A live draft shadows the saved occurrence while its members are changing.
    const items: Segment[] = drafts.length ? drafts : row?.detail?.items ?? [];
    const matches = items.filter(item => item.id === id && Date.parse(item.t_start) === start);
    const item = matches[0];
    if (matches.length !== 1 || item?.record_ids?.length !== expected.size ||
        new Set(item.record_ids).size !== expected.size || item.record_ids.some(member => !expected.has(member))) throw changed();

    const roots = new Set<string>();
    for (const member of item.record_ids) {
      const root = store.hub.rootId(member);
      if (!root) throw changed();
      roots.add(root);
    }
    markDistillExclusions(store, roots, now, date);
    return { excluded: roots.size, invalidation: projectionInvalidationSince(sql, before) };
  });
}
