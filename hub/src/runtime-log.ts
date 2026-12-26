import { type ModelConfig, type Tier } from "../../packages/model-settings/index.ts";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants, openSync, closeSync, fstatSync, lstatSync, readSync } from "node:fs";
import { join } from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { isSafeWindowsChild } from "./file-operations.ts";
import type { HubDB } from "./db.ts";
import { InputError } from "./input-error.ts";
import { redactString } from "./redact.ts";
import { eraseAuditQueries, expireAuditQueries } from "./agent-audit.ts";
import { tryWriteWithoutWaiting } from "./db-busy.ts";
import { classifyModelError, ModelError } from "./llm/error-category.ts";
import type { LLMRequest, UsageRow, CallObserver } from "./llm/types.ts";
import { OperationLog, type OperationContext } from "./operation-log.ts";

import { retentionMs } from "./operation-events.ts";

export const SNAPSHOT_DAYS = 7;
const RETENTION = SNAPSHOT_DAYS * 86400_000;
const OUTPUT_LIMIT = 128_000;
const FAILURE_MARKER = "\n--- failure detail ---\n";
const ESCAPED_FAILURE_MARKER = "\n--- failure detail --- \n";
export const runtimeSchema = `
CREATE TABLE runtime_calls (
  id TEXT PRIMARY KEY, at TEXT NOT NULL, at_ms INTEGER NOT NULL, kind TEXT NOT NULL,
  task TEXT, tier TEXT, provider TEXT, model TEXT, transport TEXT, revision INTEGER NOT NULL,
  provider_state TEXT NOT NULL DEFAULT 'not_sent', validation_state TEXT NOT NULL DEFAULT 'not_checked',
  application_state TEXT NOT NULL DEFAULT 'pending', content_state TEXT NOT NULL DEFAULT 'available',
  request_json TEXT, response_text TEXT, response_truncated INTEGER NOT NULL DEFAULT 0,
  redactions INTEGER NOT NULL DEFAULT 0, ms INTEGER, input_tokens INTEGER, output_tokens INTEGER, error TEXT
);
CREATE INDEX runtime_calls_time ON runtime_calls(kind,at_ms DESC,id DESC);
PRAGMA user_version=11;`;

/**
 * Snapshot bodies live apart from the call rows, sealed with the current snapshot key. Deleting a record
 * marks the small call rows deleted and replaces the key in the same transaction, so every earlier body
 * becomes unreadable at once. A background pass removes the dead ciphertext in small batches; rewriting
 * megabytes of bodies inside the deletion made it wait on the other process's reads (2026-12-14).
 */
export const runtimeBodySchema = `CREATE TABLE IF NOT EXISTS runtime_call_bodies(
  id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, request TEXT, response TEXT)`;
const SNAPSHOT_KEY = "runtime_snapshot_key";
const PURGE_BATCH = 16;
type SnapshotKey = { epoch: number; key: Buffer };
type Body = { request: string | null; response: string | null };

function storedKey(hub: HubDB): SnapshotKey | null {
  const row = hub.db.prepare("SELECT v FROM distill_state WHERE k=?").get(SNAPSHOT_KEY) as { v: string } | undefined;
  if (!row) return null;
  const { epoch, key } = JSON.parse(row.v) as { epoch: number; key: string };
  return { epoch, key: Buffer.from(key, "base64") };
}
function replaceKey(hub: HubDB, epoch: number): SnapshotKey {
  const key = randomBytes(32);
  hub.db.prepare("INSERT INTO distill_state(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v")
    .run(SNAPSHOT_KEY, JSON.stringify({ epoch, key: key.toString("base64") }));
  return { epoch, key };
}
// Old rows contain base64 TEXT. SQLite also accepts BLOBs in these columns, so no
// migration or second copy of the history database is needed. 0xff cannot start UTF-8.
const DEFLATE_V1 = Buffer.from([0xff, 1]);
const MAX_COMPRESSED_INPUT = 16 * 1024 * 1024;
function seal({ key }: SnapshotKey, text: string): Buffer {
  let bytes = Buffer.from(text);
  if (bytes.length >= 1024 && bytes.length <= MAX_COMPRESSED_INPUT) {
    const packed = deflateRawSync(bytes, { level: 1 });
    if (packed.length + DEFLATE_V1.length < bytes.length) bytes = Buffer.concat([DEFLATE_V1, packed]);
  }
  const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = cipher.update(bytes), end = cipher.final();
  return Buffer.concat([iv, cipher.getAuthTag(), data, end]);
}
function unseal({ key }: SnapshotKey, sealed: string | Buffer | null): string | null {
  if (sealed === null) return null;
  const raw = typeof sealed === "string" ? Buffer.from(sealed, "base64") : sealed;
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  const data = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
  if (data[0] !== 0xff) return data.toString("utf8");
  if (!data.subarray(0, DEFLATE_V1.length).equals(DEFLATE_V1)) throw new Error("Unknown snapshot encoding");
  return inflateRawSync(data.subarray(DEFLATE_V1.length), { maxOutputLength: MAX_COMPRESSED_INPUT }).toString("utf8");
}
/** Must run inside the write transaction that stores the body. */
function writeBody(hub: HubDB, id: string, field: keyof Body, value: string) {
  const key = storedKey(hub) ?? replaceKey(hub, 1);
  // A reply must not decrypt and re-encrypt the entire prompt. Never carry a
  // counterpart sealed under a deleted epoch into the new one.
  const other = field === "request" ? "response" : "request";
  hub.db.prepare(`INSERT INTO runtime_call_bodies(id,epoch,${field}) VALUES(?,?,?)
    ON CONFLICT(id) DO UPDATE SET epoch=excluded.epoch,${field}=excluded.${field},
      ${other}=CASE WHEN epoch=excluded.epoch THEN ${other} END`)
    .run(id, key.epoch, seal(key, value));
}
/** A body sealed under an earlier key was erased with it. Legacy rows keep their inline columns. */
export function readBody(hub: HubDB, id: string): Body | null {
  const row = hub.db.prepare("SELECT epoch,request,response FROM runtime_call_bodies WHERE id=?").get(id) as
    { epoch: number; request: string | Buffer | null; response: string | Buffer | null } | undefined;
  const key = row && storedKey(hub);
  if (!row || !key || row.epoch !== key.epoch) return null;
  return { request: unseal(key, row.request), response: unseal(key, row.response) };
}
function snapshotOf(hub: HubDB, row: Row): Body {
  if (row.content_state !== "available") return { request: null, response: null };
  return readBody(hub, row.id) ?? { request: row.request_json ?? null, response: row.response_text ?? null };
}

// Both the hub and the distiller run the five-second cleanup. Invalidate a clean
// pass only when bodies can become obsolete, in the same transaction as that
// change. Ordinary writes (including new live bodies) need no scan.
const cleanGeneration = new WeakMap<HubDB, string | null>();
function invalidateBodySweep(hub: HubDB) {
  hub.db.prepare(`INSERT INTO distill_state(k,v) VALUES('runtime_body_generation',hex(randomblob(16)))
    ON CONFLICT(k) DO UPDATE SET v=excluded.v`).run();
}

/** Removes bodies whose key is gone or whose call is no longer available. Never waits for the lock. */
export function purgeSnapshotBodies(hub: HubDB): boolean {
  // Sample before scanning. A concurrent commit can cause an extra pass, never a missed one.
  // Each new connection also checks once for leftovers from older versions or a crash.
  const generation = hub.db.prepare<[], { v: string }>(
    "SELECT v FROM distill_state WHERE k='runtime_body_generation'").get()?.v ?? null;
  if (cleanGeneration.get(hub) === generation) return false;
  const dead = `SELECT b.rowid FROM runtime_call_bodies b LEFT JOIN runtime_calls r ON r.id=b.id
    WHERE b.epoch<>? OR r.content_state IS NOT 'available' LIMIT ?`;
  // Look first without a write lock: an empty pass must not add a synced commit every few seconds.
  if (!hub.db.prepare(dead).get(storedKey(hub)?.epoch ?? -1, 1)) {
    if (!hub.db.inTransaction) cleanGeneration.set(hub, generation);
    return false;
  }
  let more = false;
  const written = tryWriteWithoutWaiting(hub, () => {
    const removed = hub.db.prepare(`DELETE FROM runtime_call_bodies WHERE rowid IN (${dead})`)
      .run(storedKey(hub)?.epoch ?? -1, PURGE_BATCH).changes;
    more = removed === PURGE_BATCH;
  });
  return written && more;
}

type Row = Record<string, any>;
type FailureSnapshot = { response_text: string | null; transport: string | null; error: string | null };

function failureDetailFrom(row?: FailureSnapshot): string | null {
  if (!row?.error || !row.response_text) return null;
  const { response_text: text } = row;
  const marker = text.indexOf(FAILURE_MARKER);
  let detail: string | undefined;
  if (marker >= 0) detail = text.slice(marker + FAILURE_MARKER.length);
  // API 后端已保存服务错误的响应且拦掉了该次使用的 key。带 HTTP 状态的类别来自服务错误，
  // 不能用普通校验失败的输出充当原因，后者可能是用户记录或生成正文。
  else if (row.transport === "api" && /:[1-5]\d{2}$/.test(row.error)) {
    try {
      const body = JSON.parse(text);
      detail = [body?.error?.message, body?.error, body?.base_resp?.status_msg, body?.message, body]
        .find((value): value is string => typeof value === "string" && Boolean(value.trim()));
    } catch { detail = text; }
  }
  return detail?.trim() ? Array.from(detail.trim()).slice(0, 300).join("") : null;
}

function snapshotResponse(text: string | null): string | null {
  const marker = text?.indexOf(FAILURE_MARKER) ?? -1;
  return marker < 0 ? text : text!.slice(0, marker) || null;
}
export function contentRevision(hub: HubDB): number {
  const row = hub.db.prepare("SELECT v FROM distill_state WHERE k='content_revision'").get() as { v: string } | undefined;
  return row ? Number(JSON.parse(row.v)) || 0 : 0;
}
/** 升级后开库时就地修正旧错误列，既有类别无需重写。 */
export function sanitizeStoredModelErrors(hub: HubDB) {
  hub.db.transaction(() => {
    for (const table of ["llm_usage", "runtime_calls", "distill_requests"]) {
      const rows = hub.db.prepare(`SELECT id,error FROM ${table} WHERE error IS NOT NULL`).all() as { id: string; error: string }[];
      const update = hub.db.prepare(`UPDATE ${table} SET error=? WHERE id=?`);
      for (const { id, error } of rows) {
        const category = classifyModelError(error);
        if (category !== error) update.run(category, id);
      }
    }
  }).immediate();
}

export function expireSnapshots(hub: HubDB, now = Date.now()) {
  const expire = () => {
    const expired = hub.db.prepare(`UPDATE runtime_calls SET request_json=NULL,response_text=NULL,error=NULL,
      content_state=CASE WHEN content_state='available' THEN 'expired' ELSE content_state END
      WHERE at_ms<=? AND (content_state='available' OR error IS NOT NULL)`).run(now - RETENTION);
    if (expired.changes) invalidateBodySweep(hub);
    expireAuditQueries(hub, now);
  };
  if (hub.db.inTransaction) expire();
  else hub.db.transaction(expire)();
}
/** 与记录删除共用事务。暂不假设摘要具备完整来源链，保守清除所有正文。 */
export function eraseSnapshots(hub: HubDB) {
  // Call rows are small; only rows written before the bodies moved still carry inline text.
  hub.db.prepare(`UPDATE runtime_calls SET request_json=NULL,response_text=NULL,error=NULL,
    content_state=CASE WHEN content_state='available' THEN 'deleted' ELSE content_state END
    WHERE content_state='available' OR error IS NOT NULL`).run();
  const key = storedKey(hub);
  if (key) {
    replaceKey(hub, key.epoch + 1);
    invalidateBodySweep(hub);
  }
  eraseAuditQueries(hub);
}

export class RuntimeLog {
  readonly operations: OperationLog;
  constructor(readonly hub: HubDB) { this.operations = new OperationLog(hub); }

  begin(id: string, req: LLMRequest, config: ModelConfig): CallObserver {
    const revision = req.contentRevision ?? contentRevision(this.hub), now = Date.now();
    const safe = redactString(JSON.stringify({ system: req.system, prompt: req.prompt, schema: req.schema, refs: req.refs ?? {} }));
    const operation = this.hub.db.transaction(() => {
      expireSnapshots(this.hub, now);
      if (revision !== contentRevision(this.hub)) throw new ModelError("unknown");
      this.hub.db.prepare(`INSERT INTO runtime_calls(id,at,at_ms,kind,task,tier,provider,model,revision,redactions)
        VALUES(?,?,?,'model',?,?,?,?,?,?)`).run(id,new Date(now).toISOString(),now,req.task ?? null,req.tier,config.provider,config.model,revision,safe.count);
      writeBody(this.hub, id, "request", safe.text);
      return this.operations.start("model.call", { task:req.task, tier:req.tier, provider:config.provider },
        { component:"distill", parent:req.operation, link:{type:"runtime_call", id} });
    }).immediate();
    let attempt = 0;
    const request = (transport: "api" | "cli", payload: unknown) => {
      const encoded = redactString(JSON.stringify({ transport, request: payload, refs: req.refs ?? {} }));
      this.hub.db.transaction(() => {
        const row = this.hub.db.prepare("SELECT content_state FROM runtime_calls WHERE id=?").get(id) as Row | undefined;
        if (!row || row.content_state !== "available" || revision !== contentRevision(this.hub)) throw new ModelError("unknown");
        // 出队后、真正发送前再检查一次；API 的钥匙串读取、CLI 的初始化也可能耗时。
        this.hub.db.prepare("UPDATE runtime_calls SET transport=?,redactions=?,provider_state='sending' WHERE id=?")
          .run(transport,encoded.count,id);
        writeBody(this.hub, id, "request", encoded.text);
      }).immediate();
      operation.event("attempt", "running", { transport, attempt: ++attempt });
    };
    const response = (text: string, apiKey?: string) => {
      let keyRedactions = 0;
      if (apiKey) {
        const encoded = JSON.stringify(apiKey).slice(1, -1);
        for (const secret of new Set([encoded, apiKey])) {
          const parts = text.split(secret);
          keyRedactions += parts.length - 1;
          text = parts.join("[已脱敏:API key]");
        }
      }
      const safe = redactString(text); // 先完整脱敏再截断，避免在密钥中间截断而漏检。
      const body = safe.text.replaceAll(FAILURE_MARKER, ESCAPED_FAILURE_MARKER);
      this.hub.db.transaction(() => {
        expireSnapshots(this.hub);
        const current = this.hub.db.prepare("SELECT 1 FROM runtime_calls WHERE id=? AND content_state='available' AND revision=?")
          .get(id,contentRevision(this.hub));
        this.hub.db.prepare(`UPDATE runtime_calls SET provider_state='returned',
          response_truncated=?,redactions=redactions+? WHERE id=?`)
          .run(Number(body.length > OUTPUT_LIMIT),safe.count + keyRedactions,id);
        if (current) writeBody(this.hub, id, "response", body.slice(0,OUTPUT_LIMIT));
      }).immediate();
      operation.event("state", "running", { status: "returned", bytes: Buffer.byteLength(body), redactions: safe.count + keyRedactions });
    };
    const failure = (text: string) => {
      const safe = redactString(text);
      const detail = Array.from(safe.text.replaceAll(FAILURE_MARKER, ESCAPED_FAILURE_MARKER).trim()).slice(0, 500).join("");
      if (!detail) return;
      this.hub.db.transaction(() => {
        expireSnapshots(this.hub);
        const row = this.hub.db.prepare("SELECT * FROM runtime_calls WHERE id=? AND content_state='available' AND revision=?")
          .get(id, contentRevision(this.hub)) as Row | undefined;
        if (!row) return;
        this.hub.db.prepare("UPDATE runtime_calls SET redactions=redactions+? WHERE id=?").run(safe.count, id);
        writeBody(this.hub, id, "response", (snapshotResponse(snapshotOf(this.hub, row).response) ?? "") + FAILURE_MARKER + detail);
      }).immediate();
      operation.event("error", "failed");
    };
    return { request, response, failure };
  }

  finish(row: UsageRow, validated: boolean) {
    this.hub.db.transaction(() => {
      const current = this.hub.db.prepare<[string], { revision: number; content_state: string }>(
        "SELECT revision,content_state FROM runtime_calls WHERE id=?",
      ).get(row.id);
      if (!current) return;
      const stale = current.revision !== contentRevision(this.hub);
      this.hub.db.prepare(`UPDATE runtime_calls SET
        provider_state=CASE WHEN provider_state='returned' THEN provider_state ELSE 'failed' END,
        validation_state=?,application_state=?,ms=?,input_tokens=?,output_tokens=?,error=? WHERE id=?`)
        .run(validated ? "passed" : "failed",stale ? "discarded" : row.ok ? "pending" : "not_applied",row.ms,row.input_tokens,row.output_tokens,
          current.content_state === "available" && !stale && row.error !== null ? classifyModelError(row.error) : null,row.id);
      const outcome = !row.ok ? "failed" : stale ? "cancelled" : "succeeded";
      this.operations.linked("runtime_call",row.id)?.finish(outcome, {
        error_code: row.error === null ? undefined : classifyModelError(row.error),
        duration_ms: row.ms, status: stale ? "discarded" : validated ? "validated" : "invalid",
      });
    }).immediate();
  }

  context(id: string, text: string, ids: string[], revision: number, parent?: OperationContext) {
    const safe = redactString(JSON.stringify({ text, result_ids: ids })), now = Date.now();
    this.hub.db.transaction(() => {
      expireSnapshots(this.hub, now);
      if (revision !== contentRevision(this.hub)) throw new Error("记录已变化");
      this.hub.db.prepare(`INSERT INTO runtime_calls(id,at,at_ms,kind,revision,redactions,provider_state,validation_state,application_state)
        VALUES(?,?,?,'context',?,?,'not_applicable','not_applicable','returned')`).run(id,new Date(now).toISOString(),now,revision,safe.count);
      writeBody(this.hub, id, "request", safe.text);
      const context = this.operations.start("agent.context", { record_count: ids.length },
        { component: "agent", parent, link: {type:"runtime_call", id} });
      context.finish("succeeded");
    }).immediate();
  }

  models(params: URLSearchParams) {
    expireSnapshots(this.hub);
    const limit = Number(params.get("limit") ?? 30);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new InputError("limit 必须是 1–100");
    let cursor: [number,string] | null = null;
    if (params.has("cursor")) {
      try { cursor = JSON.parse(Buffer.from(params.get("cursor")!,"base64url").toString()); } catch { throw new InputError("cursor 无效"); }
      if (!Array.isArray(cursor) || cursor.length !== 2 || !Number.isFinite(cursor[0]) || typeof cursor[1] !== "string" || cursor[1].length > 128) throw new InputError("cursor 无效");
    }
    // 老调用只有用量与错误，不根据今天的记录拼造历史输入。
    const sql = `WITH calls AS (
      SELECT id,at,at_ms,task,tier,provider,model,transport,provider_state,validation_state,application_state,content_state,ms,input_tokens,output_tokens,error FROM runtime_calls WHERE kind='model'
      UNION ALL
      SELECT u.id,u.at,CAST((julianday(u.at)-2440587.5)*86400000 AS INTEGER),u.task,u.tier,u.provider,u.model,NULL,
        CASE WHEN u.ok=1 THEN 'returned' ELSE 'failed' END,CASE WHEN u.ok=1 THEN 'passed' ELSE 'unknown' END,'unknown','not_recorded',u.ms,u.input_tokens,u.output_tokens,u.error
        FROM llm_usage u WHERE NOT EXISTS(SELECT 1 FROM runtime_calls r WHERE r.id=u.id)
    ) SELECT *, (SELECT trace_id FROM operation_links l JOIN operation_runs r USING(trace_id)
      WHERE l.entity_type='runtime_call' AND l.entity_id=calls.id AND r.started_ms>?) AS trace_id FROM calls ${cursor ? "WHERE at_ms<? OR (at_ms=? AND id<?)" : ""} ORDER BY at_ms DESC,id DESC LIMIT ?`;
    const rows = this.hub.db.prepare(sql).all(Date.now()-retentionMs,...(cursor ? [cursor[0],cursor[0],cursor[1]] : []),limit+1) as Row[];
    const page = rows.slice(0,limit), last = page.at(-1);
    return { calls: page, next_cursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.at_ms,last.id])).toString("base64url") : null };
  }

  failureDetail(id: string | undefined): string | null {
    if (!id) return null;
    expireSnapshots(this.hub);
    const row = this.hub.db.prepare("SELECT * FROM runtime_calls WHERE id=? AND content_state='available'").get(id) as Row | undefined;
    return row ? failureDetailFrom({ ...row, response_text: snapshotOf(this.hub, row).response } as FailureSnapshot) : null;
  }

  lastFailureDetails(tiers: readonly Tier[]): Record<string, string | null> {
    expireSnapshots(this.hub);
    // 以用量表最后一次整理失败为准，测试连接和没有快照的失败都不能串用旧原因。
    const query = this.hub.db.prepare(`SELECT * FROM runtime_calls WHERE content_state='available'
      AND id=(SELECT id FROM llm_usage WHERE tier=? AND ok=0 ORDER BY id DESC LIMIT 1)`);
    return Object.fromEntries(tiers.map(tier => {
      const row = query.get(tier) as Row | undefined;
      return [tier, row ? failureDetailFrom({ ...row, response_text: snapshotOf(this.hub, row).response } as FailureSnapshot) : null];
    }));
  }

  detail(id: string): (Row & { request: any; response: string | null }) | null {
    expireSnapshots(this.hub);
    const row = this.hub.db.prepare("SELECT * FROM runtime_calls WHERE id=?").get(id) as Row | undefined;
    if (!row) return null;
    const { request_json: _request, response_text: _response, ...meta } = row;
    const body = snapshotOf(this.hub, row);
    return { ...meta, trace_id: this.operations.linked("runtime_call", id)?.span.trace_id ?? null, request: body.request ? JSON.parse(body.request) : null, response: snapshotResponse(body.response) };
  }
}

/** 调用结果在写入业务数据的同一个事务中记为已采用；失败事务也会回滚此状态。 */
export function appliedCall(hub: HubDB, id?: string) {
  if (!id) return;
  const row = hub.db.prepare("SELECT revision FROM runtime_calls WHERE id=?").get(id) as Row | undefined;
  if (row && row.revision !== contentRevision(hub)) throw new Error("记录已变化，结果未采用");
  const applied = hub.db.prepare("UPDATE runtime_calls SET application_state='applied' WHERE id=? AND application_state='pending' AND revision=?")
    .run(id,contentRevision(hub));
  if (applied.changes) new OperationLog(hub).linked("runtime_call",id)?.event("state", "succeeded", {status:"applied"});
}
export function discardedCall(hub: HubDB, id?: string) {
  if (id && hub.db.prepare("UPDATE runtime_calls SET application_state='discarded' WHERE id=? AND application_state='pending'").run(id).changes) {
    new OperationLog(hub).linked("runtime_call",id)?.event("state", "cancelled", {status:"discarded"});
  }
}

/** 只展示结构化状态字段；不返回 stderr 原文、路径、标题或任意文件。 */
export function backgroundLog(dataDir: string, source: string) {
  if (!["hub","distill","collector"].includes(source)) throw new InputError("日志来源无效");
  const logsDir = join(dataDir, "logs");
  const file = join(logsDir, `${source}.log`);
  if (process.platform === "win32") {
    const dataStat = lstatSync(dataDir, { throwIfNoEntry: false });
    if (!dataStat) return { source, events: [], skipped: 0 };
    if (!dataStat.isDirectory() || dataStat.isSymbolicLink()) throw new InputError("日志路径无效");
    const logsStat = lstatSync(logsDir, { throwIfNoEntry: false });
    if (!logsStat) return { source, events: [], skipped: 0 };
    if (!logsStat.isDirectory() || logsStat.isSymbolicLink() || !isSafeWindowsChild(dataDir, logsDir)) {
      throw new InputError("日志路径无效");
    }
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) return { source, events: [], skipped: 0 };
    if (entry.isSymbolicLink() || !entry.isFile() || !isSafeWindowsChild(logsDir, file)) {
      throw new InputError("日志路径无效");
    }
  }
  let fd: number;
  try { fd = openSync(file,constants.O_RDONLY | constants.O_NOFOLLOW); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { source, events: [], skipped: 0 }; throw error; }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new InputError("日志路径无效");
    const size = Math.min(stat.size,128 * 1024), bytes = Buffer.alloc(size);
    const read = readSync(fd,bytes,0,size,stat.size-size);
    const lines = bytes.subarray(0,read).toString("utf8").split("\n");
    if (stat.size > size) lines.shift();
    const fields = new Set(["at","step","location","category","name","code","ok","calls","failed","refused","frames","records","updated","assigned","created_threads","ignored","candidates","pending","processed","accepted","rejected","merged","facts","threads","projects","days","round","slice","assign","digest","brief","day","backfill","conversations","lifecycle","quota","dropped_ungrounded","dropped_invalid_inference"]);
    const clean = (value: unknown, depth = 0): unknown => {
      if (typeof value === "number" || typeof value === "boolean") return value;
      if (typeof value === "string" && /^[\w.:-]{1,80}$/.test(value) && redactString(value).count === 0) return value;
      if (!value || typeof value !== "object" || Array.isArray(value) || depth > 3) return undefined;
      return Object.fromEntries(Object.entries(value).filter(([key]) => fields.has(key)).flatMap(([key,v]) => {
        // 时间带时区偏移（+09:00），通用字符串规则不放行 "+"；只对 at 按时间格式单独放行。
        if (key === "at" && typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(v)) return [[key,v]];
        const safe = clean(v,depth+1); return safe === undefined ? [] : [[key,safe]];
      }));
    };
    let skipped = 0;
    const events = lines.filter(Boolean).flatMap(line => {
      try { const safe = clean(JSON.parse(line)) as Row; if (safe && typeof safe === "object" && Object.keys(safe).length) return [safe]; } catch {}
      skipped++; return [];
    }).slice(-200).reverse();
    return { source, events, skipped, modified_at: stat.mtime.toISOString() };
  } finally { closeSync(fd); }
}
