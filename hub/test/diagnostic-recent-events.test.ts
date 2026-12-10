import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import buttons from "../../packages/diagnostics/button-ids.json";
import schema from "../../packages/diagnostics/operation-event.schema.json";
import fixture from "../../schema/fixtures/diagnostic-recent-events.json";
import share from "../../schema/fixtures/diagnostic-share.json";
import { DiagnosticCases } from "../src/diagnostic-cases.ts";
import { journalPublisher, publishOperations } from "../src/devices/operation-publisher.ts";
import { operationAccess } from "../src/devices/permissions.ts";
import { pruneOperationLog } from "../src/operation-events.ts";
import { OperationLog } from "../src/operation-log.ts";
import { isRecentOperation, recentOperationCapabilities, recentRetentionMs } from "../src/recent-operation-events.ts";
import { createHandler } from "../src/server.ts";
import { setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());

const owner = journalPublisher("android-aaaaaaaa",false)!;
const other = journalPublisher("android-bbbbbbbb",false)!;
const legacy = {operation:"capture.state",trace_key:"112233445566778899aabbccddeeff00",
  seq:1, phase:"result", outcome:"succeeded", attrs:{control:"pause",target:"collector",value:"paused"}};
const button = fixture.valid.find(event => event.operation === "ui.button")!;

test("accepts only listed diagnostic observations and stores them without tying them to unrelated failures", () => {
  const now = Date.now();
  const ajv = new Ajv2020();
  addFormats(ajv);
  ajv.addSchema(buttons);
  const validSchema = ajv.compile(schema);
  const valid = fixture.valid.map((event,index) => ({...event, at_ms:now - fixture.valid.length + index}));
  expect(publishOperations(ctx.db,owner,{events:valid})).toEqual({accepted:valid.length,gaps:0});
  const log = new OperationLog(ctx.db);
  const all = log.list(new URLSearchParams()).runs;
  expect(all).toHaveLength(valid.length);
  for (const run of all) {
    const trace = log.trace(run.trace_id);
    expect(trace.incomplete).toBe(false);
    expect(trace.root_causes).toEqual([]);
    expect(trace.events).toHaveLength(1);
    expect(validSchema(trace.events[0])).toBe(true);
    expect(trace.events[0]?.attrs as object).toEqual(valid.find(event => event.at_ms === run.started_ms)!.attrs);
  }
  for (const event of fixture.invalid) {
    expect(() => publishOperations(ctx.db,owner,{events:[{...legacy,at_ms:now},{...event,at_ms:now}]})).toThrow();
    expect(log.list(new URLSearchParams()).runs).toHaveLength(valid.length);
  }
  for (const row of buttons.oneOf) {
    expect(row.description.length).toBeGreaterThan(0);
    expect(() => publishOperations(ctx.db,other,{events:[{
      ...button, trace_key:buttons.oneOf.indexOf(row).toString(16).padStart(32,"0"), at_ms:now,attrs:{button_id:row.const},
    }]})).not.toThrow();
  }
  expect(buttons.oneOf.length).toBeLessThanOrEqual(20);
  expect(log.list(new URLSearchParams({ operation:"sync.result" })).runs).toHaveLength(5);
  expect(log.list(new URLSearchParams({ operation:"sync.result", status:"unknown" })).runs[0]?.attrs).toEqual({sync_result:"waiting"});
  const report = new DiagnosticCases(ctx.db).create({category:"interaction"});
  expect(report.summary.trace_count).toBe(1 + buttons.oneOf.length);
  expect(report.summary.failures).toEqual([]);
});

test("preserves event time for early arrivals, ages out late ones, and expires the report at its first observation", () => {
  const now = Date.now();
  const clock = spyOn(Date,"now").mockReturnValue(now);
  try {
    const log = new OperationLog(ctx.db);
    const cases = new DiagnosticCases(ctx.db);
    const range = { from:new Date(now-recentRetentionMs).toISOString(), to:new Date(now).toISOString() };
    const rows = fixture.time_cases.map((sample,i) => ({...button,trace_key:i.toString(16).padStart(32,"0"),at_ms:now+sample.offset_ms}));
    for (const [i,row] of rows.entries()) {
      expect(publishOperations(ctx.db,owner,{events:[row]}).accepted).toBe(1);
      expect(log.list(new URLSearchParams({ operation:row.operation })).runs.some(r => r.started_ms === row.at_ms)).toBe(fixture.time_cases[i]!.stored);
    }
    const inside = rows[0]!;
    const original = log.list(new URLSearchParams()).runs.find(run => run.started_ms === inside.at_ms)!;
    for (let i=0;i<fixture.replay.retries;i++) publishOperations(ctx.db,owner,{events:[inside]});
    expect(log.list(new URLSearchParams()).runs.filter(r => r.started_ms === original.started_ms)).toHaveLength(fixture.replay.stored);
    const report = cases.create({category:"interaction",...range});
    expect(report.trace_ids).toEqual([original.trace_id]); // The early observation is still in the future.
    expect(report.expires_at).toBe(new Date(inside.at_ms + recentRetentionMs).toISOString());
    expect(cases.get(report.id)).toBeTruthy();
    if (fixture.replay.new_device_keeps_original_time) {
      publishOperations(ctx.db,other,{events:[inside]});
      expect(cases.create({category:"interaction",...range}).expires_at).toBe(report.expires_at);
    }
    publishOperations(ctx.db,owner,{events:[{...legacy,at_ms:inside.at_ms}]});
    clock.mockReturnValue(now+1);
    expect(cases.get(report.id)).toBeNull();
    expect(log.trace(original.trace_id).run).toBeNull();
    expect(log.list(new URLSearchParams({operation:button.operation})).runs.map(r => r.started_ms)).toEqual([rows[3]!.at_ms]);
    expect(log.list(new URLSearchParams({operation:legacy.operation})).runs).toHaveLength(1);
    publishOperations(ctx.db,owner,{events:[inside]});
    pruneOperationLog(ctx.db.db,now+1);
    expect(ctx.db.db.prepare("SELECT 1 FROM operation_events WHERE trace_id=?").get(original.trace_id)).toBeUndefined();
    expect(ctx.db.db.prepare("SELECT 1 FROM diagnostic_cases WHERE id=?").get(report.id)).toBeUndefined();
    clock.mockReturnValue(rows[3]!.at_ms);
    expect(cases.create({category:"interaction"}).expires_at).toBe(new Date(rows[3]!.at_ms+recentRetentionMs).toISOString());
  } finally { clock.mockRestore(); }
});

test("the capability is authenticated for the same devices that can publish; old batches remain valid", async () => {
  const handler = createHandler({db:ctx.db,token:ctx.config.token,agentToken:"fixture-agent",port:48271});
  const url = "http://127.0.0.1:48271/v1/operations/capabilities";
  const get = (token: string) => handler(new Request(url,{headers:{host:"127.0.0.1:48271",Authorization:`Bearer ${token}`}}));
  expect((await get("unknown")).status).toBe(401);
  expect((await get("fixture-agent")).status).toBe(403);
  const capabilities = await get(ctx.config.token);
  expect(capabilities.status).toBe(200);
  expect(await capabilities.json()).toEqual(fixture.mixed_batches.new_capabilities);
  for (const role of ["collect","view","admin"] as const) expect(operationAccess(role,"operations.capabilities")).toBe("allow");
  expect(operationAccess("agent","operations.capabilities")).toBe("deny");
  expect(recentOperationCapabilities).toEqual(fixture.mixed_batches.new_capabilities);
  const at_ms = Date.now();
  const queued = fixture.mixed_batches.queued.map((operation,index) => ({...(operation === legacy.operation ? legacy : button),
    at_ms:at_ms-index,trace_key:(index+100).toString(16).padStart(32,"0")}));
  const old = queued.filter(e=>!isRecentOperation(e.operation));
  const next = queued.filter(e=>isRecentOperation(e.operation));
  expect(old.map(e=>e.operation)).toEqual(fixture.mixed_batches.old_hub);
  expect(next.map(e=>e.operation)).toEqual(fixture.mixed_batches.new_hub);
  expect(publishOperations(ctx.db,owner,{events:old}).accepted).toBe(old.length);
  expect(publishOperations(ctx.db,owner,{events:next}).accepted).toBe(next.length);
});

test("recording states describe genuine transitions and leave read failures independent of stopping", () => {
  // Producers deduplicate state transitions, since independent observations may reach Hub out of order.
  const transitions: Record<string,string[]> = {
    none:["started"], stopped:["started"], started:["system_muted","stopped"],
    resumed:["system_muted","stopped"], system_muted:["resumed","stopped"],
  };
  for (const sample of fixture.recording_sequence) {
    let previous = "none";
    const actual = sample.input.filter(value => {
      if (value === "read_failed") return true;
      if (!transitions[previous]!.includes(value)) return false;
      previous = value;
      return true;
    });
    expect(actual).toEqual(sample.accepted);
    const at_ms = Date.now();
    const events = actual.map((value,i) => {
      const event = fixture.valid.find(e => e.attrs.recording_state === value || e.attrs.error_code === value)!;
      return {...event,trace_key:i.toString(16).padStart(32,"0"),at_ms:at_ms-i};
    });
    expect(publishOperations(ctx.db,owner,{events:[...events].reverse()}).accepted).toBe(events.length);
    const stored = new OperationLog(ctx.db).list(new URLSearchParams()).runs;
    expect(stored.map(e => e.attrs.recording_state ?? e.attrs.error_code)).toEqual(actual);
  }
});

test("public share vectors fit the actual byte budget and their URL decodes to the visible fields only", () => {
  const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g,c=>`%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const url = (title:string,body:string) => `${share.base_url}?title=${encode(title)}&body=${encode(body)}`;
  for (const {title,body,url:expected} of [share.sample,share.encoding]) {
    expect(url(title,body)).toBe(expected);
    expect(new URL(expected).searchParams.get("title")).toBe(title);
    expect(new URL(expected).searchParams.get("body")).toBe(body);
  }
  for (const [key,value] of Object.entries(share.sample.disallowed)) {
    expect(share.sample.body).not.toContain(key);
    expect(share.sample.url).not.toContain(value);
  }
  for (const row of share.length_cases) {
    const repeat = ({text,count}:{text:string;count:number}) => text.repeat(count);
    const size = (count: number, details: boolean) => Buffer.byteLength(url(row.title,[
      repeat(row.essential), ...(details && row.detail.count ? [repeat(row.detail)] : []),
      ...(count ? ["",share.encoding.heading,...row.steps.slice(0,count).map(repeat)] : []),
    ].join("\n")));
    const visible = size(row.shown_steps,row.keeps_detail);
    if (row.url_bytes === null) expect(visible).toBeGreaterThan(share.url_limit);
    else {
      expect(visible).toBe(row.url_bytes);
      expect(visible).toBeLessThanOrEqual(share.url_limit);
    }
    if (row.shown_steps < row.steps.length) expect(size(row.shown_steps+1,true)).toBeGreaterThan(share.url_limit);
  }
});
