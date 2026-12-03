import { AsyncLocalStorage } from "node:async_hooks";
import type { HubDB } from "./db.ts";
import { writeEvents } from "./operation-outbox.ts";
import { casePattern, makeEvent, newSpan, newTrace, retentionMs, safeDevice,
  type Component, type Entity, type Outcome, type Phase, type Span } from "./operation-events.ts";

const scope = new AsyncLocalStorage<OperationContext>();
type Metadata = Record<string, unknown>;
type Link = { type: Entity; id: string };
const namePattern = /^[a-z][a-z0-9_.-]{1,95}$/;

export function currentOperation(sql: HubDB["db"]) {
  const context = scope.getStore();
  return context?.hub.db === sql && context.active ? context : undefined;
}

export function inOperation<T>(context: OperationContext | null | undefined, action: () => T): T {
  return context ? scope.run(context, action) : scope.exit(action);
}

export class OperationContext {
  private finished = false;
  get active() { return !this.finished; }
  constructor(readonly hub: HubDB, readonly span: Span) {}

  event(phase: Phase, outcome: Outcome = "running", attrs: Metadata = {}) {
    writeEvents(this.hub, [makeEvent(this.span, phase, outcome, attrs)]);
  }

  finish(outcome: Exclude<Outcome, "running">, attrs: Metadata = {}) {
    if (this.finished) return;
    this.finished = true;
    this.event("result", outcome, attrs);
  }
}

function validLink(link: Link) {
  return link.type === "security_event" ? /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(link.id) : casePattern.test(link.id);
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
}
