import { receiptTransaction } from "../history-durability.ts";
import { refreshHistoryVersion } from "../record-catalog.ts";
import type { HubDB } from "../db.ts";
import { localDateString, localDayStartAt } from "../local-date.ts";

type SQL = HubDB["db"];
export const relayProjectionBytes = 640 * 1024;
export const directProjectionBytes = 4 * 1024 * 1024;
export const projectionKinds = ["day", "project", "thread", "project_context", "now", "record_gone"] as const;
export type ProjectionKind = typeof projectionKinds[number];
export interface ChangeRow { seq: number; kind: ProjectionKind; entity_id: string; rev: number; op: "upsert" | "delete"; urgent: number }

const at = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const urgent = "EXISTS (SELECT 1 FROM distill_state WHERE k='projection_withdrawal')";
const enqueue = (kind: ProjectionKind, id: string, op = "'upsert'", from = "", where = "1", urgentWhen = urgent) => `
  INSERT INTO projection_changes(kind,entity_id,op,urgent,created_at)
  SELECT '${kind}',${id},${op},
    (${urgentWhen}),${at}
  ${from} WHERE (${id}) IS NOT NULL AND (${where})
  ON CONFLICT(kind,entity_id) DO UPDATE SET seq=excluded.seq,op=excluded.op,urgent=excluded.urgent,
    urgent_seq=CASE WHEN excluded.urgent=1 THEN excluded.seq ELSE projection_changes.urgent_seq END,
    created_at=excluded.created_at;`;

const project = (id: string, op?: string) => enqueue("project", id, op) + context(id, op);
const context = (id: string, op?: string) =>
  `DELETE FROM project_context_cache WHERE project_id=${id};` + enqueue("project_context", id, op);
const now = enqueue("now", "'current'");
const thread = (id: string) => enqueue("thread", id) + project(`(SELECT project_id FROM threads WHERE id=${id})`) + now;
const day = (date: string) => enqueue("day", date);
const trigger = (name: string, event: string, table: string, body: string, when = "1") =>
  `CREATE TRIGGER projection_${name} AFTER ${event} ON ${table} WHEN ${when} BEGIN ${body} END;`;
const stateTrigger = (event: "INSERT" | "UPDATE" | "DELETE") => {
  const row = event === "DELETE" ? "OLD" : "NEW";
  const key = `${row}.k`;
  return trigger("state_" + event, event, "distill_state", enqueue("now", "'current'", "'upsert'", "", `${key}='now'`) +
    enqueue("day", `substr(${key},instr(${key},':')+1)`, "'upsert'", "", `${key} LIKE 'timeline_corrections:%' OR ${key} LIKE 'day_failed:%'`,
      `(${urgent}) OR ${key} LIKE 'timeline_corrections:%'`) +
    `DELETE FROM project_context_cache WHERE ${key} IN ('general_settings','ignored_project_keys');` +
    enqueue("project_context", "p.id", "'upsert'", "FROM projects p", `${key} IN ('general_settings','ignored_project_keys')`),
    `${key}='now' OR ${key} IN ('general_settings','ignored_project_keys') OR ${key} LIKE 'timeline_corrections:%' OR ${key} LIKE 'day_failed:%'`);
};

export const projectionSchema = `
ALTER TABLE devices ADD COLUMN viewer INTEGER NOT NULL DEFAULT 0 CHECK(viewer IN (0,1));
ALTER TABLE devices ADD COLUMN projection_cursor INTEGER NOT NULL DEFAULT 0;
ALTER TABLE devices ADD COLUMN projection_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE devices ADD COLUMN projection_window_from TEXT;
ALTER TABLE devices ADD COLUMN projection_window_until INTEGER;
ALTER TABLE relay_mailboxes ADD COLUMN push_msg_id TEXT;
ALTER TABLE relay_mailboxes ADD COLUMN push_seq INTEGER;
ALTER TABLE relay_mailboxes ADD COLUMN push_epoch INTEGER;
ALTER TABLE relay_mailboxes ADD COLUMN push_at INTEGER;
ALTER TABLE relay_mailboxes ADD COLUMN push_kind TEXT;
ALTER TABLE relay_mailboxes ADD COLUMN projection_purged_epoch INTEGER;
CREATE TABLE projection_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ('day','project','thread','project_context','now','record_gone')),
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK(op IN ('upsert','delete')),
  rev INTEGER GENERATED ALWAYS AS (seq) VIRTUAL,
  urgent INTEGER NOT NULL DEFAULT 0,
  urgent_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(kind,entity_id)
);
CREATE INDEX projection_urgent ON projection_changes(urgent_seq) WHERE urgent_seq>0;
CREATE TRIGGER projection_insert_urgent AFTER INSERT ON projection_changes WHEN NEW.urgent=1 BEGIN
  UPDATE projection_changes SET urgent_seq=NEW.seq WHERE seq=NEW.seq;
END;
CREATE TABLE relay_projection_replies (
  space TEXT NOT NULL, up TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, epoch INTEGER NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY(space,up,id)
);
CREATE INDEX relay_projection_reply_age ON relay_projection_replies(created_at);
CREATE TABLE project_context_cache (project_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL);
INSERT INTO distill_state(k,v) VALUES ('projection_epoch','1');
${enqueue("day", "d.date", "'upsert'", "FROM days d")}
${enqueue("project", "p.id", "'upsert'", "FROM projects p")}
${enqueue("project_context", "p.id", "'upsert'", "FROM projects p")}
${enqueue("thread", "t.id", "'upsert'", "FROM threads t")}
${now}
${trigger("day_insert", "INSERT", "days", day("NEW.date"))}
${trigger("day_update", "UPDATE", "days", day("NEW.date"))}
${trigger("day_delete", "DELETE", "days", enqueue("day", "OLD.date", "'delete'", "", "1", "1"))}
${trigger("project_insert", "INSERT", "projects", project("NEW.id"))}
${trigger("project_update", "UPDATE", "projects", project("NEW.id") + now)}
${trigger("project_delete", "DELETE", "projects", project("OLD.id", "'delete'") + now)}
${trigger("thread_insert", "INSERT", "threads", thread("NEW.id"))}
${trigger("thread_update", "UPDATE", "threads", thread("NEW.id") + project("OLD.project_id"), "OLD.project_id IS NOT NEW.project_id")}
${trigger("thread_same_project", "UPDATE", "threads", thread("NEW.id"), "OLD.project_id IS NEW.project_id")}
${trigger("thread_delete", "DELETE", "threads", enqueue("thread", "OLD.id", "'delete'", "", "1", "1") + project("OLD.project_id") + now)}
${trigger("assign_insert", "INSERT", "assignments", thread("NEW.thread_id"))}
${trigger("assign_update", "UPDATE", "assignments", thread("NEW.thread_id") + thread("OLD.thread_id"), "NEW.thread_id IS NOT OLD.thread_id")}
${trigger("assign_delete", "DELETE", "assignments", thread("OLD.thread_id"))}
${trigger("fact_insert", "INSERT", "facts", thread("NEW.thread_id") + project("NEW.project_id"))}
${trigger("fact_update", "UPDATE", "facts", thread("NEW.thread_id") + project("NEW.project_id") +
  thread("OLD.thread_id") + project("OLD.project_id"))}
${trigger("fact_delete", "DELETE", "facts", thread("OLD.thread_id") + project("OLD.project_id"))}
${["INSERT", "UPDATE", "DELETE"].map(event => stateTrigger(event as "INSERT" | "UPDATE" | "DELETE")).join("\n")}
${trigger("record_delete", "DELETE", "records", enqueue("record_gone", "OLD.id", "'delete'", "", "1", "1"))}
PRAGMA user_version=15;
`;

/** Inherited edits depend on both the edit and its original page remaining visible.
 * A paired viewer may already have cached a duplicate under another date. */
export function ensureTimelineCorrectionProjections(sql: SQL) {
  if (sql.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='projection_edited_day_update'").get()) return;
  const prefix = "'timeline_corrections:'";
  // At most four neighboring pages can contain a duplicate. Read their saved IDs
  // directly so the same triggers also work on historical database snapshots.
  const siblings = (from: string, edits: string, date: string) => enqueue("day", "dates.date", "'upsert'", `FROM (
    SELECT DISTINCT d.date FROM ${from}json_each(${edits}) edit CROSS JOIN days d
    WHERE d.date BETWEEN date(${date},'-2 days') AND date(${date},'+2 days') AND d.date<>${date}
      AND EXISTS (SELECT 1 FROM json_each(d.detail,'$.items') item
                  WHERE item.type='object' AND json_extract(item.value,'$.id')=edit.key)
  ) dates`, "1", "1");
  for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
    const row = event === "DELETE" ? "OLD" : "NEW";
    const source = `${row}.date`;
    const edits = `(SELECT v FROM distill_state WHERE k=${prefix} || ${source})`;
    sql.exec(trigger("edited_day_" + event.toLowerCase(), event, "days", siblings("", edits, source),
      event === "UPDATE" ? "OLD.detail IS NOT NEW.detail" : "1"));

    // An edit replacement may remove one set of record IDs and introduce another.
    const versions = event === "UPDATE" ? "(SELECT OLD.v AS v UNION SELECT NEW.v)" : `(SELECT ${row}.v AS v)`;
    const key = `${row}.k`;
    sql.exec(trigger("inherited_edit_" + event.toLowerCase(), event, "distill_state",
      siblings(versions + " versions CROSS JOIN ", "versions.v", `substr(${key},length(${prefix})+1)`),
      `${key} GLOB 'timeline_corrections:*'` + (event === "UPDATE" ? " AND OLD.v IS NOT NEW.v" : "")));
  }
  // Refresh affected copies once for viewers with a cursor from before these triggers existed.
  sql.exec(siblings("(SELECT k,v FROM distill_state WHERE k GLOB 'timeline_corrections:*') s CROSS JOIN ",
    "s.v", `substr(s.k,length(${prefix})+1)`));
}

/** Draft edit owners can be visible on another cached date without a saved day row. */
export function ensureDraftCorrectionProjections(sql: SQL) {
  if (sql.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='projection_draft_edit_insert'").get()) return;
  const prefix = "'timeline_corrections:'";
  for (const event of ["INSERT", "UPDATE", "DELETE"] as const) {
    const key = `${event === "DELETE" ? "OLD" : "NEW"}.k`;
    const date = `substr(${key},length(${prefix})+1)`;
    const anchored = (row: "OLD" | "NEW") => `EXISTS (SELECT 1 FROM json_each(${row}.v) edit
      WHERE json_type(edit.value,'$.t_start')='text')`;
    const changed = event === "INSERT" ? anchored("NEW") : event === "DELETE" ? anchored("OLD")
      : `OLD.v IS NOT NEW.v AND (${anchored("OLD")} OR ${anchored("NEW")})`;
    sql.exec(trigger("draft_edit_" + event.toLowerCase(), event, "distill_state",
      enqueue("day", "cached.entity_id", "'upsert'", "FROM projection_changes cached",
        `cached.kind='day' AND cached.op='upsert' AND cached.entity_id<>${date}
          AND cached.entity_id BETWEEN date(${date},'-2 days') AND date(${date},'+2 days')`, "1"),
      `${key} GLOB 'timeline_corrections:*' AND ${changed}`));
  }
}

/** The marker and affected rows share the enclosing write transaction. */
export function projectionWithdrawal<T>(sql: SQL, write: () => T): T {
  return receiptTransaction(sql, () => {
    const outermost = sql.prepare("INSERT OR IGNORE INTO distill_state(k,v) VALUES ('projection_withdrawal','1')").run().changes > 0;
    const before = outermost && projectionHead(sql).urgent;
    const result = write();
    if (outermost) {
      sql.prepare("DELETE FROM distill_state WHERE k='projection_withdrawal'").run();
      if (before !== projectionHead(sql).urgent) sql.prepare(`DELETE FROM relay_receipts WHERE NOT EXISTS (
        SELECT 1 FROM relay_mailboxes b WHERE b.space=relay_receipts.space AND b.up=relay_receipts.up AND b.state='pair_reply')`).run();
    }
    return result;
  });
}

export function touchProjectionDay(sql: SQL, date: string) {
  sql.prepare(enqueue("day", "@date")).run({ date });
}

// Match the phone's 30-day timeline, including today.
export const historicalDraftWindowStart = (now: number) => localDayStartAt(now, -29);

export function historicalDraftDate(date: string, now: number) {
  return date < localDateString(now) && date >= localDateString(historicalDraftWindowStart(now));
}

/** Withdrawals can affect projected drafts on dates with no saved day. */
export function touchUnreviewedProjectionDays(sql: SQL, start: number, end: number, now: number, includeReviewed = false) {
  const days = sql.prepare<[string, string, string], { date: string }>(`
    SELECT c.entity_id AS date FROM projection_changes c LEFT JOIN days d ON d.date=c.entity_id
    WHERE c.kind='day' AND c.op='upsert' AND c.entity_id BETWEEN ? AND ?
      AND c.entity_id<=? ${includeReviewed ? "" : "AND (d.detail IS NULL OR d.detail='null')"}`).all(
    localDateString(Math.max(start, historicalDraftWindowStart(now))), localDateString(end),
    localDateString(includeReviewed ? now : localDayStartAt(now, -1)));
  for (const { date } of days) touchProjectionDay(sql, date);
}

export function withdrawProjectionRecord(hub: HubDB, id: string, alreadyQueued = false) {
  hub.db.prepare(enqueue("record_gone", "@id", "'delete'", "", "1", "1")).run({ id });
  if (!alreadyQueued) refreshHistoryVersion(hub, id);
}

export const projectionDraftDelayMs = 30_000;
// 只有新记录、草稿变了时，最多每 5 分钟给查看端推一次当天（2026-11-24，走信箱时每次推送都占当天的请求数）。
export const projectionDraftIntervalMs = 5 * 60_000;

export function scheduleProjectionDraft(sql: SQL, time: number) {
  const flushed = Number(sql.prepare<[], { v: string }>("SELECT v FROM distill_state WHERE k='projection_draft_flushed'").get()?.v ?? 0);
  const due = Math.max(time + projectionDraftDelayMs, flushed + projectionDraftIntervalMs);
  sql.prepare("INSERT OR IGNORE INTO distill_state(k,v) VALUES ('projection_draft_due',?)").run(String(due));
}

export function flushProjectionDraft(sql: SQL, time: number, date: string, refreshHistorical?: () => void) {
  if (!sql.prepare("SELECT 1 FROM distill_state WHERE k='projection_draft_due' AND CAST(v AS INTEGER)<=?").get(time)) return;
  sql.transaction(() => {
    if (sql.prepare("DELETE FROM distill_state WHERE k='projection_draft_due' AND CAST(v AS INTEGER)<=?").run(time).changes) {
      touchProjectionDay(sql, date);
      refreshHistorical?.();
      sql.prepare("INSERT INTO distill_state(k,v) VALUES ('projection_draft_flushed',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(time));
      // 新记录可能让“此刻”变成“有新活动待整理”，一起重算。
      sql.prepare(now).run();
    }
  }).immediate();
}

export function projectionHead(sql: SQL) {
  return sql.prepare<[], { epoch: number; seq: number; urgent: number; floor: number }>(`SELECT
    CAST((SELECT v FROM distill_state WHERE k='projection_epoch') AS INTEGER) AS epoch,
    COALESCE((SELECT seq FROM sqlite_sequence WHERE name='projection_changes'),0) AS seq,
    COALESCE((SELECT MAX(urgent_seq) FROM projection_changes WHERE urgent_seq>0),0) AS urgent,
    COALESCE(CAST((SELECT v FROM distill_state WHERE k='projection_floor_seq') AS INTEGER),0) AS floor`).get()!;
}

export function projectionInvalidationSince(sql: SQL, cursor: number, head = projectionHead(sql)) {
  const items = sql.prepare<[number], { kind: ProjectionKind; id: string }>(`SELECT kind,entity_id AS id FROM projection_changes
    WHERE urgent_seq>? ORDER BY urgent_seq LIMIT 1001`).all(cursor);
  return items.length > 1000 ? { kind: "projection.reset" as const, epoch: head.epoch } :
    { kind: "projection.invalidate" as const, epoch: head.epoch, to_seq: head.seq, items };
}

/** A restore/rebuild discards client cursors while retaining the current entity index. */
export function resetProjection(sql: SQL, minimumEpoch = 1) {
  sql.transaction(() => {
    sql.prepare("UPDATE distill_state SET v=MAX(CAST(v AS INTEGER)+1,?) WHERE k='projection_epoch'").run(minimumEpoch);
    sql.prepare("DELETE FROM project_context_cache").run();
    sql.prepare("UPDATE devices SET projection_window_from=NULL, projection_window_until=NULL WHERE role IN ('view','admin')").run();
    if (minimumEpoch > 1) {
      sql.prepare(`INSERT INTO distill_state(k,v) SELECT 'projection_relay_purge_epoch',v FROM distill_state WHERE k='projection_epoch'
        ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run();
      sql.prepare(`DELETE FROM relay_receipts WHERE EXISTS (SELECT 1 FROM relay_mailboxes b JOIN devices d ON d.id=b.device
        WHERE b.space=relay_receipts.space AND b.up=relay_receipts.up AND b.state='active' AND d.role IN ('view','admin'))`).run();
    }
  }).immediate();
}

// 清掉墓碑后，较早的有效实体仍要分页下发。给它们分配可确认的新序号，
// 只更新 seq（rev 随之生成），保留原来的删除时间和紧急撤回标记。
export function requeueBeforeFloor(sql: SQL, floor: number) {
  return sql.prepare(`INSERT INTO projection_changes(kind,entity_id,op,created_at)
    SELECT kind,entity_id,op,created_at FROM projection_changes WHERE seq < ? ORDER BY seq
    ON CONFLICT(kind,entity_id) DO UPDATE SET seq=excluded.seq`).run(floor).changes;
}

export function pruneProjection(sql: SQL, clock: number) {
  const cutoff = new Date(clock - 30 * 86_400_000).toISOString();
  sql.transaction(() => {
    const { epoch, seq } = projectionHead(sql);
    const min = sql.prepare<[number], { cursor: number | null }>(`SELECT MIN(projection_cursor) AS cursor
      FROM devices WHERE role IN ('view','admin') AND projection_epoch=?`).get(epoch)!.cursor;
    if (sql.prepare("SELECT 1 FROM devices WHERE role IN ('view','admin') AND projection_epoch<>? LIMIT 1").get(epoch)) return;
    const deleted = sql.prepare<[number, string], { seq: number }>(
      "DELETE FROM projection_changes WHERE op='delete' AND seq<=? AND created_at<=? RETURNING seq").all(min ?? seq, cutoff);
    if (!deleted.length) return;
    const floor = deleted.reduce((max, row) => Math.max(max, row.seq), projectionHead(sql).floor);
    sql.prepare("INSERT INTO distill_state(k,v) VALUES ('projection_floor_seq',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(floor));
    requeueBeforeFloor(sql, floor);
    resetProjection(sql);
  }).immediate();
}
