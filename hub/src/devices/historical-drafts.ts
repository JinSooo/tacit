import type { HubDB } from "../db.ts";
import { reviewWindowArgs, reviewWindowFilter } from "../distill/day-review.ts";
import { eligibleDistillRoot } from "../distill/segment-exclusion.ts";
import { localDateString, localDayStart, localDayStartAt } from "../local-date.ts";
import { publicRecord } from "../record-catalog.ts";
import { historicalDraftWindowStart, touchProjectionDay } from "./projection-store.ts";

type SQL = HubDB["db"];

const historicalDraftCheckpoint = "projection_historical_drafts_ingest";
const visibleDraftInput = `${reviewWindowFilter} AND ${publicRecord} AND ${eligibleDistillRoot}`;
const draftInputExists = `SELECT 1 FROM records r WHERE ${visibleDraftInput} LIMIT 1`;

export function hasHistoricalDraftInput(sql: SQL, date: string) {
  const start = localDayStart(date);
  return start !== null && !!sql.prepare(draftInputExists).get(...reviewWindowArgs(start, localDayStartAt(start, 1)));
}

export function hasRejectedDraftEvidence(sql: SQL, ids: string[]) {
  return !!sql.prepare(`SELECT 1 FROM json_each(?) ids CROSS JOIN frame_records f ON f.record_id=ids.value
    JOIN frame_rejections rejected ON rejected.frame_id=f.frame_id LIMIT 1`).get(JSON.stringify(ids));
}

/** Index dates, without constructing drafts. The first pass only probes the recent device window. */
export function refreshHistoricalDraftDays(sql: SQL, now: number, seedOnly = false) {
  const checkpoint = sql.prepare<[string], { v: string }>("SELECT v FROM distill_state WHERE k=?");
  if (seedOnly && (checkpoint.get(historicalDraftCheckpoint) ||
    !sql.prepare("SELECT 1 FROM devices WHERE role IN ('view','admin') LIMIT 1").get())) return;
  sql.transaction(() => {
    const previous = checkpoint.get(historicalDraftCheckpoint);
    if (seedOnly && previous) return;
    const high = sql.prepare<[], { seq: number }>("SELECT COALESCE(MAX(seq),0) AS seq FROM record_ingest_seq").get()!.seq;
    if (previous && Number(previous.v) >= high) return;
    const first = historicalDraftWindowStart(now), today = localDayStartAt(now);
    const saved = new Set(sql.prepare<[string, string], { date: string }>(
      "SELECT date FROM days WHERE date>=? AND date<? AND detail IS NOT NULL AND detail<>'null'",
    ).all(localDateString(first), localDateString(today)).map(row => row.date));
    const windows = new Map<string, ReturnType<typeof reviewWindowArgs>>();
    for (let start = first; start < today; start = localDayStartAt(start, 1)) {
      const date = localDateString(start);
      if (!saved.has(date)) windows.set(date, reviewWindowArgs(start, localDayStartAt(start, 1)));
    }
    if (!previous) {
      const hasRecord = sql.prepare(draftInputExists);
      for (const [date, args] of windows) if (hasRecord.get(...args)) touchProjectionDay(sql, date);
    } else if (windows.size) {
      const arrivals = sql.prepare<unknown[], { t_start_ms: number; t_end: string | null }>(`
        SELECT r.t_start_ms,r.t_end FROM record_ingest_seq s CROSS JOIN records r ON r.id=s.record_id
        WHERE s.seq>? AND ${visibleDraftInput}`).iterate(Number(previous.v), ...reviewWindowArgs(first, today));
      const changed: string[] = [];
      for (const row of arrivals) {
        const end = Date.parse(row.t_end ?? "");
        for (const [date, [earliest, next, start]] of windows) {
          if (row.t_start_ms < earliest || row.t_start_ms >= next || (row.t_start_ms < start && !(end > start))) continue;
          changed.push(date);
          windows.delete(date);
        }
        if (!windows.size) break;
      }
      for (const date of changed) touchProjectionDay(sql, date);
    }
    sql.prepare("INSERT INTO distill_state(k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
      .run(historicalDraftCheckpoint, String(high));
  }).immediate();
}
