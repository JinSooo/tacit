import type { HubDB } from "./db.ts";
import { tryWriteWithoutWaiting } from "./db-busy.ts";
import { receiptWritten } from "./history-durability.ts";
import { reportTraceListSQL } from "./operation-events.ts";
import { hasPendingEvents } from "./operation-outbox.ts";

export const pollRetentionMs = 86_400_000;

// Only plain, successful queries issued by the desktop/phone transport.
// Keep the whole trace if it contains a child, a link, an extra observation,
// an attempt, a failure, a missing phase, or anything we don't recognize.
// In particular, never shorten agent reads, mutations or audio processing.
export const plainPollSQL = `(
  r.component IN ('device','http') AND r.status='succeeded'
  AND r.operation IN ('records.get','audio.sync','projection.pull','devices.list','status.get',
    'conversation.relisten.members','settings.security-events.list','distill.list',
    'history.import.changes','pending.list','settings.models.get','speakers.list')
  AND r.attrs_json IN ('{}','{"transport":"direct"}','{"transport":"relay"}')
  AND r.ended_ms IS NOT NULL AND r.ended_ms>=r.started_ms
  AND NOT EXISTS (SELECT 1 FROM operation_links l WHERE l.trace_id=r.trace_id)
  AND NOT EXISTS (SELECT 1 FROM operation_gaps g WHERE g.to_ms>=r.started_ms AND g.from_ms<=r.ended_ms)
  AND EXISTS (
    SELECT 1 FROM operation_events p WHERE p.trace_id=r.trace_id
    GROUP BY p.trace_id HAVING count(*)=3
      AND min(p.span_id=r.span_id AND p.parent_span_id IS NULL AND p.operation=r.operation
        AND p.component=r.component AND p.process_instance=r.process_instance AND p.device IS r.device
        AND p.event_ms BETWEEN r.started_ms AND r.ended_ms)=1
      AND max(p.producer_seq) FILTER (WHERE p.phase='intent') < max(p.producer_seq) FILTER (WHERE p.phase='accepted')
      AND max(p.producer_seq) FILTER (WHERE p.phase='accepted') < max(p.producer_seq) FILTER (WHERE p.phase='result')
      AND sum(p.phase='intent' AND p.outcome='running' AND p.attrs_json=r.attrs_json)=1
      AND sum(p.phase='accepted' AND p.outcome='running' AND p.attrs_json=r.attrs_json)=1
      AND sum(p.phase='result' AND p.outcome='succeeded' AND p.attrs_json='{"status_code":200}')=1
  )
)`;
export const visiblePollSQL = `(r.started_ms>? OR NOT ${plainPollSQL})`;

type Cursor = { started_ms: number; trace_id: string };
type Page = Cursor & { eligible: number };
type SQL = HubDB["db"];

// Bound reads too. A LIMIT after filtering could scan millions of failed or
// linked operations under the writer lock. Resume by the existing time index.
export function prunePollPage(db: SQL, now: number, after?: Cursor, limit = 128) {
  if (!db.inTransaction) throw Error("poll expiry requires a transaction");
  const rows = db.prepare(`WITH page AS MATERIALIZED (
    SELECT * FROM operation_runs WHERE started_ms<=?
      ${after ? "AND (started_ms,trace_id)>(?,?)" : ""}
    ORDER BY started_ms,trace_id LIMIT ?
  ) SELECT r.started_ms,r.trace_id,${plainPollSQL} AS eligible FROM page r
  ORDER BY r.started_ms,r.trace_id`).all(now-pollRetentionMs,
    ...(after ? [after.started_ms,after.trace_id] : []),limit) as Page[];
  const ids = rows.filter(row => row.eligible).map(row => row.trace_id);
  if (ids.length) {
    const selected = "SELECT value FROM json_each(?)";
    const json = JSON.stringify(ids);
    // Existing immutable reports expire with their earliest evidence.
    // Identify reports through the compact covering index. A direct DELETE
    // would parse every full report on each page under the write lock.
    db.prepare(`DELETE FROM diagnostic_cases WHERE rowid IN (
      SELECT rowid FROM diagnostic_cases INDEXED BY diagnostic_cases_traces
      WHERE EXISTS (SELECT 1 FROM json_each(${reportTraceListSQL}) WHERE value IN (${selected}))
    )`).run(json);
    db.prepare(`DELETE FROM operation_events WHERE trace_id IN (${selected})`).run(json);
    db.prepare(`DELETE FROM operation_runs WHERE trace_id IN (${selected})`).run(json);
  }
  return { count: ids.length, next: rows.length === limit ? rows.at(-1) : undefined };
}

// New or compacted libraries keep a small reserve for new writes. On older
// files no full VACUUM may run on the live service's request thread.
export function reclaimHistoryPages(db: SQL): boolean {
  if (!db.inTransaction) throw Error("incremental vacuum requires a transaction");
  if (db.pragma("auto_vacuum", { simple: true }) !== 2 ||
      Number(db.pragma("freelist_count", { simple: true })) < 512) return false;
  db.pragma("incremental_vacuum(128)");
  return true;
}

// Only the serving hub schedules a catch-up, never every CLI/db connection.
// An interrupted scan can safely resume from the beginning on the next launch.
export function startPollRetention(hub: HubDB) {
  let cursor: Cursor | undefined;
  let caughtUpAt: number | undefined;
  let timer: ReturnType<typeof setTimeout>;
  const schedule = (ms: number) => { timer = setTimeout(tick, ms).unref(); };
  const tick = () => {
    let reclaim = false;
    let page: ReturnType<typeof prunePollPage> | undefined;
    try {
      const started = performance.now();
      const now = Date.now();
      // An outbox can deliver a complete old trace behind our watermark.
      if (caughtUpAt !== undefined && (now < caughtUpAt || now - caughtUpAt >= pollRetentionMs)) {
        cursor = undefined;
        caughtUpAt = undefined;
      }
      if (hasPendingEvents(hub) || !tryWriteWithoutWaiting(hub, () => {
        page = prunePollPage(hub.db, now, cursor);
        reclaim = reclaimHistoryPages(hub.db);
      }) || !page) {
        schedule(5_000);
        return;
      }
      if (page.count || reclaim) receiptWritten(hub.db);
      // Once caught up, only visit the newly expired time range. A small
      // overlap rechecks results that arrived right at the cutoff.
      cursor = page.next ?? { started_ms: now-pollRetentionMs-60_000, trace_id: "" };
      if (!page.next) caughtUpAt ??= now;
      // Full syncs may take hundreds of milliseconds on a busy volume.
      // Spend at most about 2.5% of the service loop catching up in that case.
      const delay = Math.min(60_000, Math.max(300, (performance.now() - started) * 40));
      schedule(page.next || reclaim ? delay : 15 * 60_000);
    } catch {
      console.error(JSON.stringify({ location: "operations.poll_retention", category: "storage" }));
      schedule(60_000);
    }
  };
  schedule(5_000);
  return () => clearTimeout(timer);
}
