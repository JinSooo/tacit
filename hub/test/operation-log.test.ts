import { afterEach, beforeEach, expect, test } from "bun:test";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import buttonIDs from "../../packages/diagnostics/button-ids.json";
import eventSchema from "../../packages/diagnostics/operation-event.schema.json";
import { createHandler } from "../src/server.ts";
import { HubDB } from "../src/db.ts";
import { DiagnosticCases } from "../src/diagnostic-cases.ts";
import { OperationContext, OperationLog, inOperation } from "../src/operation-log.ts";
import { pruneOperationLog, retentionMs } from "../src/operation-events.ts";
import { DistillRequests } from "../src/distill/requests.ts";
import { createLLM } from "../src/llm/index.ts";
import { RuntimeLog } from "../src/runtime-log.ts";
import { fixture, setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());

function api() {
  const host = "127.0.0.1:47823";
  const handler = createHandler({ db:ctx.db,token:ctx.config.token,agentToken:"synthetic-agent",port:47823,
    settings:{dataDir:ctx.dir,env:{},llm:{readKey:()=>"fictional-api-key"}} });
  return (path: string, method = "GET", body?: object, token = ctx.config.token) => handler(new Request("http://"+host+path, {
    method,headers:{host,Authorization:`Bearer ${token}`,"content-type":"application/json"},
    ...(body ? {body:JSON.stringify(body)} : {}),
  }));
}

test("a successful HTTP exchange keeps the model's quota failure, its parent click, and a portable content-free case", async () => {
  const request = api();
  const secret = "fictional-sensitive-model-name";
  const model = Bun.serve({hostname:"127.0.0.1",port:0,fetch:()=>Response.json({error:{code:"insufficient_quota",message:secret}},{status:402})});
  try {
    const response = await request("/v1/settings/models/test","POST",{tier:"hour",config:{
      provider:"openai-compatible",model:secret,base_url:model.url.origin,
    }});
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ok:false,error:"quota:402"});
    const id = response.headers.get("x-tacit-trace-id")!;
    const log = new OperationLog(ctx.db);
    const traced = log.trace(id);
    const ajv = new Ajv2020();
    addFormats(ajv);
    ajv.addSchema(buttonIDs);
    const validEvent = ajv.compile(eventSchema);
    for (const event of traced.events) expect(validEvent(event)).toBe(true);
    expect(traced.run).toMatchObject({operation:"settings.models.test",status:"failed"});
    expect(traced.incomplete).toBe(false);
    expect(traced.root_causes).toHaveLength(1);
    expect(traced.root_causes[0]).toMatchObject({operation:"model.call",parent_span_id:traced.run!.span_id,attrs:{error_code:"quota:402"}});
    expect(traced.links[0]?.entity_type).toBe("runtime_call");
    const snapshot = new RuntimeLog(ctx.db).detail(traced.links[0]!.entity_id)!;
    expect(snapshot.trace_id).toBe(id);
    expect(JSON.stringify(snapshot)).toContain(secret);
    const created = await request("/v1/diagnostic-cases","POST",{category:"model",trace_ids:[id]});
    expect(created.status).toBe(201);
    const ticket = await created.json() as {id:string};
    const download = await request("/v1/diagnostic-cases/"+ticket.id);
    expect(download.headers.get("cache-control")).toBe("no-store");
    const report = await download.text();
    expect(JSON.parse(report)).toMatchObject({schema:"tacit.diagnostic.v1",summary:{trace_count:1,incomplete:false,failures:[{step:"model.call",error_code:"quota:402"}]}});
    expect(report).not.toContain(secret);
    expect(report).not.toContain("fictional-api-key");
    expect(report).not.toContain(model.url.origin);
    const record = fixture(); ctx.db.ingest([record]); ctx.db.delete(record.id);
    expect(new RuntimeLog(ctx.db).detail(traced.links[0]!.entity_id)?.request).toBeNull();
    expect(await (await request("/v1/diagnostic-cases/"+ticket.id)).text()).toBe(report);
    for (const path of ["/v1/operations", "/v1/operations/"+id, "/v1/diagnostic-cases/"+ticket.id]) {
      expect((await request(path,"GET",undefined,"synthetic-agent")).status).toBe(403);
      expect((await request(path,"GET",undefined,"wrong-token")).status).toBe(401);
    }
    expect((await request("/v1/diagnostic-cases","POST",{},"synthetic-agent")).status).toBe(403);
  } finally { await model.stop(true); }
});

test("a queued request survives closing the accepting connection and resumes the same trace on its worker", async () => {
  const response = await api()("/v1/distill/requests","POST",{kind:"round"});
  const traceId = response.headers.get("x-tacit-trace-id")!;
  const job = await response.json() as {id:string};
  expect(new OperationLog(ctx.db).trace(traceId).run?.status).toBe("running");
  ctx.db.close();
  ctx.db = new HubDB(ctx.file,ctx.config.dbKey);
  const queue = new DistillRequests(ctx.db);
  expect(queue.claim()?.id).toBe(job.id);
  const parent = queue.operation(job.id)!;
  const runtime = new RuntimeLog(ctx.db);
  const llm = createLLM({dataDir:ctx.dir, journal:runtime, recordUsage:()=>{},readKey:()=>"",
    configs:async()=>{ const model = {provider:"anthropic" as const,model:"synthetic"}; return {minute:model,hour:model,day:model}; }});
  await llm.complete({tier:"hour",task:"day",system:"synthetic",prompt:"fictional private text",schema:{type:"object"},operation:parent});
  queue.finish(job.id,"auth");
  queue.finish(job.id);
  expect(queue.get(job.id)?.status).toBe("failed");
  const trace = new OperationLog(ctx.db).trace(traceId);
  expect(trace.run?.status).toBe("failed");
  expect(trace.events.some(e=>e.phase==="state" && e.attrs.status==="queued")).toBe(true);
  expect(trace.events.some(e=>e.phase==="attempt" && e.attrs.status==="claimed")).toBe(true);
  expect(trace.root_causes.map(e=>e.operation)).toEqual(["model.call"]);
  expect(trace.links.map(l=>l.entity_type)).toEqual(["distill_request","runtime_call"]);
});

test("a compensated retry and a parallel operation cannot become another request's root cause", async () => {
  const log = new OperationLog(ctx.db);
  const roots = [log.start("sync"),log.start("audio.sync")];
  await Promise.all(roots.map((root,i) => inOperation(root, async () => {
    await Bun.sleep(i ? 1 : 3);
    const child = log.start("sync.ack");
    child.event("error","failed",{error_code:"network"});
    child.event("attempt","running",{attempt:2});
    child.finish(i ? "failed" : "succeeded",i ? {error_code:"timeout"} : {});
    root.finish(i ? "failed" : "succeeded");
  })));
  expect(log.trace(roots[0]!.span.trace_id).root_causes).toEqual([]);
  expect(log.trace(roots[1]!.span.trace_id).root_causes.map(e=>e.attrs.error_code)).toEqual(["timeout"]);
  const first = log.list(new URLSearchParams({limit:"1"}));
  const second = log.list(new URLSearchParams({limit:"1",cursor:first.next_cursor!}));
  expect(new Set([...first.runs,...second.runs].map(r=>r.trace_id)).size).toBe(2);
  const hostile = log.start("agent.read",{kind:"/private/example",tool:"private-name",project:"private-name",error_code:"private-name",role:{token:"private-name"}});
  hostile.finish("succeeded");
  expect(JSON.stringify(log.trace(hostile.span.trace_id))).not.toContain("private-name");
  expect(log.trace(hostile.span.trace_id).run?.attrs).toEqual({tool:"other",error_code:"unknown"});
});

test("a case freezes its evidence, explicitly reports unfinished work and expires with its oldest trace", () => {
  const log = new OperationLog(ctx.db), cases = new DiagnosticCases(ctx.db);
  const operation = log.start("ingest");
  const ticket = cases.create({trace_ids:[operation.span.trace_id]});
  const pending = cases.get(ticket.id);
  expect(pending).toMatchObject({summary:{incomplete:true},traces:[{incomplete:true,root_causes:[]}]});
  operation.finish("succeeded");
  expect(cases.get(ticket.id)).toEqual(pending);
  expect(cases.create({category:"model"}).summary).toMatchObject({trace_count:0,incomplete:true,failures:[]});
  expect(()=>cases.create({category:"__proto__"})).toThrow();
  expect(()=>cases.create({trace_ids:[operation.span.trace_id],category:"model"})).toThrow();
  expect(()=>cases.create({minutes:60,from:new Date().toISOString()})).toThrow();
  expect(()=>cases.create({trace_ids:[["a".repeat(32)]]})).toThrow();
  pruneOperationLog(ctx.db.db,Date.now()+retentionMs+1);
  expect(cases.get(ticket.id)).toBeNull();
  expect(log.trace(operation.span.trace_id).run).toBeNull();
  expect(ctx.db.db.prepare("SELECT COUNT(*) n FROM operation_events").get()).toEqual({n:0});
});

test("a busy database queues encrypted events; restarting after a committed replay does not duplicate them", () => {
  const blocker = new HubDB(ctx.file,ctx.config.dbKey);
  const spool = ctx.file+".operations-pending", replay = join(ctx.dir,"outbox-copy");
  try {
    blocker.db.exec("BEGIN IMMEDIATE");
    const began = performance.now();
    const operation = new OperationLog(ctx.db).start("agent.read",{tool:"codex"});
    operation.finish("succeeded");
    expect(performance.now()-began).toBeLessThan(1000);
    expect(ctx.db.db.pragma("busy_timeout",{simple:true})).toBe(5000);
    ctx.db.close();
    expect(readFileSync(spool).includes(Buffer.from("agent.read"))).toBe(false);
    copyFileSync(spool,replay);
    blocker.db.exec("ROLLBACK");
    ctx.db = new HubDB(ctx.file,ctx.config.dbKey);
    expect(new OperationLog(ctx.db).trace(operation.span.trace_id).events).toHaveLength(3);
    ctx.db.close();
    copyFileSync(replay,spool);
    ctx.db = new HubDB(ctx.file,ctx.config.dbKey);
    const trace = new OperationLog(ctx.db).trace(operation.span.trace_id);
    expect(trace.run?.status).toBe("succeeded");
    expect(trace.events).toHaveLength(3);
  } finally { if (blocker.db.inTransaction) blocker.db.exec("ROLLBACK"); blocker.close(); }
});

test("restart marks only interrupted operations whose original process really exited", () => {
  const child = Bun.spawnSync([process.execPath,"-e",`
    const {HubDB}=await import("./hub/src/db.ts");
    const {OperationLog}=await import("./hub/src/operation-log.ts");
    const hub=new HubDB(process.env.TEST_OPERATION_DB,"synthetic-db-key-0123456789");
    process.stdout.write(new OperationLog(hub).start("audio.sync").span.trace_id);
  `],{cwd:join(import.meta.dir,"../.."),env:{...process.env,TEST_OPERATION_DB:ctx.file}});
  expect(child.exitCode).toBe(0);
  const id = child.stdout.toString();
  const log = new OperationLog(ctx.db), live = log.start("sync");
  log.recoverInterrupted();
  expect(log.trace(id)).toMatchObject({run:{status:"abandoned"},incomplete:true,root_causes:[]});
  expect(log.trace(live.span.trace_id).run?.status).toBe("running");
});

test("the report restores producer order after late delivery and a backwards clock jump", () => {
  const blocker = new HubDB(ctx.file, ctx.config.dbKey);
  try {
    blocker.db.exec("BEGIN IMMEDIATE");
    const action = new OperationLog(ctx.db).start("ingest");
    action.event("attempt", "running");
    blocker.db.exec("ROLLBACK");
    action.finish("failed", {error_code:"invalid_input"});
    new OperationContext(ctx.db, action.span).finish("succeeded");
    ctx.db.close();
    ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
    ctx.db.db.prepare("UPDATE operation_events SET event_ms=event_ms-60000 WHERE trace_id=? AND phase='attempt'").run(action.span.trace_id);
    const trace = new OperationLog(ctx.db).trace(action.span.trace_id);
    expect(trace.events.map(e => e.phase)).toEqual(["intent","accepted","attempt","result"]);
    expect(trace.events[2]!.event_ms).toBeLessThan(trace.events[0]!.event_ms);
    expect(trace.events.at(-1)!.sequence).toBeLessThan(trace.events[0]!.sequence);
    expect(trace).toMatchObject({run:{status:"failed"},incomplete:false,root_causes:[{attrs:{error_code:"invalid_input"}}]});
  } finally {
    if (blocker.db.inTransaction) blocker.db.exec("ROLLBACK");
    blocker.close();
  }
});

test("an overflowing durable queue reports the lost result without inventing a failure cause", () => {
  const blocker = new HubDB(ctx.file, ctx.config.dbKey);
  try {
    blocker.db.exec("BEGIN IMMEDIATE");
    const action = new OperationLog(ctx.db).start("ingest");
    for (let attempt = 1; attempt < 1024; attempt++) action.event("attempt","running",{attempt});
    action.finish("failed",{error_code:"network"});
    blocker.db.exec("ROLLBACK");
    ctx.db.close();
    ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
    const cases = new DiagnosticCases(ctx.db);
    const ticket = cases.create({trace_ids:[action.span.trace_id]});
    expect(ticket.summary.event_count).toBeGreaterThan(0);
    expect(ticket.summary).toMatchObject({dropped_events:1,incomplete:true,failures:[]});
    expect(cases.get(ticket.id)).toMatchObject({traces:[{incomplete:true,root_causes:[]}]});
  } finally {
    if (blocker.db.inTransaction) blocker.db.exec("ROLLBACK");
    blocker.close();
  }
// 1,024 spooled writes each end in F_FULLFSYNC, so the disk sets the pace; other suites running in parallel slow it further.
}, 60_000);

test("loopback receipt survives reopening the encrypted file and leaves a failed earlier attempt out of a new failure", async () => {
  const trace_key = "cd".repeat(16), device = "mac", operation = "audio.transcribe", at = Date.now()-1000;
  const request = api();
  const context = (seq: number) => ({operation,trace_key,seq});
  const publish = (events: object[]) => request("/v1/operations/publish","POST",{device,events});
  const event = (seq: number,phase: string,outcome = "running",attrs = {}) => ({...context(seq),at_ms:at+seq,phase,outcome,attrs});
  const reply = await request("/v1/ingest","POST",{device,records:[{}],operation_context:context(3)});
  const id = reply.headers.get("x-tacit-trace-id")!;
  expect(reply.status).toBe(200);
  const events = [event(1,"intent"),event(2,"accepted"),event(3,"attempt"),event(4,"error","failed",{error_code:"invalid_input"}),
    event(5,"attempt","running",{status:"processing"}),event(6,"error","failed",{error_code:"storage"}),event(7,"result","failed")];
  expect(await (await publish(events)).json()).toEqual({accepted:7,gaps:0});
  ctx.db.close();
  ctx.db = new HubDB(ctx.file,ctx.config.dbKey);
  const again = await api()("/v1/operations/publish","POST",{device,events:[...events].reverse()});
  expect(again.headers.get("cache-control")).toBe("no-store");
  expect(await again.json()).toEqual({accepted:7,gaps:0});
  const trace = new OperationLog(ctx.db).trace(id);
  expect(trace).toMatchObject({incomplete:false,run:{operation,device,status:"failed"},root_causes:[{operation,attrs:{error_code:"storage"}}]});
  expect(trace.events).toHaveLength(9);
});

test("invalid or untrusted publications cannot store content, replace receipts or block a legacy ingest", async () => {
  const request = api(), device = "windows", operation = "plugin.run", now = Date.now();
  const e = {operation,trace_key:"d".repeat(32),seq:1,at_ms:now,phase:"intent",outcome:"running"};
  const events = [e];
  const publish = (body: object, token?: string) => request("/v1/operations/publish","POST",body,token);
  expect((await publish({device,events},"synthetic-agent")).status).toBe(403);
  expect((await publish({device,events},"bad-token")).status).toBe(401);
  for (const data of [{device:"android-aaaaaaaa",events}, {device,events,owner_host:"arbitrary"},
    {device,events:[e,{...e,trace_key:"e".repeat(32),attrs:{error_code:"private error message"}}]},
    {device,events:[{...e,attrs:{status:"private source path"}}]}, {device,events:[{...e,trace_id:"f".repeat(32)}]},
    {device,events:[{...e,attrs:{origin_seq:4}}]}, {device,events:Array(65).fill(e)}]) {
    expect((await publish(data)).status).toBe(400);
  }
  const log = new OperationLog(ctx.db), list = () => log.list(new URLSearchParams({operation})).runs;
  expect(list()).toEqual([]);
  expect((await publish({device,events:[{...e,at_ms:now-retentionMs-1}]})).status).toBe(200);
  expect(list()).toEqual([]);
  expect(await (await publish({device,events})).json()).toEqual({accepted:1,gaps:0});
  const duplicateConflict = {device,events:[{...e,seq:2,phase:"accepted"},{...e,at_ms:now-1}]};
  expect((await publish(duplicateConflict)).status).toBe(400);
  expect(log.trace(list()[0]!.trace_id).events).toHaveLength(1);
  const legacy = await request("/v1/ingest","POST",{device,records:[fixture()],operation_context:{trace_key:"wrong",operation,seq:3}});
  expect(await legacy.json()).toMatchObject({accepted:1});
  expect(log.trace(legacy.headers.get("x-tacit-trace-id")!).run?.operation).toBe("ingest");
  expect(log.list(new URLSearchParams({operation:"operations.publish"})).runs).toEqual([]);
});

function reading(id: number, at_ms: number, control: string, target: string, value: string, extra = {}) {
  return {operation:"capture.state", trace_key:id.toString(16).padStart(32,"0"), seq:1, at_ms,
    phase:"result", outcome:"succeeded", attrs:{control,target,value,...extra}};
}

test("a historical capture case keeps the last observation for each control and device, then late changes in device time", async () => {
  const request = api(), start = Date.now()-3_600_000, end = start+900_000;
  const range = {category:"capture", from:new Date(start).toISOString(), to:new Date(end).toISOString()};
  const publish = async (device: string, events: object[], gaps: object[] = []) => {
    expect(await (await request("/v1/operations/publish","POST",{device,events,gaps})).json()).toEqual({accepted:events.length,gaps:gaps.length});
  };
  const pause = reading(1,start-120_000,"pause","collector","paused");
  await publish("mac",[reading(2,end+1,"pause","collector","resumed"),pause,reading(3,start-180_000,"pause","collector","resumed")]);
  await publish("windows",[reading(1,start-30_000,"pause","collector","resumed")]);
  const cases = new DiagnosticCases(ctx.db);
  const first = cases.create(range);
  const initial = cases.get(first.id);
  expect(initial).toMatchObject({summary:{capture_count:2,incomplete:false,failures:[]},capture_history:{before:[
    {device:"windows",value:"resumed",uncertain:false}, {device:"mac",value:"paused",at_ms:pause.at_ms,uncertain:false},
  ],during:[]}});
  expect(Date.parse(first.expires_at)).toBe(pause.at_ms+retentionMs);
  const disabled = reading(4,start,"source","audio","disabled");
  const restored = reading(5,end,"source","audio","enabled");
  await publish("mac",[restored,disabled,disabled],[{id:"2".repeat(32),from_ms:start-90_000,to_ms:start-60_000,dropped:1}]);
  expect(cases.get(first.id)).toEqual(initial);
  const report = cases.get(cases.create(range).id);
  expect(report).toMatchObject({summary:{capture_count:4,incomplete:true,failures:[]},capture_history:{before:[
    {device:"windows",uncertain:false},{device:"mac",value:"paused",uncertain:true},
  ],during:[{value:"disabled",at_ms:start},{value:"enabled",at_ms:end}]}});
  expect(cases.create({...range,category:"model"}).summary).not.toHaveProperty("capture_count");
  const log = new OperationLog(ctx.db);
  const id = log.list(new URLSearchParams({operation:"capture.state"})).runs.find(run => run.started_ms === end)!.trace_id;
  const detail = log.trace(id);
  expect(detail).toMatchObject({incomplete:false,root_causes:[],run:{attrs:{control:"source",value:"enabled"}}});
  expect(cases.get(cases.create({...range,trace_ids:[id]}).id)).not.toHaveProperty("capture_history");
  expect(cases.create({category:"capture",from:new Date(start-300_000).toISOString(),to:new Date(start-200_000).toISOString()}).summary)
    .toMatchObject({capture_count:0,incomplete:true});
  pruneOperationLog(ctx.db.db,pause.at_ms+retentionMs);
  expect(cases.get(first.id)).toBeNull();
});

test("capture reports keep extension identity scoped, reject invalid readings atomically and mark contradictory observations unknown", async () => {
  const request = api(), now = Date.now()-500, ref = "fe".repeat(16);
  const publish = (device: string, events: object[]) => request("/v1/operations/publish","POST",{device,events});
  const ext = reading(50,now,"source","extension","enabled",{source_ref:ref});
  for (const invalid of [
    reading(1,now,"source","extension","enabled"),reading(2,now,"source","/private/example","disabled"),
    reading(3,now,"source","screen","paused"),reading(4,now,"permission","collector","granted"),
    reading(5,now,"pause","collector","paused",{note:"fictional private content"}),{...ext,seq:3},
    {...ext,phase:"intent",outcome:"running"},{...ext,operation:"sync.upload"},
  ]) expect((await publish("mac",[ext,invalid])).status).toBe(400);
  const log = new OperationLog(ctx.db);
  expect(log.list(new URLSearchParams({operation:"capture.state"})).runs).toEqual([]);
  expect((await publish("mac",[ext,reading(51,now,"source","extension","disabled",{source_ref:ref})])).status).toBe(200);
  expect((await publish("windows",[ext])).status).toBe(200);
  expect((await publish("mac",[ext])).status).toBe(200);
  const cases = new DiagnosticCases(ctx.db);
  const report = cases.get(cases.create({category:"capture"}).id) as {capture_history:{during:{device:string;source_ref:string;value:string;uncertain:boolean}[]}};
  const [mac,win] = report.capture_history.during;
  expect(mac).toMatchObject({device:"mac",value:"unknown",uncertain:true});
  expect(win).toMatchObject({device:"windows",value:"enabled",uncertain:false});
  expect(mac!.source_ref).not.toBe(win!.source_ref);
  expect(JSON.stringify(report)).not.toContain(ref);
});

test("a busy capture period preserves its opening observation within the report's event budget", async () => {
  const request = api(), start = Date.now()-90_000;
  const events = Array.from({length:245}, (_,i) => reading(i+1,start+i-1,"pause","collector",i%2 ? "paused" : "resumed"));
  for (let i=0; i<events.length; i+=64) {
    expect((await request("/v1/operations/publish","POST",{device:"mac",events:events.slice(i,i+64)})).status).toBe(200);
  }
  const cases = new DiagnosticCases(ctx.db);
  const report = cases.get(cases.create({category:"capture",from:new Date(start).toISOString(),to:new Date().toISOString()}).id);
  expect(report).toMatchObject({summary:{capture_count:240,incomplete:true,truncated:true},capture_history:{before:[{at_ms:start-1}]}});
  expect((report as {capture_history:{during:unknown[]}}).capture_history.during).toHaveLength(239);
});
