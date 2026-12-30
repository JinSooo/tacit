import { afterEach, beforeEach, expect, test } from "bun:test";
import { ulid } from "../../packages/record/index.ts";
import { DiagnosticCases } from "../src/diagnostic-cases.ts";
import { insertEvents, makeEvent, newSpan, newTrace, pruneOperationLog, retentionMs, type Span } from "../src/operation-events.ts";
import { OperationLog } from "../src/operation-log.ts";
import { pollRetentionMs } from "../src/poll-retention.ts";
import { setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());

function trace(at: number, operation = "projection.pull", failed = false, parent?: Span) {
  const span: Span = { trace_id:parent?.trace_id ?? newTrace(), span_id:newSpan(), parent_span_id:parent?.span_id ?? null,
    operation, component:"device", device:"example", started_ms:at };
  const rows = [makeEvent(span,"intent","running"), makeEvent(span,"accepted","running"),
    makeEvent(span,"result",failed ? "failed" : "succeeded",{status_code:failed ? 503 : 200})];
  for (const row of rows) row.event_ms = at;
  insertEvents(ctx.db.db,rows,at);
  return span;
}

test("a long diagnostic window ranks older failures including children without checking every successful run", () => {
  const db = ctx.db.db, cases = new DiagnosticCases(ctx.db), now = Date.now()-100;
  const old = now - 2*pollRetentionMs;
  const failure = trace(old,"sync",true);
  const recovered = trace(old+1,"plugin.run");
  trace(old+1,"sync.apply",true,recovered);
  trace(old+2,"model.call",true);
  const hidden = trace(old+3);
  const polls = db.transaction(() => Array.from({length:1_000}, (_,i) => trace(now-1_000+i))).immediate();
  const a = trace(now), b = trace(now);
  // Earlier wall time, but delivered after b. Ties use the largest sequence over the whole window.
  const late = makeEvent(a,"attempt","running");
  late.event_ms = now-2_000;
  insertEvents(db,[late],now);
  const visited = new Set<string>();
  db.function("visit", id => { visited.add(String(id)); return 1; });
  db.exec("CREATE TEMP VIEW operation_runs AS SELECT * FROM main.operation_runs WHERE visit(trace_id)");
  const input = {category:"sync",minutes:7*24*60};
  const report = cases.create(input);
  expect(report.trace_ids).toEqual([recovered.trace_id,failure.trace_id,a.trace_id,b.trace_id,
    ...polls.slice(-46).reverse().map(row => row.trace_id)]);
  expect(report.summary.truncated).toBe(true);
  expect(visited.size).toBeLessThan(250);
  expect(cases.create({...input,trace_ids:[polls[0]!.trace_id]}).trace_ids).toEqual([polls[0]!.trace_id]);
  expect(() => cases.create({...input,trace_ids:[hidden.trace_id]})).toThrow("没有可用事件");
  expect(cases.create({category:"audio",minutes:7*24*60}).trace_ids).toEqual([]);
});

test("a tied boundary, many events in one trace, and failure bursts cannot hide later evidence", () => {
  const db = ctx.db.db, cases = new DiagnosticCases(ctx.db), now = Date.now()-100;
  const older = trace(now-20,"sync",true);
  const group = db.transaction(() => Array.from({length:120}, () => trace(now))).immediate();
  const delayed = makeEvent(group[0]!,"state","running");
  delayed.event_ms = now-10;
  insertEvents(db,[delayed],now);
  const busy = trace(now+1);
  const states = Array.from({length:300}, () => ({...makeEvent(busy,"state","running"), event_ms:now-1}));
  db.transaction(() => insertEvents(db,states,now)).immediate();
  const input = {category:"sync",minutes:1};
  const early = cases.create(input);
  expect(early.trace_ids).toEqual([older.trace_id,busy.trace_id]);
  expect(early.summary).toMatchObject({truncated:true,event_count:240});
  const to = new Date(now).toISOString();
  const from = new Date(now-100).toISOString();
  const tied = cases.create({category:"sync",from,to});
  expect(tied.trace_ids).toEqual([older.trace_id,group[0]!.trace_id,...group.slice(-48).reverse().map(row => row.trace_id)]);
  const failures = db.transaction(() => Array.from({length:300}, (_,i) => trace(now-1_000+i,"sync",true))).immediate();
  const burst = cases.create(input);
  expect(burst.trace_ids).toEqual([older.trace_id,...failures.slice(-49).reverse().map(row => row.trace_id)]);
});

test("status filters preserve cursor order and see a running operation finish", () => {
  const log = new OperationLog(ctx.db), now = Date.now()-10;
  const failed = ctx.db.db.transaction(() => Array.from({length:5}, () => trace(now,"sync",true))).immediate();
  const ids = failed.map(x => x.trace_id).sort().reverse();
  const ok = trace(now,"sync");
  const live = log.start("sync");
  const page = log.list(new URLSearchParams({operation:"sync",status:"failed",limit:"2"}));
  expect(page.runs.map(x => x.trace_id)).toEqual(ids.slice(0,2));
  const next = log.list(new URLSearchParams({status:"failed",cursor:page.next_cursor!}));
  expect(next.runs.map(x => x.trace_id)).toEqual(ids.slice(2));
  const list = (status: string) => log.list(new URLSearchParams({status})).runs.map(x => x.trace_id);
  expect(list("succeeded")).toEqual([ok.trace_id]);
  expect(list("running")).toEqual([live.span.trace_id]);
  expect(log.trace(live.span.trace_id).run?.status).toBe("running");
  live.finish("cancelled");
  expect(list("running")).toEqual([]);
  expect(list("cancelled")).toEqual([live.span.trace_id]);
  expect(log.trace(live.span.trace_id).run?.status).toBe("cancelled");
});

test("link expiry honors both the parent clock and an older event delivered to a live trace", () => {
  const db = ctx.db.db, now = Date.now()-10;
  const expired = trace(now-retentionMs,"sync"), live = trace(now,"sync");
  const link = (span: Span, at: number) => {
    const event = makeEvent(span,"state","running",{}, {type:"agent_read",id:ulid()});
    event.event_ms = at;
    insertEvents(db,[event],now-1);
    return event.event_id;
  };
  link(expired,now);
  link(live,now-retentionMs);
  const keep = link(live,now-retentionMs+1);
  const links = () => db.prepare("SELECT event_id FROM operation_links").pluck().all();
  expect(links()).toHaveLength(3);
  pruneOperationLog(db,now);
  expect(links()).toEqual([keep]);
  pruneOperationLog(db,now);
  expect(links()).toEqual([keep]);
});
