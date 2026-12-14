import { currentOperation, OperationLog } from "../operation-log.ts";
// 提炼请求队列（契约：docs/contracts.md 4.8）。客户端只往队列里放请求，由常驻的提炼进程领取执行，
// 避免两个进程同时调用模型、争同一个库。
import { ulid } from "../../../packages/record/index.ts";
import type { HubDB } from "../db.ts";
import { InputError } from "../input-error.ts";
import { localDateString, localDayStart, localDayStartAt } from "../local-date.ts";
import { classifyModelError, type ModelErrorCode } from "../llm/error-category.ts";

export const requestsSchema = `
CREATE TABLE IF NOT EXISTS distill_requests(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('round','backfill')),date_from TEXT,date_to TEXT,status TEXT NOT NULL CHECK(status IN ('queued','running','done','failed')),created_at TEXT NOT NULL,started_at TEXT,finished_at TEXT,error TEXT,progress_done INTEGER,progress_total INTEGER);
CREATE INDEX IF NOT EXISTS distill_requests_status ON distill_requests(status,created_at);
PRAGMA user_version=6;
`;

export type RequestKind = "round" | "backfill" | "regen_days" | "organize_now";
export type RequestStatus = "queued" | "running" | "done" | "failed";
export interface DistillRequest {
  id: string; kind: RequestKind; from?: string; to?: string; status: RequestStatus;
  created_at: string; started_at?: string; finished_at?: string; error?: string; progress?: { done: number; total: number };
  /** 只有“现在整理”：做完时仍是草稿、下一轮会再试的段数。 */
  unfinished_drafts?: number;
}
interface Row {
  id: string; kind: RequestKind; date_from: string | null; date_to: string | null; status: RequestStatus; created_at: string;
  started_at: string | null; finished_at: string | null; error: string | null; progress_done: number | null; progress_total: number | null;
  organize_now: number;
  unfinished_drafts: string | null;
}

/** 默认范围：含今天在内的最近 30 天。 */
export function defaultBackfillRange(now = Date.now()): { from: string; to: string } {
  return { from: localDateString(localDayStartAt(now, -29)), to: localDateString(now) };
}

function decode(row: Row): DistillRequest {
  const r: DistillRequest = { id: row.id, kind: row.organize_now ? "organize_now" : row.kind, status: row.status, created_at: row.created_at };
  if (row.date_from !== null) r.from = row.date_from;
  if (row.date_to !== null) r.to = row.date_to;
  if (row.started_at !== null) r.started_at = row.started_at;
  if (row.finished_at !== null) r.finished_at = row.finished_at;
  if (row.error !== null) r.error = row.error;
  if (row.progress_total !== null) r.progress = { done: row.progress_done ?? 0, total: row.progress_total };
  if (row.organize_now && row.unfinished_drafts !== null) r.unfinished_drafts = Number(row.unfinished_drafts);
  return r;
}

// 固定本次请求的日期清单，避免冷却期间导入或删除记录导致续跑位置错位。
const regenKey = (id: string) => `regen_days_progress:${id}`;
type RegenProgress = { dates: string[]; error?: ModelErrorCode };

// This mode is local queue metadata. Keep the existing on-disk request kinds readable by older backups.
const organizeMode = "EXISTS (SELECT 1 FROM distill_state WHERE k='organize_now_request:' || distill_requests.id)";
const unfinishedKey = (id: string) => `organize_now_unfinished:${id}`;
const requestRows = `SELECT *, ${organizeMode} AS organize_now,
  (SELECT v FROM distill_state WHERE k='organize_now_unfinished:' || distill_requests.id) AS unfinished_drafts FROM distill_requests`;
const openRequests = "status IN ('queued','running')";

export class DistillRequests {
  constructor(readonly hub: HubDB) {}
  private get sql() { return this.hub.db; }

  /** 校验并入队。同类请求已在排队或执行时返回那一个（created=false），不重复入队。 */
  create(body: unknown, now = Date.now()): { request: DistillRequest; created: boolean } {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("请求体必须是对象");
    const b = body as Record<string, unknown>;
    if (b.kind !== "round" && b.kind !== "backfill" && b.kind !== "regen_days") throw new InputError("kind 必须是 round、backfill 或 regen_days");
    let from: string | null = null, to: string | null = null;
    if (b.kind === "round") {
      if (b.from !== undefined || b.to !== undefined) throw new InputError("round 不接受日期范围");
    } else {
      if (b.kind === "regen_days" && (b.from === undefined || b.to === undefined)) throw new InputError("regen_days 必须提供 from 和 to");
      if ((b.from === undefined) !== (b.to === undefined)) throw new InputError("from 和 to 要同时提供或同时省略");
      if (b.from === undefined) ({ from, to } = defaultBackfillRange(now));
      else {
        if (typeof b.from !== "string" || typeof b.to !== "string" || localDayStart(b.from) === null || localDayStart(b.to) === null) throw new InputError("日期必须是 YYYY-MM-DD");
        if (b.from > b.to) throw new InputError("from 不能晚于 to");
        if (b.kind === "regen_days") {
          const calendarDay = (date: string) => Date.parse(`${date}T00:00:00Z`);
          if ((calendarDay(b.to) - calendarDay(b.from)) / 86_400_000 >= 31) throw new InputError("regen_days 最多 31 天");
        }
        from = b.from; to = b.to;
      }
    }
    return this.sql.transaction(() => {
      const open = this.sql.prepare(`${requestRows} WHERE kind=? AND ${openRequests} AND NOT ${organizeMode}
        ORDER BY created_at LIMIT 1`).get(b.kind) as Row | undefined;
      if (open) {
        currentOperation(this.sql)?.event("state","running",{status:"coalesced"});
        return { request: decode(open), created: false };
      }
      return { request: this.enqueue(b.kind as "round" | "backfill" | "regen_days", from, to, now), created: true };
    }).immediate();
  }

  /** The canonical day comes from the hub clock, including when the viewer is in another time zone. */
  organizeNow(now: number, device?: string) {
    return this.sql.transaction(() => {
      const date = localDateString(now);
      const key = device === undefined ? null : `organize_now_device:${device}`;
      if (key) {
        const entry = this.sql.prepare("SELECT v FROM distill_state WHERE k=?").get(key) as { v: string } | undefined;
        const previous = entry && JSON.parse(entry.v) as { at: number; id: string };
        if (previous && now - previous.at < 5 * 60_000) {
          return { request: this.get(previous.id), created: false, already_organizing: true };
        }
      }
      const open = this.sql.prepare(`${requestRows} WHERE kind='regen_days' AND date_from=? AND ${openRequests}
        AND ${organizeMode} ORDER BY created_at LIMIT 1`).get(date) as Row | undefined;
      const request = open ? decode(open) : this.enqueue("organize_now", date, date, now);
      if (key) this.sql.prepare("INSERT OR REPLACE INTO distill_state(k,v) VALUES(?,?)")
        .run(key, JSON.stringify({ at: now, id: request.id }));
      return { request, created: !open, already_organizing: !!open };
    }).immediate();
  }

  private enqueue(kind: RequestKind, from: string | null, to: string | null, now: number): DistillRequest {
    const id = ulid();
    this.sql.prepare("INSERT INTO distill_requests(id,kind,date_from,date_to,status,created_at) VALUES(?,?,?,?,'queued',?)")
      .run(id, kind === "organize_now" ? "regen_days" : kind, from, to, new Date(now).toISOString());
    if (kind === "organize_now") this.sql.prepare("INSERT INTO distill_state(k,v) VALUES(?,?)")
      .run(`organize_now_request:${id}`, "true");
    const operation = currentOperation(this.sql) ?? new OperationLog(this.hub).start("distill.request", {kind}, {component:"distill"});
    operation.link("distill_request", id);
    operation.event("state","running",{kind,status:"queued"});
    operation.queued = true;
    return this.get(id)!;
  }

  get(id: string): DistillRequest | null {
    const row = this.sql.prepare(`${requestRows} WHERE id=?`).get(id) as Row | undefined;
    return row ? decode(row) : null;
  }

  list(limit = 20): DistillRequest[] {
    return (this.sql.prepare(`${requestRows} ORDER BY created_at DESC,id DESC LIMIT ?`).all(limit) as Row[]).map(decode);
  }

  /** 领取最早排队的请求并置为 running；没有返回 null。 */
  claim(now = Date.now()): DistillRequest | null {
    return this.sql.transaction(() => {
      const row = this.sql.prepare("SELECT id FROM distill_requests WHERE status='queued' ORDER BY created_at,id LIMIT 1").get() as { id: string } | undefined;
      if (!row) return null;
      this.sql.prepare("UPDATE distill_requests SET status='running',started_at=? WHERE id=?").run(new Date(now).toISOString(), row.id);
      this.operation(row.id)?.event("attempt","running",{status:"claimed"});
      return this.get(row.id);
    }).immediate();
  }

  progress(id: string, done: number, total: number) {
    this.sql.prepare("UPDATE distill_requests SET progress_done=?,progress_total=? WHERE id=?").run(done, total, id);
  }

  noteUnfinishedDrafts(id: string, count: number) {
    this.sql.prepare("INSERT INTO distill_state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(unfinishedKey(id), String(count));
  }

  regenProgress(id: string): RegenProgress | null {
    const row = this.sql.prepare("SELECT v FROM distill_state WHERE k=?").get(regenKey(id)) as { v: string } | undefined;
    return row ? JSON.parse(row.v) : null;
  }

  saveRegenProgress(id: string, done: number, checkpoint: RegenProgress) {
    this.sql.transaction(() => {
      this.sql.prepare("INSERT INTO distill_state VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(regenKey(id), JSON.stringify(checkpoint));
      this.progress(id, done, checkpoint.dates.length);
    })();
  }

  operation(id: string) { return new OperationLog(this.hub).linked("distill_request",id); }

  requeue(id: string) {
    this.sql.transaction(() => {
      const update = this.sql.prepare("UPDATE distill_requests SET status='queued' WHERE id=? AND status='running'").run(id);
      if (update.changes) this.operation(id)?.event("state","running",{status:"requeued",retryable:true});
    })();
  }

  finish(id: string, error?: string, now = Date.now()) {
    this.sql.transaction(() => {
      const update = this.sql.prepare("UPDATE distill_requests SET status=?,finished_at=?,error=? WHERE id=? AND status IN ('queued','running')")
        .run(error === undefined ? "done" : "failed", new Date(now).toISOString(), error === undefined ? null : classifyModelError(error), id);
      if (!update.changes) return;
      this.sql.prepare("DELETE FROM distill_state WHERE k=?").run(regenKey(id));
      this.operation(id)?.finish(error === undefined ? "succeeded" : "failed", {error_code:error === undefined ? undefined : classifyModelError(error)});
    })();
  }

  /** 冷却中崩溃可能来不及重新排队；保留这些请求的续跑位置。 */
  recoverInterrupted(now = Date.now()): number {
    return this.sql.transaction(() => {
      const running = this.sql.prepare<[], {id:string}>("SELECT id FROM distill_requests WHERE status='running'").all();
      if (this.sql.prepare("SELECT 1 FROM distill_state WHERE k='llm_cooldown'").get()) {
        for (const {id} of running) this.operation(id)?.event("state","running",{status:"recovered",retryable:true});
        return this.sql.prepare("UPDATE distill_requests SET status='queued' WHERE status='running'").run().changes;
      }
      for (const {id} of running) this.operation(id)?.finish("abandoned",{error_code:"interrupted"});
      this.sql.prepare("DELETE FROM distill_state WHERE k IN (SELECT 'regen_days_progress:' || id FROM distill_requests WHERE status='running')").run();
      return this.sql.prepare("UPDATE distill_requests SET status='failed',finished_at=?,error='unknown' WHERE status='running'").run(new Date(now).toISOString()).changes;
    }).immediate();
  }
}

/** v12：保留原请求、状态、进度，重建带有新种类约束的队列表。 */
export const regenDaysRequestsSchema = `
ALTER TABLE distill_requests RENAME TO distill_requests_v11;
CREATE TABLE distill_requests(id TEXT PRIMARY KEY,kind TEXT NOT NULL CHECK(kind IN ('round','backfill','regen_days')),date_from TEXT,date_to TEXT,status TEXT NOT NULL CHECK(status IN ('queued','running','done','failed')),created_at TEXT NOT NULL,started_at TEXT,finished_at TEXT,error TEXT,progress_done INTEGER,progress_total INTEGER);
INSERT INTO distill_requests SELECT * FROM distill_requests_v11;
DROP TABLE distill_requests_v11;
CREATE INDEX distill_requests_status ON distill_requests(status,created_at);
PRAGMA user_version=12;
`;
