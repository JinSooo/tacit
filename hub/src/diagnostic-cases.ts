import { ulid } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { InputError } from "./input-error.ts";
import { casePattern, retentionMs, tracePattern } from "./operation-events.ts";
import { OperationLog, timeBound } from "./operation-log.ts";
import { hasPendingEvents } from "./operation-outbox.ts";
import { isRecentOperation, recentCutoffSQL, recentRetentionMs } from "./recent-operation-events.ts";
import { plainPollSQL, pollRetentionMs, visiblePollSQL } from "./poll-retention.ts";
import { captureHistory } from "./capture-history.ts";

const maxTraces = 50;
const maxEvents = 240;
const categories: Record<string, string[]> = {
  capture:["capture.state", "ui.button", "audio.recording.*"],
  interaction:["ui.button"],
  model:["model.*", "distill.*", "settings.models.*"],
  sync:["sync", "sync.*", "ingest", "collector.status", "projection.*", "relay", "settings.relay.*"],
  audio:["audio.*", "collector.status", "conversations", "conversations.put"],
  plugin:["plugin.run"],
  agent:["agent.*"],
};

// The latest events usually cover a full page. An older trace can then
// displace one of them only through a failure. Re-rank every candidate over
// the original interval, since late arrivals can change the sequence tie-breaker.
function candidates(db: HubDB["db"], where: string, args: (number | string)[], from: number) {
  const tail = db.prepare(`SELECT e.trace_id,e.event_ms FROM operation_events e
    CROSS JOIN operation_runs r ON r.trace_id=e.trace_id WHERE ${where}
    ORDER BY e.event_ms DESC LIMIT ?`).all(...args,maxEvents+1) as { trace_id:string; event_ms:number }[];
  const boundary = tail[maxEvents]?.event_ms;
  const ids = new Set(tail.filter(row => boundary === undefined || row.event_ms > boundary).map(row => row.trace_id));
  const selected = JSON.stringify([...ids]);
  if (boundary === undefined) return { query:"SELECT value FROM json_each(?)", args:[selected] };
  // Do not split a tie or assume that many events mean many distinct traces.
  if (ids.size <= maxTraces) return;
  return {
    query:`SELECT value FROM json_each(?) UNION ALL SELECT trace_id FROM operation_events
           WHERE outcome='failed' AND event_ms BETWEEN ? AND ?`,
    args:[selected,from,boundary],
  };
}

export class DiagnosticCases {
  constructor(private hub: HubDB) {}

  create(raw: unknown) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InputError("诊断范围无效");
    const input = raw as Record<string, unknown>;
    if (Object.keys(input).some(key => !["from","to","minutes","category","trace_ids"].includes(key))) throw new InputError("诊断参数无效");
    const now = Date.now();
    const minutes = input.minutes ?? 15;
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 7*24*60 ||
        input.minutes !== undefined && (input.from !== undefined || input.to !== undefined)) throw new InputError("诊断时间范围无效");
    const category = input.category ?? "all";
    if (typeof category !== "string" || category !== "all" && !Object.hasOwn(categories,category)) throw new InputError("诊断类型无效");
    const names = categories[category] ?? [];
    const to = input.to === undefined ? now : timeBound(input.to, "to");
    const from = input.from === undefined ? to - minutes * 60_000 : timeBound(input.from, "from");
    if (from > to || to > now || to-from > 7*86_400_000 || to <= now-retentionMs) throw new InputError("诊断时间范围无效");
    const ids = input.trace_ids;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > maxTraces ||
        ids.some(id => typeof id !== "string" || !tracePattern.test(id)))) throw new InputError("trace_ids 无效");
    const wanted = [...new Set(ids as string[] | undefined)];
    const showCaptureHistory = !wanted.length && (category === "all" || category === "capture");
    const log = new OperationLog(this.hub);
    // The report is an immutable snapshot. New attempts and later retries cannot change what someone previewed.
    return this.hub.db.transaction(() => {
      const where = `r.started_ms>? AND ${recentCutoffSQL("r.")} AND e.event_ms BETWEEN ? AND ?
        ${showCaptureHistory ? "AND r.operation!='capture.state'" : ""}
        ${names.length ? "AND (" + names.map(() => "(r.operation GLOB ? OR e.operation GLOB ?)").join(" OR ") + ")" : ""}
        AND ${visiblePollSQL}`;
      const args = [now-retentionMs,now-recentRetentionMs,from,to,...names.flatMap(pattern => [pattern,pattern]),now-pollRetentionMs];
      const subset = wanted.length ? { query:"SELECT value FROM json_each(?)",args:[JSON.stringify(wanted)] }
        : candidates(this.hub.db,where,args,from);
      const rows = this.hub.db.prepare(`SELECT e.trace_id, ${plainPollSQL} AS poll FROM operation_events e JOIN operation_runs r ON r.trace_id=e.trace_id
        WHERE ${where} ${subset ? `AND e.trace_id IN (${subset.query})` : ""}
        GROUP BY e.trace_id ORDER BY MAX(e.outcome='failed') DESC,MAX(e.event_ms) DESC,MAX(e.sequence) DESC LIMIT ?`).all(...args,...(subset?.args ?? []),maxTraces+1) as { trace_id: string; poll: number }[];
      if (wanted.length && wanted.length !== rows.length) throw new InputError("所选操作在该时间段没有可用事件");
      const traces: ReturnType<OperationLog["trace"]>[] = [];
      let remaining = maxEvents, oldest = now, earliestRecentExpiry = Infinity, truncated = rows.length > maxTraces;
      for (const row of rows.slice(0,maxTraces)) {
        if (!remaining) { truncated = true; break; }
        const trace = log.trace(row.trace_id, { from,to,limit:remaining });
        if (!trace.run) continue;
        oldest = Math.min(oldest, trace.run.started_ms, ...trace.events.map(e => e.event_ms));
        if (row.poll) earliestRecentExpiry = Math.min(earliestRecentExpiry, trace.run.started_ms + pollRetentionMs);
        if (isRecentOperation(trace.run.operation)) earliestRecentExpiry = Math.min(earliestRecentExpiry, trace.run.started_ms + recentRetentionMs);
        remaining -= trace.events.length;
        truncated ||= trace.truncated;
        traces.push(trace);
      }
      const history = showCaptureHistory ? captureHistory(this.hub.db,from,to,now-retentionMs,remaining) : undefined;
      const captureCount = history ? history.before.length + history.during.length : 0;
      if (history) {
        oldest = Math.min(oldest,history.oldest);
        truncated ||= history.truncated;
      }
      const includeDeviceLoss = wanted.length || ["all","capture","sync","audio","interaction","plugin"].includes(category);
      const gaps = this.hub.db.prepare(`SELECT min(from_ms) AS oldest, COALESCE(sum(dropped),0) AS dropped FROM (
        SELECT from_ms,to_ms,dropped FROM operation_gaps
        ${includeDeviceLoss ? `UNION ALL SELECT from_ms,to_ms,dropped FROM operation_device_gaps
          ${wanted.length ? "WHERE owner_host IN (SELECT owner_host FROM operation_runs WHERE trace_id IN (SELECT value FROM json_each(?)))" : ""}` : ""}
        ) WHERE from_ms>? AND to_ms>=? AND from_ms<=?`)
        .get(...(wanted.length ? [JSON.stringify(wanted)] : []), now-retentionMs,from,to) as { oldest: number | null; dropped: number };
      const pending = hasPendingEvents(this.hub);
      const summary = { trace_count: traces.length, event_count: maxEvents-remaining, truncated, dropped_events: gaps.dropped,
        ...(history ? {capture_count:captureCount} : {}),
        failures: traces.flatMap(trace => trace.root_causes.map(e => ({
          trace_id:e.trace_id, event_id:e.event_id, at:e.event_at, operation:trace.run!.operation, step:e.operation,
          error_code:e.attrs.error_code ?? "unknown",
        }))),
        pending_events: pending, incomplete: (!traces.length && !captureCount) || truncated || pending || !!gaps.dropped ||
          from < now-retentionMs || traces.some(trace => trace.incomplete) ||
          !!history?.before.some(sample => sample.uncertain) || !!history?.during.some(sample => sample.uncertain) };
      const expires = Math.min(Math.min(oldest,gaps.oldest ?? now) + retentionMs, earliestRecentExpiry), id = ulid(now);
      const header = { schema:"tacit.diagnostic.v1", id, created_at:new Date(now).toISOString(), expires_at:new Date(expires).toISOString(),
        from:new Date(from).toISOString(), to:new Date(to).toISOString(), category, trace_ids:traces.map(trace=>trace.run!.trace_id), summary };
      const report = {...header, traces, ...(history ? {capture_history:{before:history.before,during:history.during}} : {})};
      this.hub.db.prepare("INSERT INTO diagnostic_cases(id,expires_ms,report_json) VALUES(?,?,?)").run(id,expires,JSON.stringify(report));
      return header;
    }).immediate();
  }

  get(id: string): object | null {
    if (!casePattern.test(id)) throw new InputError("诊断编号无效");
    const now = Date.now();
    // Reports written before the polling limit may have a later expiry.
    const row = this.hub.db.prepare(`SELECT report_json FROM diagnostic_cases
      WHERE id=? AND expires_ms>? AND NOT EXISTS (
        SELECT 1 FROM json_each(report_json,'$.trace_ids') t JOIN operation_runs r ON r.trace_id=t.value
        WHERE r.started_ms<=? AND ${plainPollSQL})`).get(id,now,now-pollRetentionMs) as {report_json: string} | undefined;
    return row ? JSON.parse(row.report_json) : null;
  }
}
