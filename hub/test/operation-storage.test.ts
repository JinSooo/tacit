import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ulid } from "../../packages/record/index.ts";
import { HubDB, openExistingHistory } from "../src/db.ts";
import { DiagnosticCases } from "../src/diagnostic-cases.ts";
import { compactHistory } from "../src/history-compact.ts";
import { dropTraceIndexes, insertEvents, pruneOperationLog, retentionMs, type JournalEvent } from "../src/operation-events.ts";
import { OperationContext, OperationLog } from "../src/operation-log.ts";
import { setup } from "./helpers.ts";

// The previous Hub executes these statements every time it opens a library.
const legacyIndexes = `
  CREATE INDEX IF NOT EXISTS operation_runs_time ON operation_runs(started_ms DESC,trace_id DESC);
  CREATE INDEX IF NOT EXISTS operation_runs_status_time ON operation_runs(status,started_ms DESC,trace_id DESC)
    WHERE status!='succeeded';
  CREATE INDEX IF NOT EXISTS operation_events_trace ON operation_events(trace_id,sequence);
  CREATE INDEX IF NOT EXISTS operation_links_trace ON operation_links(trace_id,span_id);`;

function sample(now: number, count: number) {
  const events: JournalEvent[] = [];
  for (let i = 0; i < count; i++) {
    const id = createHash("sha256").update(`sample-${i}`).digest("hex");
    const at = now - (count-i)*1000, linked = i%8 === 0, failed = i%9 === 0;
    const phases = ["intent","accepted","result"] as const;
    for (const [k,phase] of phases.entries()) {
      events.push({
        trace_id:id.slice(0,32), span_id:id.slice(32,48), parent_span_id:null, started_ms:at,
        operation:linked ? "agent.get" : "collector.status", component:linked ? "agent" : "device", device:"mac-aaaaaaaa",
        event_id:ulid(at+k), event_ms:at+k, producer_seq:events.length+1, phase,
        process_instance:"a".repeat(32), owner_host:"b".repeat(64), owner_pid:123, build:"1.1.0",
        outcome:phase === "result" ? failed ? "failed" : "succeeded" : "running",
        attrs:phase === "result" ? {status_code:failed ? 503 : 200} : linked ? {tool:"codex"} : {transport:"direct"},
        link:linked && phase === "accepted" ? {type:"agent_read",id:ulid(at)} : undefined,
      });
    }
  }
  return events;
}

test("the same chronological journal uses fewer encrypted SQLite pages with identical rows and indexed reads", () => {
  const old = setup(), current = setup();
  try {
    const before = old.db.db, after = current.db.db, now = Date.now();
    before.exec(dropTraceIndexes + legacyIndexes);
    const events = sample(now,2048);
    const measure = (db: HubDB["db"]) => {
      db.transaction(() => insertEvents(db,events,now)).immediate();
      expect(db.pragma("integrity_check",{simple:true})).toBe("ok");
      const pages = Number(db.pragma("page_count",{simple:true}));
      const free = Number(db.pragma("freelist_count",{simple:true}));
      return {pages, free, bytes:pages * Number(db.pragma("page_size",{simple:true}))};
    };
    const a = measure(before), b = measure(after);
    console.info("2,048 synthetic operations (6,144 events, 256 links)", {before:a, after:b});
    expect(b.pages-b.free).toBeLessThan(a.pages-a.free);
    expect(b.bytes).toBeLessThan(a.bytes);
    for (const [table,count] of [["operation_runs",2048],["operation_events",6144],["operation_links",256]] as const) {
      const sql = `SELECT * FROM ${table} ORDER BY rowid`;
      const rows = after.prepare(sql).all();
      expect(rows).toHaveLength(count);
      expect(rows).toEqual(before.prepare(sql).all());
    }
    for (const sql of [
      "SELECT * FROM operation_runs WHERE (started_ms,trace_id)<(?,?) ORDER BY started_ms DESC,trace_id DESC LIMIT 10",
      "SELECT * FROM operation_runs WHERE status!='succeeded' AND status=? ORDER BY started_ms DESC,trace_id DESC LIMIT 10",
      "SELECT * FROM operation_events WHERE trace_id=? AND event_ms BETWEEN ? AND ? ORDER BY sequence LIMIT 10",
      "SELECT * FROM operation_links WHERE trace_id=?",
    ]) {
      const plan = (db: HubDB["db"]) => db.prepare<unknown[], {detail:string}>("EXPLAIN QUERY PLAN "+sql)
        .all(...Array(sql.split("?").length-1).fill(null)).map(row => row.detail);
      expect(plan(after)).toEqual(plan(before));
      expect(plan(after)).toEqual([expect.stringContaining("SEARCH")]);
    }
  } finally { old.cleanup(); current.cleanup(); }
});

test("legacy indexes stay live until offline compaction, then both versions can read, retry, link and expire the trace", () => {
  const ctx = setup();
  try {
    const {file,config} = ctx;
    const db = ctx.db.db;
    db.exec(dropTraceIndexes + legacyIndexes);
    const log = new OperationLog(ctx.db), calls = new DiagnosticCases(ctx.db);
    const root = log.start("agent.get"), id = root.span.trace_id, link = ulid();
    const child = log.start("model.call", {}, {parent:root, link:{type:"runtime_call",id:link}});
    child.finish("failed",{error_code:"interrupted"});
    root.finish("failed");
    const trace = log.trace(id), report = calls.create({trace_ids:[id]}), snapshot = calls.get(report.id);
    const columns = (sql: HubDB["db"]) => (sql.pragma("index_info(operation_events_trace)") as {name:string}[]).map(r => r.name);
    // Ensure the offline command will publish a smaller copy, even on tiny fixtures.
    db.exec("CREATE TABLE scratch(x); INSERT INTO scratch VALUES(zeroblob(1048576)); DROP TABLE scratch");
    ctx.db.close();
    ctx.db = new HubDB(file,config.dbKey,{fileMustExist:true});
    expect(columns(ctx.db.db)).toEqual(["trace_id","sequence"]);
    expect(new OperationLog(ctx.db).trace(id)).toEqual(trace);
    ctx.db.close();
    const result = compactHistory(ctx.dir,config.dbKey);
    expect(result.after).toBeLessThan(result.before);
    const rollback = openExistingHistory(file,config.dbKey,false);
    try {
      expect(columns(rollback)).toEqual(["trace_id"]);
      const version = rollback.pragma("schema_version",{simple:true});
      rollback.exec(legacyIndexes);
      expect(rollback.pragma("schema_version",{simple:true})).toBe(version);
    } finally { rollback.close(); }
    ctx.db = new HubDB(file,config.dbKey,{fileMustExist:true});
    const reopened = new OperationLog(ctx.db);
    new OperationContext(ctx.db,root.span).finish("succeeded");
    expect(reopened.trace(id)).toEqual(trace);
    expect(reopened.linked("runtime_call",link)?.span.span_id).toBe(child.span.span_id);
    expect(new DiagnosticCases(ctx.db).get(report.id)).toEqual(snapshot);
    const next = reopened.start("agent.get");
    next.finish("succeeded");
    expect(reopened.trace(next.span.trace_id).run?.status).toBe("succeeded");
    pruneOperationLog(ctx.db.db,Date.now()+retentionMs+1);
    expect(reopened.trace(id).run).toBeNull();
    expect(ctx.db.db.prepare("SELECT 1 FROM operation_links").get()).toBeUndefined();
    expect(new DiagnosticCases(ctx.db).get(report.id)).toBeNull();
  } finally { ctx.cleanup(); }
});
