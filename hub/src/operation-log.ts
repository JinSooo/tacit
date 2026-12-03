import { AsyncLocalStorage } from "node:async_hooks";
import type { HubDB } from "./db.ts";
import { InputError } from "./input-error.ts";
import { isDatabaseBusy } from "./db-busy.ts";
import { hasPendingEvents, writeEvents } from "./operation-outbox.ts";
import { casePattern, localHost, makeEvent, newSpan, newTrace, outcomes, processInstance, retentionMs, safeDevice, tracePattern,
  type Attrs, type Component, type Entity, type JournalEvent, type Outcome, type Phase, type Span } from "./operation-events.ts";

const scope = new AsyncLocalStorage<OperationContext>();
type Metadata = Record<string, unknown>;
type Link = { type: Entity; id: string };
const iso = (ms: number) => new Date(ms).toISOString();
const namePattern = /^[a-z][a-z0-9_.-]{1,95}$/;

export function currentOperation(sql: HubDB["db"]) {
  const context = scope.getStore();
  return context?.hub.db === sql && context.active ? context : undefined;
}

export function inOperation<T>(context: OperationContext | null | undefined, action: () => T): T {
  return context ? scope.run(context, action) : scope.exit(action);
}

export function httpError(status: number) {
  switch (status) {
    case 400: return "invalid_input";
    case 401: case 403: return "permission";
    case 404: return "not_found";
    case 409: return "conflict";
    case 429: return "rate_limited";
    default: return status >= 500 ? "server_error" : "bad_request";
  }
}

export class OperationContext {
  private finished = false;
  /** A queued job writes the terminal result after the HTTP acknowledgement. */
  queued = false;
  get active() { return !this.finished && !this.queued; }
  constructor(readonly hub: HubDB, readonly span: Span) {}

  event(phase: Phase, outcome: Outcome = "running", attrs: Metadata = {}) {
    writeEvents(this.hub, [makeEvent(this.span, phase, outcome, attrs)]);
  }

  finish(outcome: Exclude<Outcome, "running">, attrs: Metadata = {}) {
    if (this.finished) return;
    this.finished = true;
    this.event("result", outcome, attrs);
  }

  finishResponse(status: number, body?: { ok?: unknown; error?: unknown; rejected?: unknown; accepted?: unknown; duplicates?: unknown }) {
    if (this.queued && status < 400) return;
    const rejected = Array.isArray(body?.rejected) ? body.rejected.length : undefined;
    const failed = status >= 400 || body?.ok === false || !!rejected;
    const error = status >= 400 ? httpError(status) : rejected ? "invalid_input" : body?.error;
    this.finish(failed ? "failed" : "succeeded", { status_code: status, error_code: error, rejected, accepted: body?.accepted, duplicates: body?.duplicates });
  }

  fail(error: unknown) {
    const code = isDatabaseBusy(error) ? "storage_busy" : error instanceof InputError ? "invalid_input" : "unknown";
    this.finish("failed", { error_code: code });
  }

  link(type: Entity, id: string) {
    if (!validLink({type, id})) return;
    writeEvents(this.hub, [makeEvent(this.span, "state", "running", {}, {type, id})]);
  }
}

function validLink(link: Link) {
  return link.type === "security_event" ? /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(link.id) : casePattern.test(link.id);
}

type RunRow = Omit<Span, "parent_span_id"> & { ended_ms: number | null; status: Outcome; attrs_json: string };
const runFields = "trace_id,span_id,operation,component,device,started_ms,ended_ms,status,attrs_json";
const decodeRun = ({ attrs_json, ...r }: RunRow) => ({ ...r, attrs: JSON.parse(attrs_json) as Attrs, started_at: iso(r.started_ms), ended_at: r.ended_ms === null ? null : iso(r.ended_ms) });

type EventRow = Omit<JournalEvent, "owner_host" | "owner_pid" | "started_ms" | "attrs" | "link"> & {
  sequence: number; received_ms: number; attrs_json: string;
};
const decodeEvent = ({ attrs_json, ...e }: EventRow) =>
  ({ ...e, schema: "tacit.event.v1" as const, event_at: iso(e.event_ms), received_at: iso(e.received_ms), attrs: JSON.parse(attrs_json) as Attrs });
type Event = ReturnType<typeof decodeEvent>;

// Pending writes can arrive after their result. Keep producer and parent/child order,
// and use receipt order only to break ties between otherwise independent events.
function causalOrder(received: Event[]) {
  const after = new Map<Event, Set<Event>>();
  const incoming = new Map(received.map(event => [event, 0]));
  function precedes(first: Event | undefined, second: Event) {
    if (!first || first === second) return;
    const next = after.get(first) ?? new Set<Event>();
    if (next.has(second)) return;
    next.add(second);
    after.set(first, next);
    incoming.set(second, incoming.get(second)! + 1);
  }
  const previous = new Map<string, Event>();
  const accepted = new Map(received.filter(e => e.phase === "accepted").map(e => [e.span_id, e]));
  for (const event of [...received].sort((a, b) => a.producer_seq - b.producer_seq)) {
    precedes(previous.get(event.process_instance), event);
    previous.set(event.process_instance, event);
    if (event.phase === "intent") {
      const acknowledgement = accepted.get(event.span_id);
      if (acknowledgement) precedes(event, acknowledgement);
    } else if (event.phase !== "accepted") precedes(accepted.get(event.span_id), event);
    if (event.parent_span_id) precedes(accepted.get(event.parent_span_id), event);
  }
  const events: Event[] = [];
  while (events.length < received.length) {
    const next = received.find(event => incoming.get(event) === 0);
    if (!next) return { events: received, conflict: true };
    events.push(next);
    incoming.delete(next);
    for (const successor of after.get(next) ?? []) incoming.set(successor, incoming.get(successor)! - 1);
  }
  return { events, conflict: false };
}

export function timeBound(value: unknown, key: string) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !Number.isFinite(Date.parse(value))) throw new InputError(`${key} 必须是带时区的时间`);
  return Date.parse(value);
}

// A parent often reports the same failure as a child. Keep the deepest evidenced failure on each branch.
// Successful retries in the same span and failures compensated by a successful parent are not root causes.
function failureEvidence(events: Event[], root: string) {
  const spans = new Map<string, Event[]>();
  for (const event of events) {
    const entries = spans.get(event.span_id);
    if (entries) entries.push(event);
    else spans.set(event.span_id,[event]);
  }
  const terminals = new Map<string, Event>();
  for (const [id, entries] of spans) {
    const result = entries.find(e => e.phase === "result");
    if (result) terminals.set(id, result);
  }
  const incomplete = [...spans].some(([id, entries]) => !terminals.has(id) || !entries.some(e => e.phase === "accepted") ||
    entries[0]!.parent_span_id !== null && !spans.has(entries[0]!.parent_span_id!));
  const failures = new Map<string, Event>();
  for (const [id, terminal] of terminals) {
    if (terminal.outcome !== "failed") continue;
    let ancestor = terminal.parent_span_id;
    let compensated = false;
    while (ancestor) {
      if (terminals.get(ancestor)?.outcome === "succeeded") { compensated = true; break; }
      ancestor = spans.get(ancestor)?.[0]?.parent_span_id ?? null;
    }
    if (compensated) continue;
    const entries = spans.get(id)!;
    const attempt = Math.max(0, ...entries.filter(e => e.phase === "attempt" && e.process_instance === terminal.process_instance).map(e => e.producer_seq));
    const error = entries.find(e => e.phase === "error" && e.attrs.error_code && e.process_instance === terminal.process_instance && e.producer_seq >= attempt);
    failures.set(id, error ?? terminal);
  }
  for (const { parent_span_id } of [...failures.values()]) {
    let parent = parent_span_id;
    while (parent) {
      failures.delete(parent);
      parent = spans.get(parent)?.[0]?.parent_span_id ?? null;
    }
  }
  return { failures: [...failures.values()], incomplete: incomplete || !spans.has(root) || terminals.get(root)?.outcome === "abandoned" };
}

export class OperationLog {
  constructor(readonly hub: HubDB) {}

  start(operation: string, attrs: Metadata = {}, options: { device?: string | null; component?: Component; parent?: OperationContext; link?: Link; root?: boolean } = {}) {
    if (!namePattern.test(operation)) throw new Error("Invalid internal operation name");
    const parent = options.root ? undefined : options.parent?.hub === this.hub ? options.parent : currentOperation(this.hub.db);
    const span: Span = { trace_id: parent?.span.trace_id ?? newTrace(), span_id: newSpan(), parent_span_id: parent?.span.span_id ?? null,
      operation, component: options.component ?? "hub", device: safeDevice(options.device ?? parent?.span.device), started_ms: Date.now() };
    const link = options.link && validLink(options.link) ? options.link : undefined;
    if (parent) writeEvents(this.hub, [makeEvent(span, "accepted", "running", attrs, link)]);
    else {
      const intent = makeEvent(span, "intent", "running", attrs);
      writeEvents(this.hub, [intent, makeEvent(span, "accepted", "running", attrs, link)]);
    }
    return new OperationContext(this.hub, span);
  }

  linked(type: Entity, id: string) {
    try {
      const row = this.hub.db.prepare(`SELECT e.trace_id,e.span_id,e.parent_span_id,e.operation,e.component,e.device,r.started_ms
        FROM operation_links l JOIN operation_runs r ON r.trace_id=l.trace_id
        JOIN operation_events e ON e.trace_id=l.trace_id AND e.span_id=l.span_id
        WHERE l.entity_type=? AND l.entity_id=? AND r.started_ms>? ORDER BY e.sequence LIMIT 1`).get(type,id,Date.now()-retentionMs) as Span | undefined;
      return row ? new OperationContext(this.hub, row) : null;
    } catch {
      // 诊断关联缺失时，调用方仍然可以保存和读取业务结果。
      console.error(JSON.stringify({ location: "operation.link", category: "storage" }));
      return null;
    }
  }

  list(params: URLSearchParams) {
    const limit = Number(params.get("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new InputError("limit 必须是 1–200");
    const where: string[] = ["started_ms>?"];
    const args: (number | string)[] = [Date.now()-retentionMs];
    for (const key of ["operation", "trace_id", "status"] as const) {
      const value = params.get(key);
      if (value === null) continue;
      const valid = key === "trace_id" ? tracePattern.test(value) : key === "operation" ? namePattern.test(value) : outcomes.some(o => o === value);
      if (!valid) throw new InputError(`${key} 无效`);
      where.push(key + "=?"); args.push(value);
    }
    const from = params.has("from") ? timeBound(params.get("from"), "from") : undefined;
    const to = params.has("to") ? timeBound(params.get("to"), "to") : undefined;
    if (from !== undefined && to !== undefined && from > to) throw new InputError("时间范围无效");
    if (from !== undefined) { where.push("started_ms>=?"); args.push(from); }
    if (to !== undefined) { where.push("started_ms<=?"); args.push(to); }
    if (params.has("cursor")) {
      let c;
      try { c = JSON.parse(Buffer.from(params.get("cursor")!, "base64url").toString()); } catch { throw new InputError("cursor 无效"); }
      if (!Array.isArray(c) || c.length !== 2 || !Number.isSafeInteger(c[0]) || typeof c[1] !== "string" || !tracePattern.test(c[1])) throw new InputError("cursor 无效");
      where.push("(started_ms,trace_id)<(?,?)"); args.push(c[0], c[1]);
    }
    const rows = this.hub.db.prepare(`SELECT ${runFields} FROM operation_runs WHERE ${where.join(" AND ")} ORDER BY started_ms DESC,trace_id DESC LIMIT ?`).all(...args, limit+1) as RunRow[];
    const runs = rows.slice(0,limit).map(decodeRun), last = runs.at(-1);
    return { runs, next_cursor: rows.length > limit && last ? Buffer.from(JSON.stringify([last.started_ms,last.trace_id])).toString("base64url") : null };
  }

  trace(id: string, range?: { from: number; to: number; limit: number }) {
    if (!tracePattern.test(id)) throw new InputError("trace_id 无效");
    return this.hub.db.transaction(() => {
      const cutoff = Date.now()-retentionMs;
      const row = this.hub.db.prepare(`SELECT ${runFields} FROM operation_runs WHERE trace_id=? AND started_ms>?`).get(id,cutoff) as RunRow | undefined;
      if (!row) return {run:null, events:[], links:[], root_causes:[], incomplete:true, truncated:false};
      const run = decodeRun(row);
      const from = range?.from ?? cutoff, to = range?.to ?? Number.MAX_SAFE_INTEGER, limit = range?.limit ?? 500;
      const rows = this.hub.db.prepare("SELECT * FROM operation_events WHERE trace_id=? AND event_ms BETWEEN ? AND ? ORDER BY sequence LIMIT ?")
        .all(id,from,to,limit+1) as EventRow[];
      const received = rows.slice(0,limit).map(decodeEvent);
      const { events, conflict } = causalOrder(received);
      const truncated = rows.length > limit;
      const evidence = failureEvidence(events, run.span_id);
      const links = this.hub.db.prepare(`SELECT l.entity_type,l.entity_id,l.span_id FROM operation_links l JOIN operation_events e USING(event_id)
        WHERE l.trace_id=? AND e.event_ms BETWEEN ? AND ? AND e.sequence<=? ORDER BY e.sequence`).all(id,from,to,received.at(-1)?.sequence ?? 0) as
        {entity_type:Entity; entity_id:string; span_id:string}[];
      const end = events.find(e => e.span_id === run.span_id && e.phase === "result");
      const gap = this.hub.db.prepare("SELECT 1 FROM operation_gaps WHERE to_ms>=? AND from_ms<=? LIMIT 1").get(Math.max(run.started_ms,from), Math.min(to, run.ended_ms ?? Date.now()));
      const incomplete = conflict || truncated || evidence.incomplete || !!gap || row.started_ms < from || hasPendingEvents(this.hub);
      if (range && !end) { run.status = "unknown"; run.ended_at = null; run.ended_ms = null; }
      return { run, events, links, root_causes: incomplete ? [] : evidence.failures, incomplete, truncated };
    })();
  }

  recoverInterrupted() {
    // Opening a second connection or restoring a copy on another machine is not evidence of a crash.
    const owners = this.hub.db.prepare(`SELECT DISTINCT owner_pid FROM operation_runs WHERE status='running'
      AND owner_host=? AND process_instance<>?`).all(localHost,processInstance) as {owner_pid: number}[];
    for (const {owner_pid} of owners) {
      try { process.kill(owner_pid, 0); continue; }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue; }
      const rows = this.hub.db.prepare(`SELECT ${runFields} FROM operation_runs r WHERE status='running' AND owner_host=? AND owner_pid=?
        AND NOT EXISTS(SELECT 1 FROM operation_links l WHERE l.trace_id=r.trace_id AND l.entity_type='distill_request')`).all(localHost,owner_pid) as RunRow[];
      for (const row of rows) new OperationContext(this.hub, {...row,parent_span_id:null}).finish("abandoned",{error_code:"interrupted"});
    }
  }
}
