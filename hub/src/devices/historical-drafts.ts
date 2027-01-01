import type { HubDB } from "../db.ts";
import { reviewWindowArgs, reviewWindowFilter } from "../distill/day-review.ts";
import { eligibleDistillRoot } from "../distill/segment-exclusion.ts";
import { localDateString, localDayStart, localDayStartAt } from "../local-date.ts";
import { publicRecord } from "../record-catalog.ts";
import { SKELETON_SOURCES, sourceList } from "../record-sources.ts";
import { historicalDraftWindowStart, touchProjectionDay, touchUnreviewedProjectionDays } from "./projection-store.ts";

type SQL = HubDB["db"];

const historicalDraftCheckpoint = "projection_historical_drafts_and_focus_ingest";
// Past this many arrivals, probing each day is cheaper than scanning them all.
const arrivalScanLimit = 20_000;
const visibleDraftInput = `${reviewWindowFilter} AND ${publicRecord} AND ${eligibleDistillRoot}`;
const draftInputExists = `SELECT 1 FROM records r WHERE ${visibleDraftInput} LIMIT 1`;
const focusInput = `r.source IN (${sourceList(SKELETON_SOURCES)}) AND r.t_end IS NOT NULL AND julianday(r.t_end)>julianday(r.t_start)`;

export function hasHistoricalDraftInput(sql: SQL, date: string) {
  const start = localDayStart(date);
  if (start === null) return false;
  const end = localDayStartAt(start, 1);
  return !!sql.prepare(draftInputExists).get(...reviewWindowArgs(start,end)) ||
    !!sql.prepare(`SELECT 1 FROM records r WHERE r.source='manual.media' AND r.t_start_ms>=? AND r.t_start_ms<? AND ${publicRecord} LIMIT 1`).get(start,end);
}

/**
 * `previous` is the stored "date/start" of the last projected today. The same date with a different start means
 * the hub's zone changed: every unreviewed past day has new bounds, so phones get all of them cut again.
 */
export function refreshHistoricalDraftsAfterZoneSwitch(sql: SQL, previous: string | undefined, now: number) {
  const [date, start] = previous?.split("/") ?? [];
  if (!date || !start || String(localDayStart(date)) === start) return false;
  sql.prepare("DELETE FROM distill_state WHERE k=?").run(historicalDraftCheckpoint);
  touchUnreviewedProjectionDays(sql, historicalDraftWindowStart(now), now, now);
  refreshHistoricalDraftDays(sql, now);
  return true;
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
      windows.set(date, reviewWindowArgs(start, localDayStartAt(start, 1)));
    }
    if (!previous || high - Number(previous.v) > arrivalScanLimit) {
      const hasRecord = sql.prepare(draftInputExists);
      const hasFocus = sql.prepare(`SELECT 1 FROM records r WHERE ${visibleDraftInput} AND ${focusInput} LIMIT 1`);
      for (const [date, args] of windows) {
        if ((saved.has(date) ? hasFocus : hasRecord).get(...args)) touchProjectionDay(sql, date);
      }
      if (!previous && hasFocus.get(...reviewWindowArgs(today, now + 1))) touchProjectionDay(sql, localDateString(today));
    } else if (windows.size) {
      const arrivals = sql.prepare<unknown[], { t_start_ms: number; t_end: string | null; focus: number }>(`
        SELECT r.t_start_ms,r.t_end,(${focusInput}) AS focus FROM record_ingest_seq s CROSS JOIN records r ON r.id=s.record_id
        WHERE s.seq>? AND ${visibleDraftInput}`).iterate(Number(previous.v), ...reviewWindowArgs(first, today));
      const changed: string[] = [];
      for (const row of arrivals) {
        const end = Date.parse(row.t_end ?? "");
        for (const [date, [earliest, next, start]] of windows) {
          if (saved.has(date) && !row.focus ||
              row.t_start_ms < earliest || row.t_start_ms >= next || (row.t_start_ms < start && !(end > start))) continue;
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
