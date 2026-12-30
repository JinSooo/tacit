import { afterEach, beforeEach, expect, test } from "bun:test";
import { OperationLog, inOperation } from "../src/operation-log.ts";
import { pollRetentionMs, prunePollPage } from "../src/poll-retention.ts";
import { DiagnosticCases } from "../src/diagnostic-cases.ts";
import { HubDB } from "../src/db.ts";
import { fixture, setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());

function poll(name = "projection.pull") {
  return new OperationLog(ctx.db).start(name, { transport:"direct" }, { component:"device", root:true });
}

test("a burst of direct polls writes nearby trace keys without merging requests or breaking a parent trace", () => {
  const db = ctx.db.db, log = new OperationLog(ctx.db);
  const ids = db.transaction(() => Array.from({ length: 48 }, (_, i) => {
    const request = log.start("projection.pull", { transport:"direct" }, { component:"device", root:true, batchedPull:true });
    request.finish(i === 17 ? "failed" : "succeeded");
    return request.span.trace_id;
  }))();
  expect(ids.every(id => /^[0-9a-f]{32}$/.test(id))).toBe(true);
  expect(new Set(ids).size).toBe(ids.length);
  // Adjacent high bits keep a short burst on neighboring index pages. Even a
  // burst straddling a timestamp boundary may touch two such prefixes.
  expect(new Set(ids.map(id => id.slice(0, 6))).size).toBeLessThanOrEqual(2);
  for (const [i, id] of ids.entries()) {
    const trace = log.trace(id)!;
    expect(trace.run?.status).toBe(i === 17 ? "failed" : "succeeded");
    expect(trace.events.map(e => e.phase)).toEqual(["intent", "accepted", "result"]);
  }
  const parent = log.start("sync.upload");
  const child = inOperation(parent, () => log.start("projection.pull", { transport:"direct" }, { component:"device", batchedPull:true }));
  expect(child.span.trace_id).toBe(parent.span.trace_id);
  expect(child.span.parent_span_id).toBe(parent.span.span_id);
  child.finish("succeeded");
  parent.finish("succeeded");
});

test("24h applies only to complete standalone successful polls, including pre-upgrade traces", () => {
  const db = ctx.db.db, log = new OperationLog(ctx.db);
  const old = poll(), failed = poll(), linked = poll(), retry = poll(), child = poll(), partial = poll();
  const agent = poll("agent.get"), audio = poll("audio.transcribe"), write = poll("projection.ack"), state = poll("collector.status");
  const record = fixture();
  ctx.db.ingest([record]);
  failed.finishResponse(503);
  retry.event("attempt");
  inOperation(child, () => log.start("model.call").finish("succeeded"));
  state.event("state","running",{failed_transcripts:1});
  const all = [old, failed, retry, linked, child, partial, agent, audio, write, state];
  for (const step of all) step.finishResponse(200);
  db.prepare("DELETE FROM operation_events WHERE trace_id=? AND phase='accepted'").run(partial.span.trace_id);
  db.prepare("INSERT INTO operation_links SELECT 'agent_read',?,trace_id,span_id,event_id FROM operation_events WHERE trace_id=? AND phase='intent'")
    .run(record.id,linked.span.trace_id);
  const cases = new DiagnosticCases(ctx.db);
  const id = old.span.trace_id;
  const report = cases.create({trace_ids:[id]});
  expect(Date.parse(report.expires_at)).toBe(old.span.started_ms + pollRetentionMs);
  expect(cases.get(report.id)).toBeTruthy();
  const now = Date.now();
  const first = db.transaction(() => prunePollPage(db,old.span.started_ms + pollRetentionMs - 1)).immediate();
  expect(first.count).toBe(0);
  const at = now-pollRetentionMs-1;
  db.prepare("UPDATE operation_runs SET started_ms=?,ended_ms=?").run(at,at);
  db.prepare("UPDATE operation_events SET event_ms=?").run(at);
  expect(cases.get(report.id)).toBeNull();
  expect(log.trace(id).run).toBeNull();
  expect(() => cases.create({minutes:1500,trace_ids:[id]})).toThrow();
  const expected = all.slice(1).map(op => op.span.trace_id).sort();
  expect(log.list(new URLSearchParams()).runs.map(run=>run.trace_id).sort()).toEqual(expected);
  const fresh = poll("records.get");
  fresh.finishResponse(200);
  const batch = db.transaction((after?: {started_ms:number;trace_id:string}) => prunePollPage(db,now,after,2));
  let page = batch.immediate();
  while (page.next) page = batch.immediate(page.next);
  expect(db.prepare("SELECT 1 FROM operation_events WHERE trace_id=?").get(id)).toBeUndefined();
  expect(db.prepare("SELECT 1 FROM diagnostic_cases WHERE id=?").get(report.id)).toBeUndefined();
  for (const key of [...expected,fresh.span.trace_id]) expect(log.trace(key).events.length).toBeGreaterThan(0);
  expect(ctx.db.get(record.id)?.body).toBe(record.body);
});

test("interrupted prune rolls back both sides and never deletes a link", () => {
  const db = ctx.db.db;
  const op = poll("audio.sync");
  op.finishResponse(200);
  const cutoff = op.span.started_ms + pollRetentionMs;
  db.exec("CREATE TRIGGER interrupt BEFORE DELETE ON operation_runs BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  expect(() => db.transaction(() => prunePollPage(db,cutoff)).immediate()).toThrow("interrupted");
  expect(new OperationLog(ctx.db).trace(op.span.trace_id).events).toHaveLength(3);
  db.exec("DROP TRIGGER interrupt");
  expect(db.transaction(() => prunePollPage(db,cutoff)).immediate().count).toBe(1);
});

test("a reported gap or conflicting phase order protects an otherwise successful query", () => {
  const db = ctx.db.db;
  const op = poll();
  op.finishResponse(200);
  const prune = db.transaction(() => prunePollPage(db,Date.now()+pollRetentionMs));
  db.prepare("INSERT INTO operation_gaps VALUES('test',?,?,1)").run(op.span.started_ms, Date.now());
  expect(prune.immediate().count).toBe(0);
  db.exec("DELETE FROM operation_gaps; UPDATE operation_events SET producer_seq=-1 WHERE phase='result'");
  expect(prune.immediate().count).toBe(0);
  expect(new OperationLog(ctx.db).trace(op.span.trace_id).events).toHaveLength(3);
});

test("pre-upgrade reports expire atomically with a referenced poll, without touching other reports", () => {
  const old = poll(), failure = poll(), unrelated = poll("projection.ack");
  old.finishResponse(200);
  failure.finishResponse(503);
  unrelated.finishResponse(200);
  const cases = new DiagnosticCases(ctx.db);
  const mixed = cases.create({trace_ids:[failure.span.trace_id, old.span.trace_id]});
  const preserved = cases.create({trace_ids:[unrelated.span.trace_id, failure.span.trace_id]});
  const original = cases.get(preserved.id);
  expect(mixed.trace_ids.at(-1)).toBe(old.span.trace_id);
  ctx.db.db.exec("DROP INDEX diagnostic_cases_traces");
  // An older release stored a longer expiry even for a successful poll.
  ctx.db.db.prepare("UPDATE diagnostic_cases SET expires_ms=? WHERE id=?").run(Date.now()+7*pollRetentionMs,mixed.id);
  ctx.db.close();
  ctx.db = new HubDB(ctx.file, ctx.config.dbKey, { fileMustExist:true, screenTextClock:()=>0 });
  const db = ctx.db.db;
  const reports = () => (db.prepare("SELECT id FROM diagnostic_cases ORDER BY id").all() as {id:string}[]).map(row=>row.id);
  const prune = db.transaction(() => prunePollPage(db,old.span.started_ms+pollRetentionMs));
  db.exec("CREATE TRIGGER stop_page BEFORE DELETE ON operation_events BEGIN SELECT RAISE(ABORT,'cancel page'); END");
  expect(() => prune.immediate()).toThrow("cancel page");
  expect(reports()).toEqual([mixed.id,preserved.id].sort());
  db.exec("DROP TRIGGER stop_page");
  expect(prune.immediate().count).toBe(1);
  expect(reports()).toEqual([preserved.id]);
  expect(new DiagnosticCases(ctx.db).get(preserved.id)).toEqual(original);
  expect(db.pragma("integrity_check",{simple:true})).toBe("ok");
});

test("a damaged report cannot prevent reopening the library or cause a partial prune", () => {
  const old = poll();
  old.finishResponse(200);
  ctx.db.db.exec("DROP INDEX diagnostic_cases_traces");
  ctx.db.db.prepare("INSERT INTO diagnostic_cases VALUES(?,?,?)").run("damaged",Date.now()+7*pollRetentionMs,"{");
  ctx.db.close();
  ctx.db = new HubDB(ctx.file, ctx.config.dbKey, { fileMustExist:true, screenTextClock:()=>0 });
  const db = ctx.db.db;
  expect(() => db.transaction(() => prunePollPage(db,old.span.started_ms+pollRetentionMs)).immediate()).toThrow();
  expect(new OperationLog(ctx.db).trace(old.span.trace_id).events).toHaveLength(3);
});
