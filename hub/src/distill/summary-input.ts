import { publicRecord } from "../record-catalog.ts";
import type { DistillStore } from "./store.ts";
import { timelineCorrectionKey } from "./store.ts";
import { readGeneral } from "../general-settings.ts";
import { localMacDeviceIds } from "../record-sources.ts";
import { reviewWindowArgs, reviewWindowFilter } from "./day-review.ts";
import { eligibleDistillRoot } from "./segment-exclusion.ts";

// These snapshots are compared under the write lock. Assignment membership can
// change without either the record receipt time or the thread's last_ms changing.
// Deletion and correction still use contentRevision.
export function threadSummaryInput(store: DistillStore, id: string): string {
  const sql = store.hub.db;
  return JSON.stringify([
    store.thread(id), store.getState(`digest:${id}`), readGeneral(store.hub).language,
    sql.prepare(`SELECT f.id,f.record_ids,f.key,f.t_start_ms,f.t_end_ms
      FROM assignments a JOIN frames f ON f.id=a.frame_id WHERE a.thread_id=? ORDER BY f.id`).all(id),
    store.facts("thread_id", id), store.threadSupersessions(id),
    sql.prepare(`SELECT p.name,p.brief FROM threads t JOIN projects p ON p.id=t.project_hint WHERE t.id=?`).get(id),
  ]);
}

export function projectSummaryInput(store: DistillStore, id: string): string {
  const sql = store.hub.db;
  return JSON.stringify([
    store.project(id), readGeneral(store.hub).language,
    store.getState(`project_output:${id}`),
    store.getState(`project_brief:${id}`), store.getState(`project_evidence_at:${id}`), store.getState(`project_decisions:${id}`),
    sql.prepare(`SELECT id,title,brief,status,last_ms,active_minutes FROM threads
      WHERE project_id=? AND status!='abandoned' ORDER BY id`).all(id),
    sql.prepare(`SELECT t.id,a.frame_id FROM threads t JOIN assignments a ON a.thread_id=t.id
      WHERE t.project_id=? AND t.status!='abandoned' ORDER BY t.id,a.frame_id`).all(id),
    store.facts("project_id", id),
    // A user can attach a fact to the thread without explicitly specifying its project.
    sql.prepare(`SELECT f.* FROM threads t JOIN facts f ON f.thread_id=t.id
      WHERE t.project_id=? AND t.status!='abandoned' AND f.project_id IS NOT t.project_id
        AND f.invalid_at IS NULL AND f.origin='user' ORDER BY f.id`).all(id),
  ]);
}

export function daySummaryInput(store: DistillStore, date: string, start: number, end: number,
  attribution?: ReturnType<DistillStore["dayAttribution"]>, added?: ReadonlySet<string>) {
  const sql = store.hub.db;
  const seq = sql.prepare<[], { seq: number }>("SELECT coalesce(max(seq),0) AS seq FROM record_ingest_seq").get()!.seq;
  const day = store.day(date);
  const { ownership, corrections } = attribution ?? store.dayAttribution(date, start, end, day?.detail ?? null);
  // Match day-review's input window and sources, including spans carried over midnight.
  // Only read membership and grouping metadata. Record text is immutable and a
  // correction already invalidates contentRevision.
  const records = sql.prepare<unknown[], { id: string }>(`SELECT r.id,f.key,a.thread_id,a.method,t.project_id,p.name AS project_name
    FROM records r
    LEFT JOIN frame_records fr ON fr.record_id=r.id LEFT JOIN frames f ON f.id=fr.frame_id
    LEFT JOIN assignments a ON a.frame_id=f.id LEFT JOIN threads t ON t.id=a.thread_id
    LEFT JOIN projects p ON p.id=t.project_id
    WHERE ${reviewWindowFilter} AND ${publicRecord} AND ${eligibleDistillRoot}
    ORDER BY r.t_start_ms,r.id`).all(...reviewWindowArgs(start, end));
  const [first] = reviewWindowArgs(start, end);
  const conversations = sql.prepare(`SELECT s.id,s.created_at,s.record_ids,s.title,s.summary
    FROM records r JOIN conversation_summaries s ON s.id=r.id
    WHERE r.t_start_ms>=? AND r.t_start_ms<? ORDER BY r.t_start_ms,r.id`).all(first, end);
  const state = [
    conversations, [...ownership], day, store.getState(timelineCorrectionKey(date)), corrections,
    readGeneral(store.hub).language, localMacDeviceIds(store.hub),
  ];
  return { seq, key: JSON.stringify([records, ...state]),
    prior: added && JSON.stringify([records.filter(r => !added.has(r.id)), ...state]) };
}

/** A new receipt can have an old timestamp. Only genuine inserts may be
 * reconciled. All previous rows, assignments, edits and settings must match. */
export function appendedDayInput(store: DistillStore, date: string, start: number, end: number,
  before: ReturnType<typeof daySummaryInput>) {
  const added = store.hub.db.prepare<unknown[], { id: string; t_start_ms: number; t_end: string | null }>(`
    SELECT r.id,r.t_start_ms,r.t_end FROM record_ingest_seq s CROSS JOIN records r ON r.id=s.record_id
    WHERE s.seq>? AND ${reviewWindowFilter} AND ${publicRecord} AND ${eligibleDistillRoot}
  `).all(before.seq, ...reviewWindowArgs(start, end));
  if (!added.length) return;
  const ids = new Set(added.map(r => r.id));
  const input = daySummaryInput(store, date, start, end, undefined, ids);
  if (input.prior !== before.key) return;
  return { input, ids, spans: added.map(r => [r.t_start_ms, Date.parse(r.t_end ?? "") || r.t_start_ms] as const) };
}
