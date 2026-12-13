import { changedBatch } from "../history-durability.ts";
import { createHash } from "node:crypto";
import eventSchema from "../../../packages/diagnostics/operation-event.schema.json";
import type { HubDB } from "../db.ts";
import { OperationLog } from "../operation-log.ts";
import { InputError } from "../input-error.ts";
import { insertEvents, outcomes, retentionMs, safeOperationAttrs, tracePattern,
  type CollectorOrigin, type JournalEvent, type Outcome, type Phase } from "../operation-events.ts";
import { isRecentOperation, readRecentAttributes, recentRetentionMs } from "../recent-operation-events.ts";
import { deviceID, object } from "./envelope.ts";

const businessTraces = new Set(["sync.upload", "audio.transcribe", "plugin.run"]);
const captureTargets = new Set(eventSchema.properties.attrs.properties.target.enum);
const captureValues: Record<string, readonly string[]> = {
  pause: ["paused", "resumed"],
  source: ["enabled", "disabled"],
  permission: ["granted", "denied", "undetermined", "not_required", "unknown"],
};
const businessWrites = new Set(["ingest", "audio.sync.ack", "audio.embeddings", "audio.skipped", "audio.samples", "audio.lines"]);
const fields = new Set(["status", "attempt", "record_count", "duration_ms", "accepted", "duplicates", "rejected", "dropped", "status_code", "retryable", "error_code"]);
const phaseNames = new Set<Phase>(["intent", "accepted", "attempt", "state", "error", "result"]);
const clockTolerance = 10 * 60_000;
const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const invalid = () => new InputError("设备操作日志格式无效");
const integer = (v: unknown, min: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;
const key = (v: unknown): v is string => typeof v === "string" && v.length === 32 && tracePattern.test(v);
const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every(k => keys.includes(k));

export type Publisher = { device: string; owner: string };
function digest(...parts: (string | number)[]) {
  return createHash("sha256").update(["tacit.operation.v1", ...parts].join("\0")).digest("hex");
}

// The sealed endpoint supplies its verified identity. The loopback admin endpoint owns a separate namespace.
export function journalPublisher(device: unknown, local: boolean): Publisher | null {
  if (typeof device !== "string") return null;
  if (local ? !(device === "mac" || device === "windows" || /^(mac|win)-[a-z2-7]{8}$/.test(device))
            : !(deviceID.test(device) && !device.startsWith("agent-"))) return null;
  return {device, owner:digest("publisher", local ? "local" : "paired", device)};
}

function origin(p: Publisher, operation: string, traceKey: string, at: number): CollectorOrigin {
  const trace = digest("trace", p.owner, operation, traceKey).slice(0,32);
  return { span:{trace_id:trace, span_id:digest("span",trace).slice(0,16), parent_span_id:null, operation,
      component:"collector", device:p.device, started_ms:at},
    process_instance:digest("stream",trace).slice(0,32), owner_host:p.owner };
}

// Replayed batches get the same 128-bit ID, in the same alphabet as existing journal event IDs.
function eventID(trace: string, seq: number) {
  let n = BigInt("0x" + digest("event",trace,seq).slice(0,32));
  let id = "";
  for (let i = 0; i < 26; i++) { id = alphabet[Number(n & 31n)]! + id; n >>= 5n; }
  return id;
}

export function acceptsOperationContext(name: string) { return businessWrites.has(name); }

export function takeOperationContext(name: string, body: Record<string, unknown>, publisher: Publisher | null) {
  if (!businessWrites.has(name) || !Object.hasOwn(body,"operation_context")) return undefined;
  const context = object(body.operation_context);
  delete body.operation_context;
  if (!publisher || !context || !only(context,["operation","trace_key","seq"]) ||
      typeof context.operation !== "string" || !businessTraces.has(context.operation) || !key(context.trace_key) || !integer(context.seq,3)) return undefined;
  return {...origin(publisher,context.operation,context.trace_key,Date.now()), seq:context.seq};
}

// Phone records queue and retry independently. Positions refer only to this authenticated batch.
export function startUploadBatch(hub: HubDB, device: string, body: Record<string,unknown>, transport: string) {
  const contexts = body.operation_contexts;
  if (!Array.isArray(body.records) || !Array.isArray(contexts) || contexts.length !== body.records.length || contexts.length > 200) return;
  const publisher = journalPublisher(device,false);
  const origins = contexts.map(value => takeOperationContext("ingest",{operation_context:value},publisher));
  const keys = origins.flatMap(o => o ? [o.span.trace_id] : []);
  if (!keys.length || new Set(keys).size !== keys.length) return;
  const log = new OperationLog(hub);
  const steps = origins.map(origin => origin && log.start("ingest",{transport,record_count:1},{origin,device,component:"device"}));
  const unlinked = origins.length - keys.length;
  const rest = unlinked ? log.start("ingest",{transport,record_count:unlinked},{root:true,device,component:"device"}) : undefined;
  return {
    finishResponse(status: number, body: object) {
      const receipt = body as {accepted?:number; duplicates?:number; rejected?:{index:number}[]};
      if (status >= 400 || !Array.isArray(receipt.rejected)) {
        for (const step of [...steps,rest]) step?.finishResponse(status,receipt);
        return;
      }
      const rejected = new Set(receipt.rejected.map(r => r.index));
      let unlinkedRejected = 0;
      steps.forEach((step,index) => {
        const failed = rejected.has(index);
        if (!step) { if (failed) unlinkedRejected++; return; }
        // Mixed success receipts identify rejected positions but give only aggregate duplicate counts.
        step.finish(failed ? "failed" : "succeeded",{
          status_code:status, rejected:Number(failed), error_code:failed ? "invalid_input" : undefined,
          accepted:failed ? 0 : receipt.duplicates === 0 ? 1 : receipt.accepted === 0 ? 0 : undefined,
          duplicates:failed ? 0 : receipt.accepted === 0 ? 1 : receipt.duplicates === 0 ? 0 : undefined,
        });
      });
      rest?.finish(unlinkedRejected ? "failed" : "succeeded",{status_code:status,rejected:unlinkedRejected,
        error_code:unlinkedRejected ? "invalid_input" : undefined});
    },
    fail(error: unknown) { for (const step of [...steps,rest]) step?.fail(error); },
  };
}

function captureAttributes(p: Publisher, raw: Record<string, unknown>): JournalEvent["attrs"] {
  const {control, target, value, source_ref} = raw;
  if (!only(raw, ["control", "target", "value", "source_ref"]) ||
      typeof control !== "string" || !Object.hasOwn(captureValues, control) ||
      typeof value !== "string" || !captureValues[control]!.includes(value) ||
      typeof target !== "string" || !captureTargets.has(target) ||
      (target === "collector") !== (control === "pause")) throw invalid();
  if (target === "extension") {
    if (!key(source_ref)) throw invalid();
    return {control, target, value, source_ref: digest("source", p.owner, source_ref).slice(0,32)};
  }
  if (Object.hasOwn(raw, "source_ref")) throw invalid();
  return {control, target, value};
}

function readEvent(p: Publisher, raw: unknown, now: number): JournalEvent {
  const e = object(raw);
  if (!e || !only(e,["operation","trace_key","seq","at_ms","phase","outcome","attrs"]) ||
      typeof e.operation !== "string" || !key(e.trace_key) ||
      !integer(e.seq,1) || !integer(e.at_ms,0) || e.at_ms > now + clockTolerance ||
      !phaseNames.has(e.phase as Phase) || !outcomes.includes(e.outcome as Outcome)) throw invalid();
  const rawAttrs = e.attrs === undefined ? {} : object(e.attrs);
  if (!rawAttrs) throw invalid();
  let attrs: JournalEvent["attrs"];
  if (e.operation === "capture.state") {
    if (e.seq !== 1 || e.phase !== "result" || e.outcome !== "succeeded") throw invalid();
    attrs = captureAttributes(p, rawAttrs);
  } else if (isRecentOperation(e.operation)) {
    const recent = readRecentAttributes(e.operation,e.outcome,rawAttrs);
    if (e.seq !== 1 || e.phase !== "result" || !recent) throw invalid();
    attrs = recent;
  } else {
    if (!businessTraces.has(e.operation) || (e.seq === 1) !== (e.phase === "intent") || (e.seq === 2) !== (e.phase === "accepted") ||
        (e.phase === "result" ? e.outcome === "running" :
          e.phase === "error" ? e.outcome !== "running" && e.outcome !== "failed" : e.outcome !== "running")) throw invalid();
    attrs = safeOperationAttrs(rawAttrs);
    if (Object.keys(rawAttrs).some(k => !fields.has(k) || !Object.hasOwn(attrs,k) || attrs[k] !== rawAttrs[k])) throw invalid();
  }
  const {span,process_instance,owner_host} = origin(p,e.operation,e.trace_key,isRecentOperation(e.operation) ? e.at_ms : Math.min(e.at_ms,now));
  return {...span, event_id:eventID(span.trace_id,e.seq), event_ms:e.at_ms, process_instance, producer_seq:e.seq,
    owner_host, owner_pid:0, build:"unreported", phase:e.phase as Phase, outcome:e.outcome as Outcome, attrs};
}

export function publishOperations(hub: HubDB, publisher: Publisher, input: unknown, now = Date.now()) {
  const batch = object(input);
  if (!batch || !only(batch,["events","gaps"]) || !Array.isArray(batch.events) || batch.events.length > 64) throw invalid();
  const rawGaps = batch.gaps === undefined ? [] : batch.gaps;
  if (!Array.isArray(rawGaps) || rawGaps.length > 16) throw invalid();
  const cutoff = now - retentionMs;
  const events = batch.events.map(e => readEvent(publisher,e,now));
  const gaps = rawGaps.map(raw => {
    const g = object(raw);
    if (!g || !only(g,["id","from_ms","to_ms","dropped"]) || !key(g.id) || !integer(g.from_ms,0) ||
        !integer(g.to_ms,g.from_ms) || g.to_ms > now + clockTolerance || !integer(g.dropped,1) || g.dropped > 2**31-1) throw invalid();
    return {id:digest("gap",publisher.owner,g.id), from:Math.min(g.from_ms,now), to:g.to_ms, dropped:g.dropped};
  });
  // The receipt and a paired request's nonce commit together. A busy database cannot acknowledge a lost batch.
  return changedBatch(hub.db, () => {
    const lookup = hub.db.prepare("SELECT phase,outcome,event_ms,attrs_json FROM operation_events WHERE event_id=?");
    const conflicts = hub.db.prepare(`SELECT 1 FROM operation_events WHERE trace_id=? AND span_id=? AND
      ((phase='result' AND producer_seq<=?) OR (?='result' AND producer_seq>=?)) LIMIT 1`);
    for (const event of events) {
      if (event.event_ms <= (isRecentOperation(event.operation) ? now - recentRetentionMs : cutoff)) continue;
      const old = lookup.get(event.event_id) as {phase:Phase; outcome:Outcome; event_ms:number; attrs_json:string} | undefined;
      if (old) {
        const before = JSON.parse(old.attrs_json) as JournalEvent["attrs"];
        if (old.phase !== event.phase || old.outcome !== event.outcome || old.event_ms !== event.event_ms ||
            Object.keys(before).length !== Object.keys(event.attrs).length ||
            Object.entries(event.attrs).some(([k,v]) => before[k] !== v)) throw invalid();
        continue;
      }
      if (conflicts.get(event.trace_id,event.span_id,event.producer_seq,event.phase,event.producer_seq)) throw invalid();
      insertEvents(hub.db,[event],now);
    }
    const saveGap = hub.db.prepare(`INSERT INTO operation_device_gaps(owner_host,id,from_ms,to_ms,dropped) VALUES(?,?,?,?,?)
      ON CONFLICT(owner_host,id) DO UPDATE SET from_ms=MIN(from_ms,excluded.from_ms),to_ms=MAX(to_ms,excluded.to_ms),dropped=MAX(dropped,excluded.dropped)`);
    for (const gap of gaps) if (gap.to > cutoff) saveGap.run(publisher.owner,gap.id,Math.max(cutoff+1,gap.from),gap.to,gap.dropped);
    return {accepted:events.length, gaps:gaps.length};
  });
}
