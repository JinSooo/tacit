// The journal contains control-plane metadata. Only values in this vocabulary can enter a report.
import { randomBytes, createHash } from "node:crypto";
import { hostname } from "node:os";
import eventSchema from "../../packages/diagnostics/operation-event.schema.json";
import { version } from "../../package.json";
import { PROVIDERS, TIERS } from "../../packages/model-settings/index.ts";
import { AGENT_TOOLS } from "../../packages/record/agent-tools.ts";
import { ulid } from "../../packages/record/index.ts";
import { deviceID } from "./devices/envelope.ts";
import { MODEL_ERROR_LABELS } from "./llm/error-category.ts";
import { isObservation, isRecentOperation, recentOperationSQL, recentRetentionMs } from "./recent-operation-events.ts";
import type { HubDB } from "./db.ts";

export const retentionMs = 30 * 86_400_000;
export const tracePattern = /^[0-9a-f]{32}$/;
export const casePattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const outcomes = ["running", "succeeded", "failed", "cancelled", "abandoned", "unknown"] as const;
export type Outcome = typeof outcomes[number];
export type Phase = "intent" | "accepted" | "attempt" | "state" | "result" | "error";
export type Component = "hub" | "http" | "device" | "agent" | "distill" | "collector";
export type Entity = "runtime_call" | "agent_read" | "distill_request" | "security_event";
export type Attrs = Record<string, string | number | boolean>;

const attributes = eventSchema.properties.attrs.properties;
const strings: Record<string, ReadonlySet<string>> = {
  tool: new Set(AGENT_TOOLS.map(tool => tool.id).concat(["claude", "other"])),
  kind: new Set(attributes.kind.enum),
  tier: new Set(TIERS),
  task: new Set(attributes.task.enum),
  provider: new Set(PROVIDERS),
  transport: new Set(attributes.transport.enum),
  role: new Set(attributes.role.enum),
  status: new Set(attributes.status.enum),
};
const counts = new Set(Object.entries(attributes).filter(([,rule]) => "type" in rule && rule.type === "integer").map(([name]) => name));
const journalErrors = new Set(["storage_busy", "storage", "invalid_input", "permission", "not_found", "conflict", "interrupted", "journal_full"]);

export function safeOperationAttrs(input: Attrs | Record<string, unknown> = {}): Attrs {
  const out: Attrs = {};
  for (const [key, value] of Object.entries(input)) {
    if (counts.has(key) && typeof value === "number" && Number.isSafeInteger(value) && value >= 0) out[key] = value;
    else if (key === "retryable" && typeof value === "boolean") out[key] = value;
    else if (typeof value === "string") {
      if (Object.hasOwn(strings, key) && strings[key]!.has(value)) out[key] = value;
      else if (key === "tool") out.tool = "other";
      else if (key === "error_code") {
        const match = /^([a-z_]+)(?::[1-5]\d{2})?$/.exec(value);
        out.error_code = match && (Object.hasOwn(MODEL_ERROR_LABELS, match[1]!) || journalErrors.has(value)) ? value : "unknown";
      }
    }
  }
  return out;
}

export type Span = {
  trace_id: string; span_id: string; parent_span_id: string | null; operation: string;
  device: string | null; component: Component; started_ms: number;
};
export type CollectorOrigin = { span: Span; process_instance: string; owner_host: string };
export type JournalEvent = Span & {
  event_id: string; event_ms: number; process_instance: string; producer_seq: number; build: string;
  phase: Phase; outcome: Outcome; attrs: Attrs; link?: { type: Entity; id: string };
  owner_pid: number; owner_host: string;
  // Kept in the encrypted outbox until the Hub can index the partial trace.
  origin?: CollectorOrigin;
};
// Process identity and local order survive a backwards wall-clock jump; the host hash is never exported.
export const processInstance = randomBytes(16).toString("hex");
export const localHost = createHash("sha256").update(hostname()).digest("hex");
let producerSeq = 0;
export const newTrace = () => randomBytes(16).toString("hex");
export const newSpan = () => randomBytes(8).toString("hex");
export const safeDevice = (id?: string | null) => id && deviceID.test(id) ? id : null;

export function makeEvent(span: Span, phase: Phase, outcome: Outcome, attrs: Record<string, unknown> = {},
                          link?: JournalEvent["link"]): JournalEvent {
  const now = Date.now();
  // A context also holds the live database connection. Copy only the wire fields.
  const { trace_id, span_id, parent_span_id, operation, component, device, started_ms } = span;
  return { trace_id, span_id, parent_span_id, operation, component, device, started_ms,
    event_id: ulid(now), event_ms: now, owner_pid: process.pid, owner_host: localHost,
    process_instance: processInstance, producer_seq: ++producerSeq, build: version, phase, outcome,
    attrs: safeOperationAttrs(attrs), link };
}

// Poll expiry needs only the referenced IDs, even for reports from older
// versions. Bad JSON must not prevent a library from opening. The empty
// string makes json_each fail closed during cleanup, as on the original row.
export const reportTraceListSQL = "CASE WHEN json_valid(report_json) THEN json_quote(json_extract(report_json,'$.trace_ids')) ELSE '' END";

// Append new times at the right edge. SQLite walks both keys backwards for
// newest-first pagination (status is fixed on the partial index).
// sequence is the INTEGER PRIMARY KEY, already the last key in every event
// index. Links use trace_id for lookup and the linked event for ordering.
const traceIndexes = {
  operation_runs_time: "operation_runs(started_ms,trace_id)",
  operation_runs_status_time: "operation_runs(status,started_ms,trace_id) WHERE status!='succeeded'",
  operation_events_trace: "operation_events(trace_id)",
  operation_links_trace: "operation_links(trace_id)",
};
// Keep the original names so opening a library in either version never
// duplicates or rebuilds a large index. Only offline compaction replaces it.
export const createTraceIndexes = Object.entries(traceIndexes)
  .map(([name, target]) => `CREATE INDEX IF NOT EXISTS ${name} ON ${target};`).join("\n");
export const dropTraceIndexes = Object.keys(traceIndexes).map(name => `DROP INDEX IF EXISTS ${name};`).join("\n");

export const operationSchema = `
CREATE TABLE IF NOT EXISTS operation_runs (
  trace_id TEXT PRIMARY KEY, span_id TEXT NOT NULL, operation TEXT NOT NULL, component TEXT NOT NULL, device TEXT,
  started_ms INTEGER NOT NULL, ended_ms INTEGER, status TEXT NOT NULL, attrs_json TEXT NOT NULL,
  process_instance TEXT NOT NULL, owner_host TEXT NOT NULL, owner_pid INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS operation_runs_recent_time ON operation_runs(started_ms,trace_id)
  WHERE operation IN ${recentOperationSQL};
CREATE INDEX IF NOT EXISTS operation_runs_active ON operation_runs(owner_host,owner_pid) WHERE status='running';
CREATE TABLE IF NOT EXISTS operation_events (
  sequence INTEGER PRIMARY KEY, event_id TEXT NOT NULL UNIQUE, trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_span_id TEXT,
  operation TEXT NOT NULL, component TEXT NOT NULL, device TEXT, event_ms INTEGER NOT NULL, received_ms INTEGER NOT NULL,
  process_instance TEXT NOT NULL, producer_seq INTEGER NOT NULL, build TEXT NOT NULL, phase TEXT NOT NULL, outcome TEXT NOT NULL, attrs_json TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS operation_span_result ON operation_events(trace_id,span_id) WHERE phase='result';
CREATE INDEX IF NOT EXISTS operation_events_time ON operation_events(event_ms);
CREATE INDEX IF NOT EXISTS operation_events_failed_time ON operation_events(event_ms,trace_id) WHERE outcome='failed';
CREATE INDEX IF NOT EXISTS operation_capture_state_time ON operation_events(event_ms) WHERE operation='capture.state';
CREATE TABLE IF NOT EXISTS operation_links (
  entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, trace_id TEXT NOT NULL, span_id TEXT NOT NULL, event_id TEXT NOT NULL,
  PRIMARY KEY(entity_type,entity_id)
);
${createTraceIndexes}
CREATE TABLE IF NOT EXISTS operation_gaps (id TEXT PRIMARY KEY, from_ms INTEGER NOT NULL, to_ms INTEGER NOT NULL, dropped INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS operation_device_gaps (
  owner_host TEXT NOT NULL, id TEXT NOT NULL, from_ms INTEGER NOT NULL, to_ms INTEGER NOT NULL, dropped INTEGER NOT NULL,
  PRIMARY KEY(owner_host,id)
);
CREATE TABLE IF NOT EXISTS diagnostic_cases (
  id TEXT PRIMARY KEY, expires_ms INTEGER NOT NULL, report_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS diagnostic_cases_expiry ON diagnostic_cases(expires_ms);
CREATE INDEX IF NOT EXISTS diagnostic_cases_traces ON diagnostic_cases(${reportTraceListSQL});
`;

export function pruneOperationLog(db: HubDB["db"], now = Date.now()) {
  const cutoff = now - retentionMs;
  db.transaction(() => {
    const expired = `SELECT trace_id FROM operation_runs WHERE started_ms<=? OR (operation IN ${recentOperationSQL} AND started_ms<=?)`;
    const recentCutoff = now - recentRetentionMs;
    db.prepare(`DELETE FROM operation_links WHERE trace_id IN (${expired})`).run(cutoff,recentCutoff);
    // Links have a trace index, but no event index. Check the event clock first
    // so a normal launch with nothing to expire does not scan every link.
    if (db.prepare("SELECT 1 FROM operation_events WHERE event_ms<=? LIMIT 1").get(cutoff)) {
      db.prepare("DELETE FROM operation_links WHERE event_id IN (SELECT event_id FROM operation_events WHERE event_ms<=?)").run(cutoff);
    }
    db.prepare(`DELETE FROM operation_events WHERE trace_id IN (${expired}) OR event_ms<=?`).run(cutoff,recentCutoff,cutoff);
    db.prepare(`DELETE FROM operation_runs WHERE trace_id IN (${expired})`).run(cutoff,recentCutoff);
    db.prepare("DELETE FROM diagnostic_cases WHERE expires_ms<=?").run(now);
    db.prepare("DELETE FROM operation_gaps WHERE from_ms<=?").run(cutoff);
    db.prepare("DELETE FROM operation_device_gaps WHERE from_ms<=?").run(cutoff);
  }).immediate();
}

// During outbox replay the native statements from thousands of short batches
// can otherwise accumulate until the next GC. Keep just one set per connection.
const journalWriters = new WeakMap<HubDB["db"], ReturnType<typeof prepareJournal>>();
function prepareJournal(db: HubDB["db"]) {
  const insert = db.prepare(`INSERT INTO operation_events(event_id,trace_id,span_id,parent_span_id,operation,component,device,
    event_ms,received_ms,process_instance,producer_seq,build,phase,outcome,attrs_json)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`);
  const ensureOrigin = db.prepare(`INSERT INTO operation_runs(trace_id,span_id,operation,component,device,started_ms,status,attrs_json,process_instance,owner_host,owner_pid)
    VALUES(?,?,?,?,?,?,'running',?,?,?,0)
    ON CONFLICT(trace_id) DO UPDATE SET started_ms=excluded.started_ms,attrs_json=excluded.attrs_json
    WHERE ? OR (excluded.started_ms<operation_runs.started_ms AND NOT EXISTS (
      SELECT 1 FROM operation_events WHERE trace_id=excluded.trace_id AND span_id=excluded.span_id AND phase='intent'))`);
  const start = db.prepare(`INSERT OR IGNORE INTO operation_runs(trace_id,span_id,operation,component,device,started_ms,status,attrs_json,process_instance,owner_host,owner_pid)
    VALUES(?,?,?,?,?,?,'running',?,?,?,?)`);
  const result = db.prepare("SELECT event_ms,outcome FROM operation_events WHERE trace_id=? AND span_id=? AND phase='result' ORDER BY sequence LIMIT 1");
  const finish = db.prepare("UPDATE operation_runs SET ended_ms=?,status=? WHERE trace_id=? AND status='running'");
  const link = db.prepare("INSERT OR IGNORE INTO operation_links(entity_type,entity_id,trace_id,span_id,event_id) VALUES(?,?,?,?,?)");
  return { insert, ensureOrigin, start, result, finish, link };
}

/** Called inside a transaction. A crash between committing a replay and acknowledging it is harmless. */
export function insertEvents(db: HubDB["db"], events: JournalEvent[], now = Date.now()) {
  let writer = journalWriters.get(db);
  if (!writer) {
    writer = prepareJournal(db);
    journalWriters.set(db, writer);
  }
  const { insert, ensureOrigin, start, result, finish, link } = writer;
  for (const e of events) {
    if (e.started_ms <= now - (isRecentOperation(e.operation) ? recentRetentionMs : retentionMs)) continue;
    const attrs = JSON.stringify(e.attrs);
    if (!insert.run(e.event_id,e.trace_id,e.span_id,e.parent_span_id,e.operation,e.component,e.device,e.event_ms,now,
      e.process_instance,e.producer_seq,e.build,e.phase,e.outcome,attrs).changes) continue;
    const origin = e.origin ?? (e.component === "collector" && !e.parent_span_id ? {span:e, process_instance:e.process_instance, owner_host:e.owner_host} : undefined);
    if (origin) {
      const {span, process_instance, owner_host} = origin;
      const startsRun = e.component === "collector" && (e.phase === "intent" || isObservation(e.operation));
      ensureOrigin.run(span.trace_id,span.span_id,span.operation,span.component,span.device,span.started_ms,
        startsRun ? attrs : "{}",process_instance,owner_host,Number(startsRun));
    } else if (!e.parent_span_id && e.phase === "intent") {
      start.run(e.trace_id,e.span_id,e.operation,e.component,e.device,e.started_ms,attrs,e.process_instance,e.owner_host,e.owner_pid);
    }
    if (!e.parent_span_id && (e.phase === "result" || e.phase === "intent")) {
      // A queued intent and terminal result can arrive on different connections in either order.
      const terminal = result.get(e.trace_id, e.span_id) as {event_ms: number; outcome: Outcome} | undefined;
      if (terminal) finish.run(terminal.event_ms,terminal.outcome,e.trace_id);
    }
    if (e.link) link.run(e.link.type,e.link.id,e.trace_id,e.span_id,e.event_id);
  }
}
