import { publicRecord } from "../record-catalog.ts";
import type { DistillStore } from "./store.ts";
import { timelineCorrectionKey } from "./store.ts";
import { readGeneral } from "../general-settings.ts";
import { AGENT_SESSION_SOURCES, AUDIO_SOURCES, SKELETON_SOURCES, WECHAT_SOURCES, localMacDeviceIds, sourceList } from "../record-sources.ts";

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

const LONGEST_REVIEW_RECORD = 48 * 60 * 60_000;

export function daySummaryInput(store: DistillStore, date: string, start: number, end: number): string {
  const sql = store.hub.db;
  // Match day-review's input window and sources, including spans carried over midnight.
  // Only read membership and grouping metadata. Record text is immutable and a
  // correction already invalidates contentRevision.
  const records = sql.prepare(`SELECT r.id,f.key,a.thread_id,t.project_id,p.name AS project_name
    FROM records r
    LEFT JOIN frame_records fr ON fr.record_id=r.id LEFT JOIN frames f ON f.id=fr.frame_id
    LEFT JOIN assignments a ON a.frame_id=f.id LEFT JOIN threads t ON t.id=a.thread_id
    LEFT JOIN projects p ON p.id=t.project_id
    WHERE r.t_start_ms<? AND r.t_start_ms>=? AND (r.t_start_ms>=? OR julianday(r.t_end)>julianday(?))
      AND ${publicRecord}
      AND (r.source IN (${sourceList(SKELETON_SOURCES)},${sourceList(AUDIO_SOURCES)},${sourceList(AGENT_SESSION_SOURCES)},${sourceList(WECHAT_SOURCES)},'manual.note')
        OR (r.source NOT IN ('mac.shell','mac.git','mac.file','mac.clipboard','android.notification','manual.agent','manual.correction')
          AND json_type(r.context,'$.chat')='text' AND json_extract(r.context,'$.extra.from_me') IN (0,1)))
    ORDER BY r.t_start_ms,r.id`).all(end, start - LONGEST_REVIEW_RECORD, start, new Date(start).toISOString());
  return JSON.stringify([
    records, store.day(date), store.getState(timelineCorrectionKey(date)),
    readGeneral(store.hub).language, localMacDeviceIds(store.hub),
  ]);
}
