import { readRecordQuote } from "../record-quote.ts";
import { matchWeChatChat } from "../wechat-match.ts";
import { QuoteMarks } from "../quote-marks.ts";
import { newestCorrection, publicRecord, publicThreadInput, recordRoot } from "../record-catalog.ts";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { toLocalIso } from "../../../packages/record/index.ts";
import { searchSnippet } from "../../../packages/record/search-snippet.ts";
import { AgentReads, shareableDayOverview, threadVisibilitySQL } from "../agent.ts";
import { flushAgentAudit } from "../agent-audit.ts";
import { conversationDetail } from "../conversations.ts";
import { conversationRelistenReading, relistenReadRevision, type RelistenLine } from "../conversation-relisten.ts";
import { recordListCursor, type HubDB, type StoredRecord } from "../db.ts";
import { DESKTOP_AUDIO_SOURCES, SCREEN_SOURCES, SKELETON_SOURCES, sourceList } from "../record-sources.ts";
import { InputError } from "../input-error.ts";
import type { DraftItem, ReviewDetail, ReviewItem } from "../distill/day-review.ts";
import { decisionHistory, readDecisionHistory } from "../distill/decision-history.ts";
import { localDateString, localDayStart, localDayStartAt } from "../local-date.ts";
import { canShareTimelineItem, DistillStore, type Project, type Thread } from "../distill/store.ts";
import { historySegments } from "../history.ts";
import { currentNow, emptyNowBrief, nowSummary, pendingBrief } from "../now-status.ts";
import { activeDaysInMonth, timelineDayDates, timelineDays, timelineRecord } from "../timeline.ts";
import { base64url, object, WireError } from "./envelope.ts";
import { hasHistoricalDraftInput, refreshHistoricalDraftDays } from "./historical-drafts.ts";
import { directProjectionBytes, historicalDraftDate, projectionHead, requeueBeforeFloor, type ChangeRow, type ProjectionKind } from "./projection-store.ts";

const validID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const dayMs = 86_400_000;
const historicalDraftsPerPage = 4;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Attach the edit to the body page containing the first code point of its original LF line. */
function positionedRelistenLines(points: string[], lines: RelistenLine[], offset: number) {
  const actions = new Map(lines.map(line => [line.line_index, line]));
  const result: { at: number; line: RelistenLine }[] = [];
  for (let at = 0, index = 0; at < points.length; index++) {
    const line = actions.get(index);
    if (line && at >= offset) result.push({ at, line });
    do { at++; } while (at < points.length && points[at - 1] !== "\n");
  }
  return result;
}
const fits = (body: object, max: number) => bytes({ status: 200, body }) <= max;

// The negotiated page format is only used for a detail that does not fit.
// Keep every field (including edits, source indices and very long utterances)
// together. No pending transcript or cursor state survives a request on disk.
const detailLimit = 50 * 1024 * 1024;
function detailResponse(detail: object, request: Record<string, unknown>, max: number) {
  const raw = Buffer.from(JSON.stringify(detail));
  if (request.cursor == null && raw.length + bytes({ status: 200, body: {} }) - 2 <= max) return detail;
  if (request.detail_pages !== true || raw.length > detailLimit) throw new WireError(413, "整场详情超过响应上限");
  const cursor = request.cursor == null ? undefined : object(request.cursor);
  if (request.cursor != null && (!cursor || typeof cursor.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(cursor.sha256))) {
    throw new InputError("谈话详情游标无效");
  }
  // Reconstruct from a fresh, authorized snapshot on each read. A withdrawal,
  // correction or regrouping must never join the old first page to a new tail.
  const packed = deflateRawSync(raw, { level: 3 });
  if (packed.length > detailLimit) throw new WireError(413, "整场详情超过响应上限");
  const sha256 = createHash("sha256").update(packed).digest("hex");
  if (cursor && cursor.sha256 !== sha256) throw new WireError(409, "谈话已更新，请重新读取");
  const offset = cursor ? integer(cursor.offset, 1, packed.length - 1, "offset") : 0;
  const page = { offset, total: packed.length, raw_bytes: raw.length, sha256, data: "" };
  const room = max - bytes({ status: 200, body: { detail_page: page } });
  if (room < 4) throw new WireError(413, "谈话详情分页空间不足");
  page.data = packed.subarray(offset, offset + Math.floor(room / 4) * 3).toString("base64");
  return { detail_page: page };
}
const text = (value: unknown) => typeof value === "string" ? value : undefined;
const strings = (value: unknown) => Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : undefined;
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString("base64url");

export function integer(value: unknown, min: number, max: number, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new InputError(`${name} 无效`);
  return value;
}

function recordID(value: unknown) {
  if (typeof value !== "string" || !validID.test(value)) throw new InputError("记录 ID 无效");
  return value;
}

function parameters(body: Record<string, unknown>, fields: string[]) {
  const params = new URLSearchParams();
  for (const key of fields) {
    const v = body[key];
    if (v === undefined) continue;
    if ((typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") || String(v).length > 4096) {
      throw new InputError(`${key} 无效`);
    }
    params.set(key, key === "body" && typeof v === "boolean" ? String(Number(v)) : String(v));
  }
  return params;
}

export interface Change {
  seq: number; op: "upsert" | "delete"; kind: ProjectionKind; id: string; rev: number;
  data?: object; truncated?: true;
}
export interface ProjectionPage {
  epoch: number; reset: boolean; changes: Change[]; cursor: number; more: boolean; server_time: string;
}
type Visibility = "public" | "mixed" | "hidden";
// Classification of the thread's source records only. This never holds
// device access, page contents, or text from the underlying records.
export type ThreadVisibility = Map<string, Visibility>;
type StoredDay = { detail: ReviewDetail | null };

// Keep the same privacy predicate for single reads and large batches. In particular, a
// correction can withdraw an earlier version, even if that version itself was public.
function visibilityLookup(hub: HubDB) {
  return hub.db.prepare<[string], { id: string }>(`
    SELECT r.id FROM json_each(?) ids CROSS JOIN records r ON r.id=ids.value
    WHERE ${hub.frozen ? publicRecord : publicThreadInput}`);
}

function threadVisibilityLookup(hub: HubDB) {
  return hub.db.prepare<[string, string, string, string], { some_public: number; all_public: number }>(threadVisibilitySQL(hub, "?"));
}

export class Projection {
  private readonly store: DistillStore;
  private readonly sql: HubDB["db"];
  private readonly visibility = new Map<string, boolean>();
  private visibleRecords?: ReturnType<typeof visibilityLookup>;
  private visibleInputs?: ReturnType<typeof threadVisibilityLookup>;
  private readonly projects = new Map<string, ReturnType<Projection["buildProjectData"]>>();
  private readonly confirmedNames = new Map<string, string>();
  private readonly days = new Map<string, StoredDay | null>();

  constructor(private readonly hub: HubDB, private readonly clock: number,
    private readonly threadVisibility: ThreadVisibility = new Map()) {
    this.store = new DistillStore(hub);
    this.sql = hub.db;
  }

  private checkVisibility(ids: string[]): ReadonlyMap<string, boolean> {
    const pending = [...new Set(ids)].filter(id => !this.visibility.has(id));
    if (!pending.length) return this.visibility;
    const read = this.visibleRecords ??= visibilityLookup(this.hub);
    const allowed = read.all(JSON.stringify(pending));
    for (const id of pending) this.visibility.set(id, false);
    for (const row of allowed) this.visibility.set(row.id, true);
    return this.visibility;
  }

  private public(id: string) {
    if (!this.visibility.has(id)) this.checkVisibility([id]);
    return this.visibility.get(id) === true;
  }

  private publicEvidence(ids: string[]) {
    return ids.length > 0 && ids.every(id => this.public(id));
  }

  private facts(field: "thread_id" | "project_id", id: string) {
    const facts = this.store.facts(field, id, "context");
    this.checkVisibility(facts.flatMap(fact => fact.evidence));
    return facts.filter(fact => this.publicEvidence(fact.evidence));
  }

  private threadAccess(id: string): Visibility {
    const seen = this.threadVisibility.get(id);
    if (seen) return seen;
    const read = this.visibleInputs ??= threadVisibilityLookup(this.hub);
    const { some_public, all_public } = read.get(id, id, id, id)!;
    const access = !some_public ? "hidden" : all_public ? "public" : "mixed";
    this.threadVisibility.set(id, access);
    return access;
  }

  private threadData(id: string) {
    const thread = this.store.thread(id);
    const access = this.threadAccess(id);
    if (!thread || access === "hidden") return null;
    const { project_id, status, domain, title, brief, first_ms, last_ms, active_minutes, sessions, needs_regen, updated_at } = thread;
    return { id, project_id, status, domain, title: access === "public" ? title : "事项",
      brief: access === "public" ? brief : null, detail: access === "public" ? this.threadDetail(thread) : null,
      first_ms: access === "public" ? first_ms : null, last_ms: access === "public" ? last_ms : null,
      active_minutes: access === "public" ? active_minutes : null, sessions: access === "public" ? sessions : null,
      needs_regen, updated_at, facts: this.facts("thread_id", id) };
  }

  private threadDetail(thread: Thread) {
    const detail = object(thread.detail);
    if (!detail) return null;
    const goal = text(detail.goal), progress = text(detail.progress);
    const a = object(detail.artifacts) ?? {};
    const artifacts = { files: strings(a.files), urls: strings(a.urls), commands: strings(a.commands), people: strings(a.people) };
    const quotes = Array.isArray(detail.quotes) ? detail.quotes.flatMap(raw => {
      const q = object(raw);
      return q && typeof q.record_id === "string" && typeof q.text === "string" && this.public(q.record_id) ? [{ record_id: q.record_id, text: q.text }] : [];
    }) : [];
    return { goal, progress, artifacts, quotes };
  }

  private projectKeys(p: Project) {
    const { repos, hosts, chats, remotes } = p.keys as Project["keys"] & { remotes?: string[] };
    return { repos: strings(repos) ?? [], hosts: strings(hosts) ?? [], chats: strings(chats) ?? [], remotes: strings(remotes) };
  }

  private projectData(id: string) {
    if (!this.projects.has(id)) this.projects.set(id, this.buildProjectData(id));
    return this.projects.get(id) ?? null;
  }

  private projectName(id: string): string | null {
    if (this.projects.has(id)) return this.projects.get(id)?.name ?? null;
    const known = this.confirmedNames.get(id);
    if (known !== undefined) return known;
    // Only the confirmed name is independently shareable. Never put this shortcut in the full project cache.
    const row = this.sql.prepare<[string], { name: string }>("SELECT name FROM projects WHERE id=? AND confirmed<>0").get(id);
    if (row) {
      this.confirmedNames.set(id, row.name);
      return row.name;
    }
    return this.projectData(id)?.name ?? null;
  }

  private buildProjectData(id: string) {
    const project = this.store.project(id);
    if (!project) return null;
    const threadIds = this.sql.prepare<[string], { id: string }>("SELECT id FROM threads WHERE project_id=?").all(id);
    const access = threadIds.map(row => this.threadAccess(row.id));
    const facts = this.facts("project_id", id);
    if (access.length && access.every(value => value === "hidden") && !facts.length && !project.confirmed) return null;
    // Project text may have read both an unsafe thread summary and project-level facts.
    let safe = access.length > 0 && access.every(value => value === "public");
    if (safe) {
      const inputs = this.sql.prepare<[string], { evidence: string }>("SELECT evidence FROM facts WHERE project_id=?")
        .all(id).map(row => JSON.parse(row.evidence) as string[]);
      this.checkVisibility(inputs.flat());
      safe = inputs.every(ids => this.publicEvidence(ids));
    }
    const { name, confirmed, brief, salience, last_ms, needs_regen, updated_at } = project;
    const detail = safe && object(project.detail);
    return { id, name: safe || confirmed ? name : "项目", confirmed,
      keys: safe || confirmed ? this.projectKeys(project) : { repos: [], hosts: [], chats: [] },
      brief: safe ? brief : null, detail: detail ? { goal: text(detail.goal), status: text(detail.status), people: strings(detail.people) } : null,
      salience: safe ? salience : null, last_ms: safe ? last_ms : null,
      thread_count: access.filter(value => value !== "hidden").length, needs_regen, updated_at, facts };
  }

  private projectContext(id: string, agent: boolean) {
    const p = this.store.project(id), safe = this.projectData(id);
    if (!p || !safe) return null;
    // Shared viewer projections can outlive connectivity and cannot call agent.get.
    const cached = agent ? undefined : this.sql.prepare<[string], { payload: string; updated_at: string }>(
      "SELECT payload,updated_at FROM project_context_cache WHERE project_id=?").get(id);
    const computed = Date.parse(cached?.updated_at ?? "");
    if (cached && this.clock >= computed && this.clock - computed < 60_000) {
      const value = JSON.parse(cached.payload) as { thread_ids: string[] };
      if (value.thread_ids.every(thread => this.threadAccess(thread) === "public")) return value;
    }
    const context = new AgentReads(this.hub).projectContext({ ...p, name: safe.name }, {
      thread: thread => this.threadAccess(thread.id) === "public",
      openFacts: thread => this.facts("thread_id", thread).filter(f => f.kind === "open").reverse().slice(0, 2).map(f => f.text),
      now: this.clock,
      includeEvidence: agent,
    });
    const threads = context.threads.map(({ id, project_id, status, domain, title, brief, first_ms, last_ms,
      active_minutes, sessions, needs_regen, updated_at, open }) => ({
      id, project_id, status, domain, title, brief, first_ms, last_ms, active_minutes, sessions, needs_regen, updated_at, open,
    }));
    const computed_at = this.serverTime();
    // Ignored paths can originate in a private or removed project. Only expose paths on this visible project.
    const ignored = new Set(this.store.ignoredProjectKeys().repos);
    const value = { ...context.value, name: safe.name, keys: safe.keys, ignored_repos: safe.keys.repos.filter(path => ignored.has(path)),
      thread_ids: threads.map(thread => thread.id), threads, computed_at, needs_regen: p.needs_regen };
    if (!agent) this.sql.prepare("INSERT OR REPLACE INTO project_context_cache(project_id,payload,updated_at) VALUES (?,?,?)")
      .run(id, JSON.stringify(value), computed_at);
    return value;
  }

  // A live read for the desktop project page, independent of either projection cache.
  projectEvidence(projectId: unknown) {
    if (typeof projectId !== "string" || !/^[\w-]{1,128}$/.test(projectId)) throw new InputError("项目 ID 无效");
    if (!this.store.project(projectId)) return { records: [] };
    // The agent context wants one line per task first; the page lists them newest first.
    const rows = new AgentReads(this.hub).pendingProjectEvidence(projectId, this.clock, id => this.public(id))
      .sort((a, b) => b.t_start_ms - a.t_start_ms || (a.id < b.id ? 1 : -1));
    return { records: rows.map(({ id, source, t_start_ms }) => ({ id, source, t_start: toLocalIso(t_start_ms) })) };
  }

  private requireProjectEvidence(projectId: unknown, id: string) {
    if (!this.projectEvidence(projectId).records.some(record => record.id === id)) {
      throw new WireError(404, "记录不存在");
    }
  }

  projectEvidenceRecord(projectId: string, id: string) {
    this.requireProjectEvidence(projectId, id);
    const record = this.hub.get(id);
    if (!record) throw new WireError(404, "记录不存在");
    return { ...record, corrections: record.corrections.filter(correction => this.public(correction.id)) };
  }

  private publicRecordRoot(id: string) {
    if (!this.public(id)) throw new WireError(404, "记录不存在");
    return this.sql.prepare<[string], { id: string; source: string; t_start: string }>(
      "SELECT id,source,t_start FROM records WHERE id=?").get(this.hub.rootId(id)!)!;
  }

  recordQuote(id: unknown, body: Record<string, unknown>) {
    return readRecordQuote(this.hub, id, body, body.project_id === undefined ? undefined
      : root => this.requireProjectEvidence(body.project_id, root)).quote;
  }

  recordAgentReads(id: unknown, body: Record<string, unknown>) {
    const limit = body.limit === undefined ? 20 : integer(body.limit, 1, 50, "limit");
    flushAgentAudit(this.hub);
    return this.sql.transaction(() => {
      const root = this.publicRecordRoot(recordID(id));
      let before: [string, string] | null = null;
      if (body.cursor !== undefined) {
        let c: unknown;
        if (typeof body.cursor !== "string" || body.cursor.length > 160) throw new InputError("cursor 无效");
        try { c = JSON.parse(base64url(body.cursor)?.toString("utf8") ?? ""); } catch { throw new InputError("cursor 无效"); }
        if (!Array.isArray(c) || c.length !== 3 || c[0] !== root.id ||
            typeof c[1] !== "string" || !Number.isFinite(Date.parse(c[1])) || typeof c[2] !== "string" || !validID.test(c[2])) {
          throw new InputError("cursor 无效");
        }
        before = [c[1], c[2]];
      }
      const rows = this.sql.prepare<unknown[], { id: string; at: string; tool: string; kind: "search" | "get" }>(`
        WITH RECURSIVE versions(id, private) AS (
          SELECT id,0 FROM records WHERE id=?
          UNION ALL
          SELECT r.id,v.private OR r.sensitivity='private'
          FROM versions v CROSS JOIN records r INDEXED BY records_corrects
          WHERE r.corrects=v.id AND r.source='manual.correction'
        ), visible(id, shadowed) AS MATERIALIZED (
          SELECT r.id, EXISTS(SELECT 1 FROM threads WHERE id=r.id)
            OR EXISTS(SELECT 1 FROM projects WHERE id=r.id)
            OR EXISTS(SELECT 1 FROM distill_state WHERE k='thread_redirect:' || r.id)
          FROM versions r WHERE NOT r.private
        )
        SELECT a.id AS id,a.at AS at,a.tool AS tool,a.kind AS kind
        FROM (SELECT DISTINCT v.audit_id FROM visible
          JOIN agent_read_versions v ON v.version_id=visible.id WHERE v.result_id IN (SELECT id FROM visible)) matched
        JOIN agent_reads a ON a.id=matched.audit_id WHERE a.ok=1 AND
          (a.kind IN ('search','ask') OR (a.kind='get' AND json_extract(a.args,'$.level') IN ('detail','evidence')))
          ${before ? "AND (a.at,a.id)<(?,?)" : ""}
        UNION ALL
        SELECT a.id,a.at,a.tool,a.kind FROM agent_reads a
        WHERE a.ok=1 AND a.kind IN ('search','get') AND json_type(a.args,'$.versioned_results') IS NULL AND json_array_length(a.result_ids)>0
          ${before ? "AND (a.at,a.id)<(?,?)" : ""}
          AND ((a.kind='search' AND EXISTS(
            SELECT 1 FROM json_each(a.result_ids) result JOIN visible v ON v.id=result.value
            WHERE result.key >= json_array_length(a.result_ids)-json_extract(a.args, '$.record_result_count')
               OR (json_extract(a.args, '$.record_result_count') IS NULL AND NOT v.shadowed)
          )) OR (a.kind='get' AND
            json_extract(a.args, '$.level') IN ('detail', 'evidence')
            AND EXISTS(SELECT 1 FROM json_each(a.result_ids) result JOIN visible v ON v.id=result.value
              WHERE result.value=json_extract(a.args, '$.id')
                AND COALESCE(json_extract(a.args, '$.target_kind')='record', NOT v.shadowed))
            AND NOT EXISTS(SELECT 1 FROM json_each(a.result_ids) result WHERE result.value NOT IN (SELECT id FROM visible))
          ))
        ORDER BY at DESC,id DESC LIMIT ?`).all(root.id, ...(before ?? []), ...(before ?? []), limit + 1);
      const page = rows.slice(0, limit), last = page.at(-1);
      return { reads: page.map(({ at, tool, kind }) => ({ at, tool, kind })),
        next_cursor: rows.length > limit && last ? encode([root.id, last.at, last.id]) : null };
    })();
  }

  decisionHistory(body: Record<string, unknown>, detail: boolean) {
    const thread = body.thread_id;
    if (typeof thread !== "string" || !/^[\w-]{1,128}$/.test(thread)) throw new InputError("事项 ID 无效");
    const fact = detail ? recordID(body.fact_id) : undefined;
    const links = decisionHistory(this.store, thread, id => this.public(id), fact);
    if (!detail) return { fact_ids: links.map(link => link.current.id) };
    const link = links[0];
    if (!link) throw new WireError(404, "此前的决定已不可读");
    const original = body.record_id === undefined ? undefined : {
      id: recordID(body.record_id), offset: integer(body.offset, 0, 200_000, "offset"),
    };
    const result = readDecisionHistory(this.store, link, original);
    if (!result) throw new WireError(404, "记录不存在");
    return result;
  }

  private storedDay(date: string) {
    if (!this.days.has(date)) this.days.set(date, this.store.day(date) as StoredDay | null);
    return this.days.get(date) ?? null;
  }

  private dayItem(date: string, item: ReviewItem) {
    if (item.kind === "focus") return this.publicEvidence(item.record_ids);
    return canShareTimelineItem(item, this.storedDay(date)?.detail ?? null, id => this.public(id));
  }

  segmentWriteOptions(date: string) {
    return { now: this.clock, historicalDrafts: historicalDraftDate(date, this.clock),
      visible: (item: ReviewItem | DraftItem) => "excerpt" in item
        ? this.publicEvidence(item.record_ids) : this.dayItem(date, item) };
  }

  private cleanItem(item: ReviewItem | DraftItem) {
    const { id, title, t_start, t_end, active_seconds, active_intervals, sources, apps, record_ids, project_id, quiet, kind } = item;
    const thread = (item as DraftItem).thread_id;
    const fields = { id, title, t_start, t_end, active_seconds, sources,
      ...(item.reading_group && { reading_group: item.reading_group }),
      ...(quiet && { quiet }), ...(kind && { kind }),
      apps: apps?.map(({ source, app, name }) => ({ source, app, ...(typeof name === "string" ? { name } : {}) })),
      record_ids, devices: item.devices ?? this.store.recordDevices(record_ids), project_id: project_id && this.projectName(project_id) !== null ? project_id : null,
      ...(Array.isArray(active_intervals) ? { active_intervals: active_intervals.flatMap(interval =>
        typeof interval?.start === "string" && typeof interval.end === "string" ? [{ start: interval.start, end: interval.end }] : [],
      ) } : {}),
      ...(thread && this.threadAccess(thread) !== "hidden" ? { thread_id: thread } : {}) };
    return "excerpt" in item ? { ...fields, excerpt: item.excerpt,
      ...(kind === "focus" ? { description: item.description } : {}), ...(item.late ? { late: true } : {}) } : { ...fields, description: item.description,
      evidence: item.evidence.map(({ id, at, source, title }) => ({ id, at, source, title })) };
  }

  private dayData(date: string, historicalDrafts: boolean) {
    const saved = this.storedDay(date);
    const row = this.store.dayView(date, { now: this.clock, historicalDrafts, focus: true }, saved);
    if (!row) return null;
    const original = saved?.detail ?? null;
    const visible = (row.detail?.items ?? []) as ReviewItem[];
    const candidates = (row.drafts ?? []) as DraftItem[];
    const omitted = (row.detail?.omitted_record_ids ?? []) as string[];
    // Use the same per-request visibility cache for activity text, its inputs,
    // drafts and the omitted-ID list. Unlisted evidence still gets checked by public().
    this.checkVisibility([
      ...visible.flatMap(item => [...(item.record_ids ?? []), ...(item.evidence ?? []).map(ref => ref.id)]),
      ...candidates.flatMap(item => item.record_ids), ...omitted,
      ...(original?.polished_segments?.flatMap(part => part.model_dependencies ?? part.dependencies) ?? original?.record_ids ?? []),
    ]);
    const items = visible.filter(item => this.dayItem(date, item)).map(item => this.cleanItem(item));
    const drafts = candidates.filter(item => this.publicEvidence(item.record_ids)).map(item => this.cleanItem(item));
    const publicOmitted = omitted.filter(id => this.public(id));
    if (historicalDrafts && !drafts.length && !saved) return null;
    const safe = shareableDayOverview(original, visible.length, items.length, id => this.public(id));
    const summary = safe ? row.detail?.summary ?? null : null;
    return { date, ...(row.day_start && row.day_end ? { day_start: row.day_start, day_end: row.day_end } : {}),
      brief: safe ? row.brief ?? null : null, detail: row.detail ? {
      summary, cutoff: row.detail.cutoff, items,
      ...(summary && row.detail.overview_closed ? { overview_closed: true } : {}),
      omitted_count: publicOmitted.length,
      // 只下推公开记录的 ID（不含正文），查看端据此给详细档标“未入时间线”。
      omitted_record_ids: publicOmitted,
    } : null, needs_regen: row.needs_regen ?? 0, failed: !!row.failed, updated_at: row.updated_at ?? null,
    ...(row.drafts ? { drafts } : {}) };
  }

  /** A direct-only backfill. Projection invalidations stay authoritative, including during a slow first download. */
  sharedHistory(body: Record<string, unknown>, max = directProjectionBytes) {
    if (body.epoch !== projectionHead(this.sql).epoch) throw new WireError(409, "同步窗口已重置");
    if (body.kind === "records") return this.sharedHeaders(body);
    if (body.kind !== "days") throw new InputError("历史范围无效");
    const limit = integer(body.limit ?? historicalDraftsPerPage, 1, historicalDraftsPerPage, "limit");
    const requested = body.dates;
    const before = typeof body.before === "string" ? localDayStart(body.before) : null;
    if (body.before !== undefined && before === null) throw new InputError("历史日期无效");
    if (requested !== undefined && (!Array.isArray(requested) || !requested.length || requested.length > limit ||
        requested.some(date => typeof date !== "string" || localDayStart(date) === null))) throw new InputError("历史日期无效");
    const dates = requested ?? timelineDayDates(this.hub, null, before === null ? this.clock : before - 1, this.clock);
    const days: object[] = [];
    let cursor: string | null = null, used = 1024;
    for (const date of dates) {
      if (days.length >= limit) return { days, next_cursor: cursor };
      const value = this.dayData(date, true);
      if (!value || (!value.brief && !value.detail?.summary && !value.detail?.items.length && !value.drafts?.length)) continue;
      // Use the same cap as an initial pull. A pathological day can lose optional
      // presentation detail, but never blocks later dates or the separate text stream.
      if (bytes(value) + 1 > max - 1024) {
        const change: Change = { kind: "day", id: date, op: "upsert", seq: 0, rev: 0, data: value };
        this.compact(change, max - 1025);
        if (!change.data) continue;
      }
      const size = bytes(value) + 1;
      if (used + size > max) {
        if (requested) throw new WireError(413, "历史内容过大");
        return { days, next_cursor: cursor };
      }
      days.push(value);
      used += size;
      cursor = date;
    }
    return { days, next_cursor: null };
  }

  // Both late imports and a still-visible version after withdrawal advance the same cursor.
  // Freeze the high-water mark until the page chain has been durably consumed on the phone.
  private historyBatch(body: Record<string, unknown>) {
    const since = integer(body.since ?? 0, 0, Number.MAX_SAFE_INTEGER, "since");
    const limit = integer(body.limit ?? 200, 1, 500, "limit");
    const high = this.sql.prepare<[], { seq: number }>(
      "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='record_ingest_seq'),0) AS seq").get()!.seq;
    if (since > high) throw new WireError(409, "历史记录已重置");
    let through = high, before = high;
    if (body.cursor !== undefined) {
      let token: unknown;
      try { token = JSON.parse(base64url(body.cursor)?.toString("utf8") ?? ""); } catch { throw new InputError("历史游标无效"); }
      if (!Array.isArray(token) || token.length !== 3 || token[0] !== since) throw new InputError("历史游标无效");
      through = integer(token[1], since, high, "through");
      before = integer(token[2], since, through, "before");
    }
    const batch = this.sql.prepare<[number, number, number], {
      seq: number; id: string; version_id: string; device: string; source: string; t_start_ms: number;
    }>(`SELECT s.seq,root.id,r.id AS version_id,root.device,root.source,root.t_start_ms
      FROM (
        SELECT seq,record_id FROM record_ingest_seq WHERE history_seq IS NULL
        UNION ALL
        SELECT history_seq,record_id FROM record_ingest_seq WHERE history_seq IS NOT NULL
      ) s CROSS JOIN records r ON r.id=s.record_id
      CROSS JOIN records root ON root.id=(${recordRoot("r")})
      WHERE s.seq>? AND s.seq<=? AND r.id=coalesce(${newestCorrection("root.id")},root.id) AND ${publicRecord}
      ORDER BY s.seq DESC LIMIT ?`).all(since, before, limit + 1);
    return { batch, since, through, limit };
  }

  private sharedHeaders(body: Record<string, unknown>) {
    const { batch, since, through, limit } = this.historyBatch(body);
    const visible = batch.slice(0, limit);
    const records = visible.map(({ seq, t_start_ms, ...header }) => ({ ...header, date: localDateString(t_start_ms) }));
    return { records, through, next_cursor: batch.length > limit ? encode([since, through, visible.at(-1)!.seq - 1]) : null };
  }

  // Only inside the authenticated pull. Never serialize context, source references,
  // earlier revisions, private lineage, screenshots or any recording locators.
  desktopHistory(request: Record<string, unknown>, page: ProjectionPage, max: number) {
    if (page.more || page.reset) return;
    const { batch, since, through, limit } = this.historyBatch(request);
    // The public batch already identifies each root and its visible revision. For omitted
    // sources and superseded roots, keep the body and other JSON columns out of JS entirely.
    const header = this.sql.prepare<[string], Pick<StoredRecord, "kind" | "t_start" | "t_end" | "title">>(
      "SELECT kind,t_start,t_end,title FROM records WHERE id=?");
    const records: object[] = [];
    let used = bytes(page) + 2048;
    for (const row of batch.slice(0, limit)) {
      const current = SKELETON_SOURCES.has(row.source) ? null : this.hub.stored(row.version_id)!;
      const root = current && row.version_id === row.id ? current : header.get(row.id)!;
      const record = { id: row.id, device: row.device, source: row.source, kind: root.kind,
        t_start: root.t_start, t_end: root.t_end, title: root.title, sensitivity: "normal",
        version_id: row.version_id, ...(!current || current.body_expired ? { body_expired: true } : { body: current.body }) };
      const size = bytes(record) + 1;
      if (used + size > max) {
        if (records.length) break;
        // Give withdrawals priority. The client repeats with the updated projection cursor.
        if (page.changes.length) return;
        throw new WireError(413, "单条记录超过离线同步上限");
      }
      used += size;
      records.push(record);
    }
    return { records, through, next_cursor: batch.length > records.length
      ? encode([since, through, batch[records.length - 1]!.seq - 1]) : null };
  }

  private nowData() {
    const rows = nowSummary(this.store, this.clock, id => this.threadAccess(id) === "public").detail.threads;
    const threads = rows.map(row => {
      const thread = this.store.thread(row.thread_id)!;
      return { ...row, project: thread.project_id ? this.projectName(thread.project_id) : null };
    });
    const first = threads[0], local = currentNow(this.hub, this.clock);
    if (!first) {
      // 没有公开的活跃事项时，照样下推“待整理 / 整理失败”这类状态（AGENTS：此刻要显示整理失败或有新活动待整理）。
      // 只用固定文案，不带 currentNow 可能来自私密事项的缓存摘要。
      if (!local?.feedback && local?.brief !== pendingBrief) return null;
      return { brief: local.brief === pendingBrief ? pendingBrief : emptyNowBrief, detail: { threads: [] }, updated_at: null, feedback: local.feedback ?? null };
    }
    const brief = first.project && !first.brief.includes(first.project) ? `${first.project}：${first.brief}` : first.brief;
    return { brief, detail: { threads }, updated_at: this.store.thread(first.thread_id)?.updated_at ?? null, feedback: local?.feedback ?? null };
  }

  private entity(kind: ProjectionKind, id: string, contextOnly: boolean, historicalDrafts: boolean): object | null {
    switch (kind) {
      case "day": return this.dayData(id, historicalDrafts);
      case "project": return this.projectData(id);
      case "thread": return this.threadData(id);
      case "project_context": return this.projectContext(id, contextOnly);
      case "now": return this.nowData();
      case "record_gone": return null;
    }
  }

  private serverTime() { return new Date(this.clock).toISOString(); }

  pull(device: string, body: Record<string, unknown>, max = directProjectionBytes, contextOnly = false,
    historicalLimit = historicalDraftsPerPage): ProjectionPage {
    const cursor = integer(body.cursor, 0, Number.MAX_SAFE_INTEGER, "cursor");
    let head = projectionHead(this.sql);
    const epoch = body.epoch === undefined && cursor === 0 ? head.epoch : integer(body.epoch, 1, Number.MAX_SAFE_INTEGER, "epoch");
    const limit = integer(body.limit ?? 50, 1, 200, "limit");
    const window = integer(body.window_days ?? 90, 1, 365, "window_days");
    if (epoch !== head.epoch || cursor > head.seq || (cursor > 0 && cursor < head.floor)) {
      return { epoch: head.epoch, reset: true, changes: [], cursor: 0, more: true, server_time: this.serverTime() };
    }
    if (cursor === 0) {
      // 旧版清理后可能已留下无法确认的第一页，升级后首次全量拉取时补齐。
      if (head.floor > 0 && requeueBeforeFloor(this.sql, head.floor)) head = projectionHead(this.sql);
      // A cold pull can precede the background tick, including after pairing the first viewer.
      if (!contextOnly) {
        refreshHistoricalDraftDays(this.sql, this.clock);
        head = projectionHead(this.sql);
      }
      const oldest = localDayStartAt(this.clock, 1 - window);
      this.sql.prepare("UPDATE devices SET projection_window_from=?,projection_window_until=? WHERE id=?")
        .run(localDateString(oldest), head.seq, device);
    }
    const state = this.sql.prepare<[string], { projection_window_from: string | null; projection_window_until: number | null }>(
      "SELECT projection_window_from,projection_window_until FROM devices WHERE id=?").get(device);
    const rows = this.sql.prepare<[number, number], ChangeRow>(
      `SELECT * FROM projection_changes WHERE seq>? ${contextOnly ? "AND kind='project_context'" : ""} ORDER BY seq LIMIT ?`)
      .all(cursor, limit + 1);
    const page: ProjectionPage = { epoch, reset: false, changes: [], cursor, more: false, server_time: this.serverTime() };
    let total = 0;
    let historicalDays = 0;
    for (const row of rows.slice(0, limit)) {
      if (row.kind === "day" && state?.projection_window_from && row.seq <= (state.projection_window_until ?? 0) &&
        row.entity_id < state.projection_window_from) { page.cursor = row.seq; continue; }
      const historicalDrafts = row.kind === "day" && row.op === "upsert" &&
        historicalDraftDate(row.entity_id, this.clock) && !this.storedDay(row.entity_id)?.detail && hasHistoricalDraftInput(this.sql, row.entity_id);
      if (historicalDrafts) {
        if (historicalDays === historicalLimit) {
          page.more = true;
          return page;
        }
        historicalDays++;
      }
      const data = row.op === "upsert" ? this.entity(row.kind, row.entity_id, contextOnly, historicalDrafts) : null;
      const change: Change = { seq: row.seq, rev: row.rev, kind: row.kind, id: row.entity_id,
        op: data ? "upsert" : "delete", ...(data ? { data } : {}) };
      const budget = max - 1024; // Leave room for page and unsolicited delta envelopes.
      let size = bytes(change) + 1;
      if (data && size > budget) {
        this.compact(change, budget - 1);
        size = bytes(change) + 1;
      }
      if (total + size > budget) { page.more = true; return page; }
      page.changes.push(change);
      page.cursor = row.seq;
      total += size;
    }
    page.more = rows.length > limit;
    if (!page.more) page.cursor = head.seq;
    return page;
  }

  // Atomic cache rows cannot be split; drop optional detail on a single pathological entity.
  private compact(change: Change, budget: number) {
    const data = change.data as Record<string, unknown>;
    if (change.kind === "day") {
      const day = change.data as NonNullable<ReturnType<Projection["dayData"]>>;
      // Keep the readable rows and drafts when dropping the optional precision is enough.
      for (const item of [...(day.detail?.items ?? []), ...(day.drafts ?? [])]) delete item.active_intervals;
      if (bytes(change) <= budget) return;
    }
    change.truncated = true;
    const detail = object(data.detail);
    for (const field of ["facts", "drafts", "detail", "keys", "text", "threads", "thread_ids"] as const) {
      if (bytes(change) <= budget) return;
      if (field === "detail" && change.kind === "day" && Array.isArray(detail?.items)) {
        let items = detail.items;
        while (items.length && bytes(change) > budget) {
          items = items.slice(0, Math.floor(items.length / 2));
          detail.items = items;
        }
      } else delete data[field];
    }
    if (bytes(change) > budget) {
      change.op = "delete";
      delete change.data;
    }
  }

  ack(device: string, body: Record<string, unknown>) {
    const { epoch, seq, floor } = projectionHead(this.sql);
    const cursor = integer(body.cursor, 0, seq, "cursor");
    if (integer(body.epoch, 1, Number.MAX_SAFE_INTEGER, "epoch") !== epoch || (cursor > 0 && cursor < floor)) {
      throw new WireError(409, "同步窗口已重置，请重新拉取");
    }
    this.sql.prepare(`UPDATE devices SET projection_cursor=CASE WHEN projection_epoch=? THEN MAX(projection_cursor,?) ELSE ? END,
      projection_epoch=? WHERE id=?`).run(epoch, cursor, cursor, epoch, device);
    return { ok: true };
  }

  read(op: string, body: Record<string, unknown>, max: number, includePrivate = false): object {
    const allowedItem = (date: string, item: ReviewItem) => {
      // Only prefetch the matching segment. dayItem still checks citations
      // and model dependencies outside these IDs through the same lookup.
      this.checkVisibility(item.record_ids ?? []);
      return this.dayItem(date, item);
    };
    let result: object;
    switch (op) {
      case "decision.history": return this.decisionHistory(body, false);
      case "decision.history.get": return this.decisionHistory(body, true);
      case "project.evidence": return this.projectEvidence(body.project_id);
      case "project.evidence.get": {
        const id = recordID(body.record_id);
        this.requireProjectEvidence(body.project_id, id);
        return this.sql.transaction(() => this.recordsGet({ ids: [id], include_corrections: true, cursor: body.cursor }, max, false, true))();
      }
      case "records.get": return this.sql.transaction(() => this.recordsGet(body, max, includePrivate))();
      case "records.sources": result = this.recordSources(body.from, body.to, includePrivate); break;
      case "quote-marks.get": return new QuoteMarks(this.hub).get(body.id);
      case "quote-marks.list": result = new QuoteMarks(this.hub).list(body); break;
      case "records.quote": return this.recordQuote(body.record_id, body);
      case "records.agent-reads": return this.recordAgentReads(body.record_id, body);
      case "records.list": return this.recordsList(body, max, includePrivate);
      case "wechat.forward.match": result = matchWeChatChat(this.hub, body, includePrivate); break;
      case "history.segments": {
        const history = historySegments(this.hub, parameters(body, ["from", "to", "device"]),
          includePrivate ? undefined : ids => this.checkVisibility(ids));
        if (includePrivate) { result = history; break; }
        for (const segment of history.segments) {
          const thread = segment.thread;
          if (thread && this.threadAccess(thread.id) !== "public") segment.thread = null;
          else if (thread?.project_id) thread.project_name = this.projectName(thread.project_id);
        }
        // A conversation can extend beyond the requested time range.
        if (history.conversations.length) this.checkVisibility(history.conversations.flatMap(group => group.record_ids));
        const conversations = history.conversations.filter(group => this.publicEvidence(group.record_ids));
        result = { segments: history.segments, conversations };
        break;
      }
      case "conversations.detail": {
        const id = recordID(body.record_id);
        const detail = this.sql.transaction(() => {
          if (!includePrivate && !this.public(id)) throw new WireError(404, "内容不存在");
          const value = conversationDetail(this.hub, id, this.clock);
          if (!includePrivate) {
            this.checkVisibility(value.record_ids);
            if (!this.publicEvidence(value.record_ids)) throw new WireError(404, "内容不存在");
          }
          return value;
        })();
        return detailResponse(detail, body, max);
      }
      case "timeline.query": {
        const params = parameters(body, ["project_id", "thread_id", "q", "before", "limit"]);
        const page = timelineDays(this.hub, params, allowedItem);
        const days: typeof page.days = [];
        for (const day of page.days) {
          const clean = { date: day.date, items: day.items.map(item => this.cleanItem(item)) };
          if (!fits({ days: [...days, clean], next_cursor: day.date }, max)) {
            if (days.length) return { days, next_cursor: days.at(-1)!.date };
            for (const item of clean.items) delete item.active_intervals;
            if (!fits({ days: [clean], next_cursor: day.date }, max)) throw new WireError(413, "单日时间线超过响应上限");
          }
          days.push(clean as typeof day);
        }
        result = { days, next_cursor: page.next_cursor };
        break;
      }
      case "timeline.locate": {
        const id = recordID(body.record_id);
        const located = (includePrivate || this.public(id)) &&
          timelineRecord(this.hub, id, allowedItem, thread => this.threadAccess(thread) === "public");
        if (!located) throw new WireError(404, "内容不存在");
        result = located;
        break;
      }
      case "days.active": {
        if (typeof body.month !== "string") throw new InputError("month 必须是 YYYY-MM");
        result = activeDaysInMonth(this.hub, body.month, includePrivate ? undefined : {
          dayItem: allowedItem,
          dayDraft: item => this.publicEvidence(item.record_ids),
          daySummaryVisible: (_date, detail, visibleItems, readableItems) =>
            visibleItems.length === readableItems.length && this.publicEvidence(
              detail.polished_segments?.flatMap(segment => segment.model_dependencies ?? segment.dependencies) ?? detail.record_ids ?? [],
            ),
          recordFilter: publicRecord,
        }, body.time_zone, this.clock);
        break;
      }
      default: throw new InputError("设备操作无效");
    }
    if (!fits(result, max)) throw new WireError(413, "响应过大，请缩小查询范围或直接读取录音记录");
    return result;
  }

  recordSources(from: unknown, to: unknown, includePrivate: boolean) {
    const first = typeof from === "string" ? Date.parse(from) : NaN;
    const last = typeof to === "string" ? Date.parse(to) : NaN;
    if (!Number.isFinite(first) || !Number.isFinite(last) || first > last) throw new InputError("日期范围无效");
    // 用索引跳到下一个来源，再按来源和时间找第一条可见记录。打开搜索无需逐条读完近 90 天。
    const rows = this.sql.prepare<[number, number], { source: string }>(`
      WITH RECURSIVE names(source) AS (
        SELECT MIN(source) FROM records
        UNION ALL
        SELECT (SELECT MIN(source) FROM records WHERE source > names.source)
        FROM names WHERE names.source IS NOT NULL
      )
      SELECT source FROM names WHERE source IS NOT NULL AND EXISTS (
        SELECT 1 FROM records r
        WHERE r.source = names.source AND r.t_start_ms BETWEEN ? AND ? ${includePrivate ? "" : "AND " + publicRecord}
      ) ORDER BY source`).all(first, last);
    return { sources: rows.map(row => row.source) };
  }

  private recordsList(body: Record<string, unknown>, max: number, includePrivate: boolean) {
    const p = parameters(body, ["from", "to", "device", "source", "q", "limit", "cursor", "body"]);
    const list = this.hub.list(p, { recordFilter: includePrivate ? "" : publicRecord, publicAliasesOnly: !includePrivate });
    const records: Partial<StoredRecord>[] = [];
    let used = 0;
    const budget = max - 1024;
    for (const row of list.records) {
      const { media: _media, ...record } = row;
      let candidate = record;
      if (bytes(record) + 1 > budget) {
        const { body: original, ...metadata } = record;
        const truncated = { ...metadata, body_truncated: true };
        if (bytes(truncated) + 1 > budget) throw new WireError(413, "记录元数据超过响应上限");
        const snippet = searchSnippet(original, p.get("q") ?? "");
        const preview = { ...truncated, search_snippet: snippet };
        candidate = snippet && bytes(preview) + 1 <= budget ? preview : truncated;
      }
      const size = bytes(candidate) + 1;
      if (used + size > budget) {
        const last = records.at(-1)!;
        return { records, next_cursor: recordListCursor(Date.parse(last.t_start!), last.id!) };
      }
      records.push(candidate);
      used += size;
    }
    return { ...list, records };
  }

  private recordsGet(body: Record<string, unknown>, max: number, includePrivate: boolean, publicCorrectionsOnly = false) {
    if (!Array.isArray(body.ids) || !body.ids.length || body.ids.length > 50) throw new InputError("ids 必须是 1–50 个记录 ID");
    const ids = [...new Set(body.ids.map(recordID))];
    this.visibility.clear();
    const corrections = body.include_corrections === true;
    const sources = body.exclude_body_sources;
    if (sources !== undefined && (!Array.isArray(sources) || sources.length > 50 ||
        sources.some(source => typeof source !== "string" || !/^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/.test(source)))) {
      throw new InputError("exclude_body_sources 必须是来源名数组");
    }
    const excluded = new Set<string>(sources as string[] | undefined);
    const maxChars = body.max_body_chars === undefined ? undefined : integer(body.max_body_chars, 0, Number.MAX_SAFE_INTEGER, "max_body_chars");
    const missing: string[] = [];
    const records: object[] = [];
    let used = 0;
    const budget = max - 2048; // Up to 50 missing IDs, plus the wrapper and cursor.
    const scope = includePrivate ? [true] : publicCorrectionsOnly ? ["project.evidence"] : [];
    const bodyScope = excluded.size || maxChars !== undefined ? [[...excluded].sort(), maxChars ?? null] : [];
    const key = createHash("sha256").update(JSON.stringify([ids, corrections, ...scope, ...bodyScope])).digest("base64url");
    const contentRevision = this.store.getState<number>("content_revision") ?? 0;
    const baseline = publicCorrectionsOnly ? contentRevision : `${contentRevision}/${this.store.getState<number>(relistenReadRevision) ?? 0}`;
    const expired = this.sql.prepare<[string], { id: string }>(`
      SELECT r.id FROM json_each(?) ids CROSS JOIN records r ON r.id=ids.value
      WHERE r.source IN (${sourceList(SCREEN_SOURCES)}) AND r.body=''
        AND json_type(r.context,'$.extra.body_expired_at')='text' ORDER BY r.id
    `).all(JSON.stringify(ids));
    // Include every requested root so even a fully read earlier page cannot survive expiration.
    const revision = expired.length ? `${baseline}/${createHash("sha256").update(JSON.stringify(expired)).digest("base64url")}` : baseline;
    let index = 0, part = 0, offset = 0;
    const cursor = (i: number, p: number, at: number) => encode([key, revision, i, p, at]);
    if (body.cursor !== undefined) {
      let decoded: unknown;
      try { decoded = JSON.parse(base64url(body.cursor)?.toString("utf8") ?? ""); } catch { throw new InputError("cursor 无效"); }
      if (!Array.isArray(decoded) || decoded.length !== 5 || decoded[0] !== key) throw new InputError("cursor 无效");
      if (decoded[1] !== revision) throw new WireError(409, "记录已修正或删除，请从第一页重新读取");
      index = integer(decoded[2], 0, ids.length - 1, "cursor");
      part = integer(decoded[3], 0, Number.MAX_SAFE_INTEGER, "cursor");
      offset = integer(decoded[4], 0, Number.MAX_SAFE_INTEGER, "cursor");
    }
    this.checkVisibility(ids.slice(index));
    for (; index < ids.length; index++, part = 0, offset = 0) {
      const id = ids[index]!, record = this.hub.get(id);
      if (!record) { missing.push(id); continue; }
      const family = [id, ...record.corrections.map(entry => entry.id)];
      if (record.corrections.length) this.checkVisibility(family);
      const cacheable = !publicCorrectionsOnly && family.every(version => this.public(version));
      const versions = (includePrivate || this.public(id)) && corrections
        ? [record, ...record.corrections.filter(entry => !publicCorrectionsOnly || this.public(entry.id))]
        : [record];
      const effective = !publicCorrectionsOnly && DESKTOP_AUDIO_SOURCES.has(record.source) && (includePrivate || this.public(id))
        ? record.corrections.at(-1) ?? record : undefined;
      const relisten = effective && conversationRelistenReading(this.hub, id, effective, record.body);
      if (part >= versions.length) throw new InputError("cursor 无效");
      for (; part < versions.length; part++, offset = 0) {
        const entry = versions[part]!;
        const visible = includePrivate || this.public(entry.id);
        // A correction keeps the root's source for this filter as well as its own.
        const omitted = visible && (excluded.has(record.source) || excluded.has(entry.source));
        const points = visible && !omitted ? Array.from(entry.body) : [];
        const truncated = maxChars !== undefined && points.length > maxChars;
        if (truncated) points.length = maxChars;
        const { id: version, device, source, kind, t_start, t_end, title, source_ref, context, people, capture, sensitivity, redactions, corrects, t_received } = entry;
        const meta = visible ? { id: version, device, source, kind, t_start, t_end, title, source_ref, context, people, capture,
          sensitivity, redactions, corrects, t_received, schema: entry.schema, body_expired: entry.body_expired,
          ...(cacheable ? { cacheable: true } : {}), ...(omitted ? { body_omitted: true } : {}),
          ...(truncated ? { body_truncated: true } : {}) }
          : { id: version, redacted_private: true };
        const edits = visible && relisten?.revision_id === version && relisten.lines.length
          ? positionedRelistenLines(points, relisten.lines, offset) : [];
        if (offset > points.length) throw new InputError("cursor 超出原文范围");
        let includeRelisten = true;
        const value = (end: number) => {
          const lines = includeRelisten ? edits.filter(edit => edit.at < end).map(edit => edit.line) : [];
          const page = visible ? { ...meta, body: points.slice(offset, end).join(""),
            body_range: { start: offset, end, total: points.length },
            ...(lines.length ? { relisten: { revision_id: version, lines } } : {}) } : meta;
          return part === 0 ? page : { id, corrections: [page] };
        };
        const next = (end: number) => end < points.length ? cursor(index, part, end) : part + 1 < versions.length ?
          cursor(index, part + 1, 0) : index + 1 < ids.length ? cursor(index + 1, 0, 0) : null;
        const minimum = Math.min(offset + 1, points.length);
        const room = (end: number) => {
          const serialized = JSON.stringify(value(end));
          return serialized.length <= 38_000 && used + Buffer.byteLength(serialized) + 1 <= budget;
        };
        if (!room(minimum)) {
          if (records.length || missing.length) return { records, missing, next_cursor: cursor(index, part, offset) };
          // A replacement can exceed the page limit by itself. The original remains readable.
          includeRelisten = false;
          if (!room(minimum)) throw new WireError(413, "记录元数据超过响应上限");
        }
        let low = minimum, high = Math.min(points.length, offset + 38_000);
        while (low < high) {
          const middle = Math.ceil((low + high) / 2);
          // The 38,000 ceiling counts serialized UTF-16 code units, as Agent raw pages do.
          if (room(middle)) low = middle;
          else high = middle - 1;
        }
        const row = value(low);
        records.push(row);
        used += bytes(row) + 1;
        if (low < points.length) return { records, missing, next_cursor: next(low) };
      }
    }
    return { records, missing, next_cursor: null };
  }
}
