import { receiptTransaction } from "./history-durability.ts";
import { retentionMs } from "./operation-events.ts";
import { DEFAULT_EXCLUDED_TOOLS, isApprovalRecord, excludedSession, acceptedByThreadSql, contextFactSql, notApprovalReviewSql, notApprovalVersionSql } from "./distill/session-purpose.ts";
import { sessionDialogue } from "./distill/quotes.ts";
import { spokenByUser } from "../../packages/record/session-text.ts";
import { currentNow, nowSummary } from "./now-status.ts";
import { logFailure } from "./diagnostics.ts";
import { isDatabaseBusy } from "./db-busy.ts";
import { createHash } from "node:crypto";
import { win32 } from "node:path";
import { toLocalIso, ulid, type RecordV1 } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { agentStatus } from "./agent-status.ts";
import { mediaDetails } from "./media/library.ts";
import { cuePages } from "./media/transcript.ts";
import { importStatus } from "./media/service.ts";
import { MEDIA_SOURCE } from "./media/types.ts";
import { approximateQueryTerms, approximateRecordExcerpt, recordSearchExcerpt, selectApproximateRecordMatches } from "./record-search.ts";
import { newestCorrection, publicRecord, publicThreadInput, recordRoot, versionReferences, type VersionReference } from "./record-catalog.ts";
import { localDayBounds, localDayStart, localDayStartAt } from "./local-date.ts";
import { overviewFromDayItems, type DraftItem, type ReviewDetail, type ReviewItem } from "./distill/day-review.ts";
import { timelineDayDates } from "./timeline.ts";
import { summaryMatches } from "./summary-search.ts";
import { estimateTokens, fitItem, fitsResponse, NO_PROJECT, sourceVersionId } from "./agent-response.ts";
export { estimateTokens, AGENT_TEXT_LIMIT } from "./agent-response.ts";
import { InputError } from "./input-error.ts";
import { redactString } from "./redact.ts";
import { canShareTimelineItem, DistillStore, type Fact, type Project, type Thread } from "./distill/store.ts";
import { projectForPath, projectForRemote, repoContainsPath, resolveRepoRoot } from "./distill/repos.ts";
import { clientPathPlatform } from "./repo-identity.ts";
import { ignoredRepo } from "./distill/rules.ts";
import { GENERAL_DEFAULTS, readGeneral } from "./general-settings.ts";
import { auditQueryExpiry, enqueueAgentAudit, flushAgentAudit, insertAgentAudit, type AgentAuditRow, type AgentAuditVersion } from "./agent-audit.ts";
import { RuntimeLog, contentRevision } from "./runtime-log.ts";
import { OperationLog, httpError } from "./operation-log.ts";
import { agentSessionSql, AUDIO_SOURCES, isAgentSessionRecord, pluginSessionName, recordDeviceFamily, SKELETON_SOURCES, sourceList, WECHAT_SOURCES } from "./record-sources.ts";
import { eligibleDistillRoot, eligibleDistillVersion } from "./distill/segment-exclusion.ts";
import { framing } from "../../packages/record/context-framing.ts";
import type { Lang } from "../../packages/i18n/language.ts";
import { summaryLength } from "./i18n/units.ts";

const QUERY_AUDIT_CHARS = 200;
const PAUSED_CONTEXT_MS = 3 * 86_400_000;
const PROJECT_EVIDENCE_LIMIT = 3;
/** Agent 按用户要求代写的记录。修正沿用 manual.correction，网页、客户端、删除联动和提炼都不用另做分支。 */
export const AGENT_SOURCE = "manual.agent";
const projectEvidenceSources = sourceList([...AUDIO_SOURCES, ...WECHAT_SOURCES, "manual.note", AGENT_SOURCE]);
// 旧令牌接口仍用历史 Mac 身份。
const LEGACY_AGENT_DEVICE = "mac";
const PROJECT_SCOPE = "Only records already assigned to this project are included. Recent changes may still be missing. Verify decisions and completion against source records.";
const SUMMARY_GUIDE = "This is a summary. For a decision, call get with level detail on a relevant facts[].evidence record ID. Check the user's own words and later changes before citing.";
type Item = Record<string, any>;
type Position = [number, string] | null;
type RecordPosition = [number, number, string] | null;
type SearchCursor = { records: RecordPosition; threads: Position; projects: Position };
type TimelineCursor = [string, Position];
type ReadResult = { value: Item; ids: string[]; status?: number; versions?: VersionReference[]; project?: string };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function decode(value: string, strict = false): unknown {
  try {
    if (strict && (!/^[A-Za-z0-9_-]+$/.test(value) || Buffer.from(value, "base64url").toString("base64url") !== value)) throw new Error();
    return JSON.parse(Buffer.from(value, "base64url").toString());
  }
  catch { throw new InputError("cursor 无效"); }
}
function position(value: unknown): value is Position {
  return value === null || Array.isArray(value) && value.length === 2 && Number.isSafeInteger(value[0]) && typeof value[1] === "string" && value[1].length <= 128;
}
function limitOf(params: URLSearchParams) {
  const limit = Number(params.get("limit") ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new InputError("limit 必须是 1–100 的整数");
  return limit;
}
function required(params: URLSearchParams, key: string, max = 4096) {
  const value = params.get(key);
  if (!value?.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new InputError(`${key} 无效`);
  return value;
}
function optionalFilter(params: URLSearchParams, key: string, max = 256) {
  const value = params.get(key);
  if (value === null) return null;
  if (!value.trim() || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw new InputError(`${key} 无效`);
  return value.trim();
}
function range(params: URLSearchParams) {
  function bound(key: "from" | "to") {
    const value = params.get(key);
    if (value === null) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      const day = localDayStart(value);
      if (day === null) throw new InputError("时间范围无效");
      return key === "to" ? localDayStartAt(day, 1) - 1 : day;
    }
    const instant = Date.parse(value);
    if (!Number.isFinite(instant)) throw new InputError("时间范围无效");
    return instant;
  }
  const from = bound("from"), to = bound("to");
  if (from !== null && to !== null && from > to) throw new InputError("时间范围无效");
  return { from, to };
}
function recordFilters(times: { from: number | null; to: number | null }, source: string | null, device: string | null) {
  const query = new URLSearchParams();
  if (times.from !== null) query.set("from", new Date(times.from).toISOString());
  if (times.to !== null) query.set("to", new Date(times.to).toISOString());
  if (source) query.set("source", source);
  if (device) query.set("device", device);
  return query;
}

function askSearchScope(hub: HubDB, times: ReturnType<typeof range>, source: string | null, keywords: string) {
  // Search both the original (a caller may remember the old words) and the effective
  // revision. Scope both to the original activity; cite only the effective revision.
  const original = `r.source<>'manual.correction' AND ${eligibleDistillRoot}`;
  if (!keywords) return { filter: original, args: [], times, source };
  const args = [times.from, times.to, source].filter((value): value is number | string => value !== null);
  const bounds = (row: "r" | "root") => [
    times.from !== null && `AND ${row}.t_start_ms>=?`,
    times.to !== null && `AND ${row}.t_start_ms<=?`,
    source !== null && `AND ${row}.source=?`,
  ].filter(Boolean).join(" ");
  const revision = `r.source='manual.correction' AND EXISTS (
    SELECT 1 FROM records root WHERE root.id=(${recordRoot("r")})
    AND r.id=${newestCorrection("root.id")}
    AND ${eligibleDistillVersion}
    ${bounds("root")}
  )`;
  if (!args.length) return { filter: `(${original}) OR (${revision})`, args, times, source };

  // Keep the ordinary indexed window when no scoped correction can match.
  // The physical window is only a seek hint. The complete scope is checked before paging.
  const edits = hub.db.prepare<unknown[], { first: number | null; last: number | null }>(`
    SELECT min(r.t_start_ms) AS first, max(r.t_start_ms) AS last FROM records r
    WHERE (${revision}) AND ${publicRecord}`).get(...args)!;
  if (edits.first === null || edits.last === null) return { filter: original, args: [], times, source };
  return {
    filter: `(${original} ${bounds("r")}) OR (${revision})`, args: [...args, ...args], source: null,
    times: { from: times.from === null ? null : Math.min(times.from, edits.first),
      to: times.to === null ? null : Math.max(times.to, edits.last) },
  };
}
const line = (text: string) => text.replace(/\s+/g, " ").trim();
function freshness(item: { updated_at?: string; needs_regen?: number }, lang: Lang, pending = false) {
  const time = item.updated_at ? toLocalIso(Date.parse(item.updated_at)).slice(0,16).replace("T"," ") : null;
  const hasNewActivity = pending || item.needs_regen;
  return lang === "zh" ? `摘要截至 ${time ?? "时间未知"}${hasNewActivity ? "，有新活动待整理" : ""}`
    : `summary up to ${time ?? "unknown time"}${hasNewActivity ? ", new activity pending" : ""}`;
}

function truncateOpen(text: string, lang: Lang) {
  const cleaned = line(text).replace(/[。；;.]+$/u, "");
  const points = Array.from(cleaned);
  if (lang === "zh") return points.slice(0, 60).join("") + (points.length > 60 ? "…" : "");
  if (summaryLength(cleaned, lang) <= 60) return cleaned;
  // Find the end of the 60th unit without splitting a word or surrogate pair.
  let low = 0, high = points.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (summaryLength(points.slice(0, mid).join(""), lang) <= 60) low = mid;
    else high = mid - 1;
  }
  return points.slice(0, low).join("").trimEnd().replace(/[\s._\-/+:,;]+$/u, "") + "…";
}

const recordTier = (source: string) => SKELETON_SOURCES.has(source) ? 1 : 0;

// A digest may retain earlier frames, superseded facts and quotes. Keep
// duplicates in the inputs. Once we have seen both visibility values, no
// later input can change the result. An empty thread is never shareable.
export function threadVisibilitySQL(hub: HubDB, id: "?" | "child.id") {
  // A read-only v19 snapshot can predate the sparse visibility index.
  const visible = hub.frozen ? publicRecord : publicThreadInput;
  return `
    WITH inputs(id) AS (
      SELECT fr.record_id FROM assignments a JOIN frame_records fr ON fr.frame_id=a.frame_id WHERE a.thread_id=${id}
      UNION ALL SELECT e.value FROM facts f JOIN json_each(f.evidence) e WHERE f.thread_id=${id}
      UNION ALL SELECT fr.record_id FROM distill_state s JOIN json_each(s.v,'$.frames') f
        JOIN frame_records fr ON fr.frame_id=f.value WHERE s.k='digest:' || ${id}
      UNION ALL SELECT json_extract(q.value,'$.record_id') FROM threads t JOIN json_each(t.detail,'$.quotes') q WHERE t.id=${id}
    )
    SELECT coalesce(max(v),0) AS some_public, coalesce(min(v),0) AS all_public
    FROM (
      SELECT DISTINCT ${visible} AS v
      FROM inputs LEFT JOIN records r ON r.id=inputs.id
      LIMIT 2
    )`;
}

// A project digest can quote a child task even when its facts have no project_id.
// Apply the viewer's all-public test before LIMIT so withheld hits cannot consume a page.
function shareableSummary(table: "threads" | "projects", hub: HubDB, allowEmptyProject = false) {
  const thread = table === "threads";
  const inputs = thread ? `(NOT EXISTS (SELECT 1 FROM assignments a WHERE a.thread_id=threads.id)
      OR EXISTS (SELECT 1 FROM assignments a JOIN frame_records fr ON fr.frame_id=a.frame_id
        JOIN records r ON r.id=fr.record_id WHERE a.thread_id=threads.id AND ${publicRecord}))`
    : `${allowEmptyProject ? "1" : "EXISTS (SELECT 1 FROM threads WHERE project_id=projects.id)"}
      AND NOT EXISTS (SELECT 1 FROM threads child WHERE child.project_id=projects.id
        AND (SELECT NOT all_public FROM (${threadVisibilitySQL(hub, "child.id")})))`;
  return `${inputs}
    AND NOT EXISTS (SELECT 1 FROM derived_record_refs ref LEFT JOIN records r ON r.id=ref.record_id
      WHERE ref.kind='${thread ? "thread" : "project"}' AND ref.owner_id=${table}.id AND NOT ${publicRecord})
    AND NOT EXISTS (SELECT 1 FROM facts f LEFT JOIN json_each(f.evidence) e LEFT JOIN records r ON r.id=e.value
      WHERE ${thread ? "f.thread_id=threads.id AND f.invalid_at IS NULL" : "f.project_id=projects.id"} AND NOT ${publicRecord})`;
}

// A review tracks omitted records for bookkeeping. Only the model inputs and any
// removed activity can invalidate its overview. Legacy reviews have one input list.
export function shareableDayOverview(original: ReviewDetail | null, visible: number, retained: number,
  isPublic: (id: string) => boolean) {
  const inputs = original?.polished_segments?.flatMap(segment => segment.model_dependencies ?? segment.dependencies)
    ?? original?.record_ids ?? [];
  return visible === retained && inputs.length > 0 && inputs.every(isPublic);
}

// Follow correction chains to the frame that owns the original. A stored evidence ID
// alone does not imply membership: the user may have detached the frame since then.
const assignedSource = `records r JOIN frame_records fr ON fr.record_id=r.id
  JOIN assignments a ON a.frame_id=fr.frame_id JOIN threads t ON t.id=a.thread_id
  AND t.domain IS NOT 'life' AND ${eligibleDistillRoot} AND ${notApprovalReviewSql}`;
const evidenceRoot = `r.id=(SELECT ${recordRoot("v")} FROM records v WHERE v.id=e.value)`;

// Only the published brief checkpoint proves which frames it includes. A newer
// detail, a late arrival or activity on a screen can make the two timestamps misleading.
function pendingSummaryRecords(scope: "project" | "task") {
  const tasks = scope === "task" ? "t.id=@id" : `t.project_id=@project AND t.domain='work'
    AND (t.status='active' OR (t.status='paused' AND t.last_ms>=@pausedAfter))`;
  // Build the covered set once. A frame can move after publication, so only
  // its current owner's digest counts. CROSS JOIN keeps the assignment lookup
  // inside the JSON walk, otherwise SQLite can rescan the array for every frame.
  const uncovered = (field: "brief_frames" | "frames") => scope === "task"
    ? `a.frame_id NOT IN (SELECT j.value FROM distill_state s CROSS JOIN json_each(s.v,'$.${field}') j
        WHERE s.k='digest:' || @id AND j.value IS NOT NULL)`
    : `a.frame_id NOT IN (SELECT current.frame_id FROM threads t
        JOIN distill_state s ON s.k='digest:' || t.id
        CROSS JOIN json_each(s.v,'$.${field}') j
        CROSS JOIN assignments current ON current.frame_id=j.value AND current.thread_id=t.id
        WHERE ${tasks} AND json_valid(s.v))`;
  // Legacy digests may checkpoint only the detail. Tasks report pending work
  // separately, so a known brief timestamp can identify later receipts even
  // after the scheduling flag was cleared. Keep project context's prior rule.
  const later = "julianday(r.t_received)>julianday(t.updated_at) OR julianday(r.t_start)>julianday(t.updated_at)";
  const legacy = scope === "task"
    ? `(t.updated_at IS NULL AND t.needs_regen=1) OR ${later}`
    : `t.needs_regen=1 AND (json_type(d.v,'$.frames') IS NULL OR t.updated_at IS NULL OR ${later})`;
  return `FROM threads t JOIN assignments a ON a.thread_id=t.id JOIN frame_records fr ON fr.frame_id=a.frame_id
JOIN records r ON r.id=fr.record_id
LEFT JOIN distill_state d ON d.k='digest:' || t.id
WHERE ${tasks} AND ${publicRecord} AND ${eligibleDistillRoot} AND ${notApprovalReviewSql}
  AND (r.source IN (${projectEvidenceSources})
    OR ${agentSessionSql("r")}
    OR (r.source NOT IN (${sourceList(SKELETON_SOURCES)},'mac.shell','mac.git','mac.file','mac.clipboard','android.notification','manual.correction')
      AND json_type(r.context,'$.chat')='text' AND json_extract(r.context,'$.extra.from_me') IN (0,1)))
  AND CASE
    WHEN json_type(d.v,'$.brief_frames')='array' THEN ${uncovered("brief_frames")}
    WHEN COALESCE(trim(t.brief),'')='' THEN 1
    ELSE (json_type(d.v,'$.frames')='array' AND ${uncovered("frames")}) OR (${legacy})
  END`;
}

// No new global index. A user's explicit decision survives transcript edits. An
// inferred decision must still cite the current version. shareableSummary checks
// the visibility of all versions, including later privacy changes, before LIMIT.
const projectDecisionHits = `WITH decision_hits AS MATERIALIZED (
  SELECT f.thread_id, f.text, f.kind, f.valid_at, f.id FROM facts f
  WHERE f.project_id=? AND f.thread_id IS NOT NULL AND f.kind IN ('decision','rejected')
    AND f.invalid_at IS NULL AND f.superseded_by IS NULL AND json_array_length(f.evidence)>0
    AND NOT EXISTS (SELECT 1 FROM json_each(?) term WHERE instr(lower(f.text),lower(term.value))=0)
    AND (? OR round(unixepoch(f.valid_at,'subsec')*1000) BETWEEN ? AND ?)
    AND NOT EXISTS (
      SELECT 1 FROM json_each(f.evidence) e WHERE NOT EXISTS (
        SELECT 1 FROM ${assignedSource} WHERE ${evidenceRoot} AND t.project_id=f.project_id
          AND r.source NOT IN (${sourceList(SKELETON_SOURCES)})
          AND NOT EXISTS (SELECT 1 FROM frame_rejections x WHERE x.frame_id=fr.frame_id AND x.thread_id=f.thread_id)
          AND (f.origin='user' OR coalesce(${newestCorrection("r.id")},r.id)=e.value)
      )
    )
)`;

function compactContext(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>, output: Record<string, unknown> = {};
  for (const key of ["app", "window", "url", "chat", "repo", "cwd", "from_me"]) {
    const item = input[key];
    if (typeof item === "string" && item.length <= 512 || typeof item === "boolean") output[key] = item;
  }
  return Object.keys(output).length ? output : undefined;
}

function compactRecord(record: Item, ref: VersionReference, extra: Item = {}): Item {
  const value: Item = {
    id: record.id, record_id: ref.record_id, version_id: ref.version_id, content_hash: ref.content_hash,
    title: record.title, source: record.source, source_name: pluginSessionName(record.source, record.context), device: record.device, source_ref: record.source_ref,
    t_start: record.t_start, t_end: record.t_end, sensitivity: record.sensitivity,
    ...(record.body_expired ? { body_expired: true, body: "", capture: { method: record.capture.method } } : {}),
    ...extra,
  };
  const context = compactContext(record.context);
  if (context) value.context = context;
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined && item !== null));
}

function clip(text: string, limit: number) {
  let value = "", size = 0;
  for (const ch of text) {
    if (size++ === limit) return value + "…";
    value += ch;
  }
  return value;
}

/** Size only the evidence already cleared by summaryView. Assignment order can
 * differ from both the time of an utterance and the decision it supports. */
function fitSummaryEvidence(value: Item) {
  const { item, notice } = value;
  type RecordLink = { id: string; t_start: string; source: string; title: string; relation: "support" | "activity" };
  const rows = (item.records as RecordLink[]).map(r => ({ ...r, source: clip(r.source, 128), title: clip(r.title, 120) }));
  rows.sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start) || b.id.localeCompare(a.id));
  const supports = rows.filter(r => r.relation === "support");
  const primary = new Set<string>(item.facts?.[0]?.evidence);
  const first = supports.find(r => primary.has(r.id)) ?? supports[0];
  // Reserve a link to the latest fact and to the newest activity even when
  // hundreds of supports or a large legacy detail would consume the whole page.
  const reserve = new Set([first, rows[0], rows.find(r => r.relation === "activity")].filter(r => r !== undefined));
  const ordered = [...new Set([...reserve, ...supports, ...rows])];
  const guide = (count: number) => `${notice} Shortened response showing ${count} of ${rows.length} visible records. Supporting records and recent activity take priority. Use get with item.records[].id at level detail. For other records, search by date or keyword within the same scope.`;
  const fits = (count: number) => fitsResponse({ ...value, notice: guide(count), item: { ...item, records: ordered.slice(0, count) } });
  // Keep the reserved records outside fitItem's generic array trimming.
  delete item.records;
  item.truncated = true;
  fitItem(item, () => fits(reserve.size));
  let low = reserve.size, high = rows.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(mid)) low = mid; else high = mid - 1;
  }
  item.records = ordered.slice(0, low);
  value.notice = guide(low);
}

// A root ULID by itself means "latest" to get. The prefix pins even an uncorrected
// search hit to its immutable text when a correction arrives before the next call.
const versionHandle = (id: string) => `v:${id}`;
const segmentHandle = (date: string, id: string) => `seg:${date}:${id}`;
// Older MCP processes attach cwd to every call for audit attribution alone.
const scopesQuery = (params: URLSearchParams) => params.has("cwd") && (!params.has("session") || params.get("scope") === "project");

function searchRecord(record: Item, snippet?: string) {
  const context: Record<string, string> = {};
  for (const key of ["app", "chat", "repo"]) {
    const value = record.context?.[key] ?? (key === "repo" ? record.context?.cwd : undefined);
    if (typeof value !== "string" || !value) continue;
    context[key] = clip(key === "repo" ? win32.basename(value) : value, 60);
  }
  return { id: versionHandle(record.id), title: clip(record.title, 120), source: clip(record.source, 128),
    ...(record.source === MEDIA_SOURCE ? { media: record.context?.extra?.media_kind, media_state: record.context?.extra?.media_state } : {}),
    source_name: pluginSessionName(record.source, record.context),
    t_start: record.t_start, t_end: record.t_end ?? undefined, snippet,
    ...(record.body_expired ? { body_expired: true, body: "" } : {}),
    ...(Object.keys(context).length && { context }) };
}

function timelineSegment(date: string, item: ReviewItem | DraftItem) {
  const draft = "excerpt" in item && item.kind !== "focus";
  const apps = [...new Set((item.apps ?? []).flatMap(app => {
    const name = app.name || app.app;
    return name ? [clip(name, 60)] : [];
  }))].slice(0, 16);
  return { id: segmentHandle(date, item.id), title: clip(item.title, 160), t_start: item.t_start, t_end: item.t_end,
    summary: clip((draft ? item.excerpt : item.description) || "", 320) || undefined,
    sources: (item.sources ?? []).slice(0, 16).map(source => clip(source, 128)),
    ...(apps.length > 0 && { apps }), ...(draft && { draft: true }),
    ...(item.quiet && { quiet: true }),
    ...(item.kind && { kind: item.kind, description: item.description, active_seconds: item.active_seconds }) };
}

export class AgentReads {
  readonly store: DistillStore;
  constructor(readonly hub: HubDB, private readonly mcpConnection?: string) { this.store = new DistillStore(hub); }
  private get notice() { return framing[readGeneral(this.hub).language].notice; }

  private projectAt(cwd: string, remote: string | null = null) {
    const platform = clientPathPlatform(cwd);
    if (!platform) throw new InputError("cwd 必须是绝对路径");
    const projects = this.hub.db.prepare<[], { id: string; name: string; keys: string }>(
      "SELECT id,name,keys FROM projects ORDER BY last_ms DESC,id DESC").all().map(p => ({ ...p, keys: JSON.parse(p.keys) as Project["keys"] }));
    // Win32 会把 /work 当成本盘目录。跨系统只比对同类路径，不在中枢探测另一台电脑的 git。
    const samePlatform = (repo: string) => clientPathPlatform(repo) === platform;
    const aliases = projects.map(project => ({ project, keys: { repos: project.keys.repos.filter(samePlatform) } }));
    const probe = !this.mcpConnection;
    const local = probe && platform === process.platform;
    let project = projectForPath(cwd, aliases, platform, probe)?.project;
    if (!project && local) {
      const repo = resolveRepoRoot(cwd, aliases);
      if (repo) project = projectForPath(repo, aliases, platform)?.project;
    }
    if (!project && !remote) return null;
    const ignored = this.store.ignoredProjectKeys();
    const repos = ignored.repos.filter(samePlatform);
    if (local ? ignoredRepo(cwd, repos) : repos.some(repo => repoContainsPath(repo, cwd, platform, undefined, probe))) return null;
    return project ?? (remote && !ignored.remotes?.includes(remote) ? projectForRemote(remote, projects) : null);
  }

  private scopedProject(params: URLSearchParams, remote: string | null) {
    if (!scopesQuery(params)) return undefined;
    const cwd = required(params, "cwd");
    return this.projectAt(cwd, remote)?.id ?? null;
  }

  private context(params: URLSearchParams, includeCache: boolean, remote: string | null) {
    const cwd = required(params, "cwd");
    // 旧版会话开始钩子带 event；MCP 的 project 主动查询不带。
    if (params.has("event") && !["startup", "resume", "clear", "compact"].includes(params.get("event")!)) throw new InputError("event 无效");
    const project = this.projectAt(cwd, remote);
    if (!project) return { value: { text: "", project_id: null, tokens_est: 0 }, ids: [] };
    const visible = this.readableThreads(), onRequest = !includeCache && !params.has("event");
    const result = this.projectContext(project, { includeEvidence: !includeCache, onRequest, thread: t => visible(t.id) });
    // Nothing recent to list is still a match: say which project this is, so it can be renamed or asked about.
    if (onRequest && !result.value.text) {
      return { ids: [], value: { ...result.value, ...(this.readableProject(project) && { name: line(project.name) }),
        unfinished: this.unfinishedTaskKeys(project.id).length } };
    }
    if (!includeCache) return result;
    const { repos, remotes } = project.keys;
    return { ids: result.ids, value: { ...result.value, cache: {
      keys: { repos, ...(remotes ? { remotes } : {}) },
      ignored_repos: repos.filter(repo => this.store.ignoredProjectKeys().repos.includes(repo)),
      result_ids: result.ids,
      synced_at: new Date().toISOString(),
    } } };
  }

  readableThreads() {
    // Historical now snapshots may name a task no longer in the live list. Check its sources by ID.
    const query = this.hub.db.prepare(`SELECT 1 FROM (SELECT ? AS id) threads WHERE ${shareableSummary("threads", this.hub)}`);
    return (id: string) => !!query.get(id);
  }

  /** True when get or project already shows this project's name to an AI tool. */
  readableProject(project: Project) {
    if (this.hub.db.prepare(`SELECT 1 FROM projects WHERE id=? AND ${shareableSummary("projects", this.hub)}`).get(project.id)) return true;
    const visible = this.readableThreads();
    return this.projectContext(project, { thread: t => visible(t.id) }).value.text !== "";
  }

  /** What the user has not finished and an AI tool may read, latest activity first. */
  private unfinishedTaskKeys(project?: string | null) {
    return this.hub.db.prepare<unknown[], Pick<Thread, "id" | "last_ms">>(`SELECT id,last_ms FROM threads
      WHERE status IN ('active','paused') ${project ? "AND project_id=? AND domain IS NOT 'life'" : ""} AND ${shareableSummary("threads", this.hub)}
      ORDER BY COALESCE(last_ms,0) DESC,id DESC`).all(...(project ? [project] : []));
  }

  private openFacts(threadId: string, limit: number): string[] {
    return (this.hub.db.prepare(`SELECT text FROM facts f WHERE thread_id=? AND kind='open' AND invalid_at IS NULL AND ${contextFactSql}
      ORDER BY created_at DESC,id DESC LIMIT ?`).all(threadId, limit) as { text: string }[]).map(f => f.text);
  }

  pendingProjectEvidence(projectId: string, now: number, visible?: (id: string) => boolean,
    context?: { pending: Set<string>; thread?: (thread: Pick<Thread, "id">) => boolean }) {
    type Evidence = { id: string; source: string; t_start_ms: number; thread_id: string; source_name?: string };
    const rows = this.hub.db.prepare<{ project: string; pausedAfter: number }, Evidence & { is_session: number }>(`SELECT DISTINCT r.id,r.source,r.t_start_ms,t.id AS thread_id,
        ${agentSessionSql("r")} AS is_session
      ${pendingSummaryRecords("project")}
      ORDER BY r.t_start_ms DESC,r.id DESC,t.id DESC`).iterate({ project: projectId, pausedAfter: now - PAUSED_CONTEXT_MS });
    const firstByThread = new Map<string, Evidence>();
    const firstIds = new Set<string>();
    const extra = new Map<string, Evidence>();
    // All candidates in this iterator share a snapshot. Recheck on the next read.
    const readable = new Map<string, boolean>();
    // A bare get resolves a thread, redirect or project before trying the record.
    // Check only the keys. A null or self redirect still resolves to the original ID.
    const shadowed = this.hub.db.prepare(`SELECT 1 FROM threads WHERE id=@id
      UNION ALL SELECT 1 FROM projects WHERE id=@id
      UNION ALL SELECT 1 FROM distill_state WHERE k='thread_redirect:' || @id AND json_extract(v,'$')<>@id`);
    // The query walks newest first. Keep the first readable record for each task
    // and a small reserve of repeats to fill slots left after task coverage.
    for (const { is_session, ...row } of rows) {
      const repeat = firstByThread.has(row.thread_id);
      const canSelect = firstByThread.size < PROJECT_EVIDENCE_LIMIT && !firstIds.has(row.id)
        && (!repeat || (extra.size < PROJECT_EVIDENCE_LIMIT - firstByThread.size && !extra.has(row.id)));
      if (!canSelect && (!context || context.pending.has(row.thread_id))) continue;
      if (visible && !visible(row.id)) continue;
      if (context?.thread && !context.pending.has(row.thread_id)) {
        if (!readable.has(row.thread_id)) {
          readable.set(row.thread_id, context.thread({ id: row.thread_id }));
        }
        if (!readable.get(row.thread_id)) continue;
      }
      if (is_session) {
        const record = this.hub.stored(row.id);
        if (!record || excludedSession(record.body, record.context)) continue;
        const name = pluginSessionName(row.source, record.context);
        if (name) row.source_name = name;
      }
      if (shadowed.get({ id: row.id })) continue;
      context?.pending.add(row.thread_id);
      if (!canSelect) continue;
      if (repeat) extra.set(row.id, row);
      else {
        firstByThread.set(row.thread_id, row);
        firstIds.add(row.id);
        extra.delete(row.id);
      }
      if (!context && firstByThread.size === PROJECT_EVIDENCE_LIMIT) break;
    }
    return [...firstByThread.values(), ...extra.values()].slice(0, PROJECT_EVIDENCE_LIMIT);
  }

  /** `onRequest`: an AI tool asked for this project, so also give its ID, its limits and how much is left out. */
  projectContext(project: Pick<Project, "id" | "name">, options?: {
    thread?: (thread: Pick<Thread, "id">) => boolean; openFacts?: (id: string) => string[]; now?: number; includeEvidence?: boolean; onRequest?: boolean;
  }) {
    const { language: lang, inject_tokens } = readGeneral(this.hub);
    const limit = Math.min(inject_tokens, GENERAL_DEFAULTS.inject_tokens);
    const { intro, projectGap } = framing[lang];
    const now = options?.now ?? Date.now();
    const pausedAfter = now - PAUSED_CONTEXT_MS;
    const empty = { value: { text: "", project_id: project.id, tokens_est: 0 }, ids: [], threads: [] };
    // 带入已整理的公开事项；有其他来源且最新修正为私密时，也不能把它误作公开依据。
    const threads = this.hub.db.prepare<[string, number], Thread>(`SELECT t.id,t.project_id,t.status,t.title,t.brief,
        t.first_ms,t.last_ms,t.active_minutes,t.sessions,t.needs_regen,t.updated_at,t.domain,t.project_hint
      FROM threads t WHERE t.project_id=? AND (t.domain IS NULL OR t.domain='work')
      AND (t.status='active' OR (t.status='paused' AND t.last_ms>=?)) AND COALESCE(trim(t.brief),'')<>''
      AND (NOT EXISTS(SELECT 1 FROM assignments a WHERE a.thread_id=t.id)
        OR EXISTS(SELECT 1 FROM assignments a JOIN frame_records fr ON fr.frame_id=a.frame_id JOIN records r ON r.id=fr.record_id
          WHERE a.thread_id=t.id AND ${publicRecord}))
      ORDER BY COALESCE(t.last_ms,0) DESC,t.id DESC`);
    const includeEvidence = options?.includeEvidence !== false;
    const pending = new Set<string>();
    const entries: { thread: Thread & { open: string[] }; text: string }[] = [];
    const taskLabel = lang === "zh" ? "事项" : "Task";
    const status = (t: Thread, title: string) => {
      const heading = `${taskLabel} ${title ? title + " " : ""}[${t.id}]`;
      const asOf = freshness(t, lang, pending.has(t.id));
      return lang === "zh"
        ? `${heading}（${t.status === "active" ? "进行中" : "已暂停"}，${asOf}）`
        : `${heading} (${t.status === "active" ? "in progress" : "paused"}, ${asOf})`;
    };
    const entry = (t: Thread) => {
      const open = (options?.openFacts?.(t.id) ?? this.openFacts(t.id, 2)).map(text => truncateOpen(text, lang));
      const brief = line(t.brief!);
      const heading = status(t, line(t.title));
      const text = lang === "zh"
        ? `${heading}：${brief}${open.length ? (/[。！？.!?]$/u.test(brief) ? "" : "。") + "未决：" + open.join("；") : ""}`
        : `${heading}: ${brief}${open.length ? ` Open: ${open.join("; ")}` : ""}`;
      return { thread: { ...t, open }, text };
    };
    const heading = [intro, `${lang === "zh" ? "项目：" : "Project: "}${line(project.name)}${options?.onRequest ? ` [${project.id}]` : ""}`];
    // 目录只是归属线索。提示范围不依赖未归类记录是否存在，不能透露它们的数量或内容。
    if (options?.onRequest) heading.push(lang === "zh"
      ? "只含已归入项目的记录，近期变化可能尚未收录。确认最新决定和是否完成，请核对原文。"
      : PROJECT_SCOPE);
    const refs: { id: string; thread: string; text: string }[] = [];
    const unfinished = new Set(options?.onRequest ? this.unfinishedTaskKeys(project.id).map(t => t.id) : []);
    const left = () => {
      if (!unfinished.size) return [];
      const listed = new Set([...entries.map(e => e.thread.id), ...refs.map(r => r.thread)]);
      let count = unfinished.size;
      for (const id of listed) if (unfinished.has(id)) count--;
      if (!count) return [];
      return [lang === "zh" ? `另有 ${count} 件未完成的事项没列在这里。` : `${count} more unfinished ${count === 1 ? "task is" : "tasks are"} not listed here.`];
    };
    const render = () => [...heading, ...(refs.length ? [projectGap, ...refs.map(r => r.text)] : []), ...entries.map(e => e.text), ...left()].join("\n");
    if (includeEvidence) {
      if (!this.hub.frozen) for (const row of this.hub.db.prepare<[string],{id:string;kind:string;t_start:string}>(`
        SELECT r.id,m.kind,r.t_start FROM media_links l JOIN records r ON r.id=l.media_id
          JOIN imported_media m ON m.id=r.id JOIN projects ON projects.id=l.target
          WHERE l.relation='project' AND l.target=? AND ${publicRecord} AND ${shareableSummary("projects", this.hub, true)}
          ORDER BY r.t_start_ms DESC,r.id DESC LIMIT 3`).all(project.id)) {
        const text = `- ${lang === "zh" ? "导入资料" : "Imported material"} · ${row.kind} · ${row.t_start} · get ${JSON.stringify({id:row.id,level:"detail"})}`;
        refs.push({ id:row.id, thread:"", text });
        if (estimateTokens(render()) > limit) refs.pop();
      }
      for (const { id, t_start_ms, source, source_name, thread_id } of this.pendingProjectEvidence(project.id, now, undefined, { pending, thread: options?.thread })) {
        const time = toLocalIso(t_start_ms).slice(0, 16).replace("T", " ");
        const text = `- ${taskLabel} [${thread_id}] · ${time} · ${source_name ?? source} · get ${JSON.stringify({ id, level: "detail" })}`;
        refs.push({ id, thread: thread_id, text });
        if (estimateTokens(render()) > limit) refs.pop();
      }
    }
    // 先留原文入口，再按原有顺序保留放得下的最新摘要。到这里才打开逐行读取，上面的查询出错时不会留下没关的读取。
    for (const thread of threads.iterate(project.id, pausedAfter)) {
      if (options?.thread && !options.thread(thread)) continue;
      entries.push(entry(thread));
      if (estimateTokens(render()) <= limit) continue;
      if (includeEvidence && entries.length === 1) {
        const first = { thread: { ...thread, brief: null, open: [] }, text: status(thread, line(thread.title)) };
        entries[0] = first;
        if (estimateTokens(render()) <= limit) continue;
        first.text = status(thread, "");
        if (estimateTokens(render()) <= limit) continue;
      }
      entries.pop();
      break;
    }
    if (!entries.length && !refs.length) return empty;
    const text = render();
    return { value: { text, project_id: project.id, tokens_est: estimateTokens(text) },
      ids: [...entries.map(e => e.thread.id), ...refs.map(r => r.id)], threads: entries.map(e => e.thread) };
  }

  private tasks(params: URLSearchParams, remote: string | null): ReadResult {
    const limit = limitOf(params), after = params.has("cursor") ? decode(params.get("cursor")!, true) : null;
    if (!position(after)) throw new InputError("cursor 无效");
    const project = this.scopedProject(params, remote);
    const value = { notice: this.notice, tasks: [] as Item[], total: 0, next_cursor: null as string | null };
    if (project === null) return { value: { ...value, notice: NO_PROJECT }, ids: [] };
    value.notice += ` paused only means no recent activity. Tacit archives a task after ${readGeneral(this.hub).archive_days} days of use without activity and leaves it out here. search still finds it.`;
    value.notice += " Check summary_updated_at separately from last_activity. When summary_pending is true, use get with the task ID at level evidence and check the original records at level detail.";
    const all = this.unfinishedTaskKeys(project);
    value.total = all.length;
    const rest = after ? all.filter(({ id, last_ms }) => (last_ms ?? 0) < after[0] || (last_ms ?? 0) === after[0] && id < after[1]) : all;
    const names = new Map<string, string | null>();
    const nameOf = (id: string) => {
      if (!names.has(id)) {
        const found = this.store.project(id);
        names.set(id, found && this.readableProject(found) ? found.name : null);
      }
      return names.get(id);
    };
    // Check only this page. Unlike project context, tasks also lists older
    // paused tasks and can include tasks with no project.
    const pending = this.hub.db.prepare<{ id: string }, { id: string; is_session: number }>(`SELECT r.id,${agentSessionSql("r")} AS is_session
      ${pendingSummaryRecords("task")}
      AND NOT EXISTS (SELECT 1 FROM frame_rejections x WHERE x.frame_id=a.frame_id AND x.thread_id=t.id)`);
    const hasNewRecords = (id: string) => {
      for (const row of pending.iterate({ id })) {
        if (!row.is_session) return true;
        const record = this.hub.stored(row.id);
        if (record && !excludedSession(record.body, record.context)) return true;
      }
      return false;
    };
    // Visibility and total cover the whole list. Load text only as each item
    // enters the response, within the same read transaction.
    const detail = this.hub.db.prepare<[string], Thread>(`SELECT title,status,brief,project_id,updated_at,needs_regen
      FROM threads WHERE id=?`);
    for (const [index, { id, last_ms }] of rest.slice(0, limit).entries()) {
      const { title, status, brief, project_id, updated_at, needs_regen } = detail.get(id)!;
      const name = project_id && nameOf(project_id);
      const has_new_records = hasNewRecords(id);
      value.tasks.push({ id, title: clip(title, 120), status, ...(brief?.trim() && {
        summary: clip(line(brief), 240), summary_updated_at: updated_at ?? null,
      }), summary_pending: !!needs_regen || has_new_records, has_new_records,
        ...(last_ms != null && { last_activity: toLocalIso(last_ms) }), ...(name && { project: { id: project_id, name } }) });
      const next = index + 1 < rest.length ? encode([last_ms ?? 0, id]) : null;
      if (!fitsResponse({ ...value, next_cursor: next })) { value.tasks.pop(); break; }
      value.next_cursor = next;
    }
    return { value, ids: value.tasks.map(task => task.id), project };
  }

  private now() {
    const { language } = readGeneral(this.hub);
    type ThreadList = { threads?: { thread_id: string }[] };
    const clock = Date.now();
    const now = currentNow(this.hub, clock, language, { agent: true }) as {
      detail?: ThreadList; drafts?: { record_ids: string[] }[]; history?: { detail?: ThreadList };
    } | null;
    const summary = now?.history ?? now;
    if (summary?.detail?.threads?.length) {
      const visible = this.readableThreads();
      if (summary.detail.threads.some(t => !visible(t.thread_id))) {
        Object.assign(summary, nowSummary(this.store, clock, visible, language));
      }
    }
    const value: Item = { notice: framing[language].notice, now };
    if (now && !fitsResponse(value)) {
      value.truncated = true;
      const history = now.history;
      if (history) fitItem(history, () => fitsResponse(history));
      // Shorten large evidence lists before dropping any of the recent draft cards.
      while (!fitsResponse(value) && now.drafts?.some(draft => draft.record_ids.length > 1)) {
        for (const draft of now.drafts) {
          draft.record_ids = draft.record_ids.slice(0, Math.max(1, Math.floor(draft.record_ids.length / 2)));
        }
      }
      if (history) fitItem(history, () => fitsResponse(value));
      fitItem(now, () => fitsResponse(value));
    }
    const threads = now?.history?.detail?.threads ?? now?.detail?.threads ?? [];
    return { value, ids: [...new Set([...(now?.drafts ?? []).flatMap(draft => draft.record_ids),
      ...threads.map(t => t.thread_id)])] };
  }

  private get(params: URLSearchParams, device?: string) {
    const asked = required(params,"id",128), level = params.get("level") ?? "brief";
    if (!["brief","detail","evidence"].includes(level)) throw new InputError("level 无效");
    const pending = importStatus(this.hub,asked,{tool:params.get("tool")!,device});
    if (pending?.saved_id) return this.record(pending.saved_id,level,params);
    if (pending?.media) {
      return {value:{kind:"media_import",item:{id:asked,media:pending.media},
        notice:pending.delivered ? "Private original saved. Only its delivery status is available." :
          "No original has been saved yet. Check the import status before reporting success."},ids:[]};
    }
    const version = sourceVersionId(asked);
    if (version) {
      const requested = params.get("version_id");
      if (requested !== null && requested !== version) throw new InputError("version_id 无效");
      return this.record(version, level, params, version);
    }
    if (params.has("version_id")) {
      return this.record(asked, level, params);
    }
    const segment = /^seg:(\d{4}-\d{2}-\d{2}):(.+)$/.exec(asked);
    if (segment) return this.segment(segment[1]!, segment[2]!, params);
    const id = /^\d{4}-\d{2}-\d{2}$/.test(asked) ? asked : this.store.threadId(asked);
    const kind = /^\d{4}-\d{2}-\d{2}$/.test(id) ? "day" : this.store.thread(id) ? "thread" : "project";
    let item: Item | null = kind === "day" ? this.dayView(id, { agent: true }) : this.summaryView(kind === "thread" ? "threads" : "projects", id, level);
    if (!item) return this.record(asked, level, params);
    if (params.has("cursor")) throw new InputError("cursor 只用于原始记录续读");
    // 评测和发布检查的读取不算真实使用，不触发按需重写。
    if (kind === "thread" && level !== "brief" && !DEFAULT_EXCLUDED_TOOLS.has(params.get("tool") ?? "")) this.store.wantDigest(id);
    if (kind === "day" && level === "brief") { item = { ...item }; delete item.detail; }
    const notice = kind !== "day" && item.facts?.some((f: Fact) => f.evidence.length)
      ? `${this.notice} ${SUMMARY_GUIDE}` : this.notice;
    const value: Item = { notice, kind, item };
    if (!fitsResponse(value)) {
      value.truncated = true;
      // fitItem trims arrays from the end. Drop redundant metadata first, then
      // retain the latest live facts ahead of old or superseded ones.
      if (kind !== "day" && item.facts?.length) {
        item.truncated = true;
        item.facts = (item.facts as Fact[]).sort((a, b) => Number(!!a.invalid_at) - Number(!!b.invalid_at)
          || Date.parse(b.valid_at) - Date.parse(a.valid_at) || b.id.localeCompare(a.id))
          .map(f => ({ id: f.id, kind: f.kind, text: f.text, evidence: f.evidence, origin: f.origin, valid_at: f.valid_at,
            ...(kind === "project" && { thread_id: f.thread_id }),
            ...(f.invalid_at && { invalid_at: f.invalid_at, superseded_by: f.superseded_by }) }));
      }
      if (kind !== "day" && item.records?.length && !fitsResponse(value)) fitSummaryEvidence(value);
      else fitItem(item, () => fitsResponse(value));
    }
    const ids = new Set<string>([id]);
    for (const r of value.item.records ?? []) ids.add(r.id);
    for (const f of value.item.facts ?? []) { ids.add(f.id); for (const rid of f.evidence ?? []) ids.add(rid); }
    return { value, ids: [...ids], status: 200 };
  }

  private summaryView(table: "threads" | "projects", id: string, level: string) {
    let item = this.store.view(table, id, level);
    if (!item) return null;
    const project = table === "projects" ? id : item.project_id;
    if (!this.hub.db.prepare(`SELECT 1 FROM ${table} WHERE id=? AND ${shareableSummary(table, this.hub)}`).get(id)) {
      // store.view already checks historical facts and filters the evidence records in SQL.
      const facts = item.facts as Fact[] | undefined;
      const refs = versionReferences(this.hub.db, facts?.flatMap(f => f.evidence) ?? []);
      item = { id, records: item.records, facts: facts?.filter(f => f.evidence.every(rid => refs.get(rid)?.private === false)) };
    }
    if (level !== "brief") this.filterSummaryLinks(item, project, table === "threads" ? id : undefined);
    return item;
  }

  private filterSummaryLinks(item: Item, project?: string | null, thread?: string) {
    const ids = new Set<string>(item.facts?.flatMap((f: Fact) => f.evidence));
    for (const r of item.records ?? []) ids.add(r.id);
    const quotes = item.detail?.quotes;
    if (Array.isArray(quotes)) for (const q of quotes) if (q?.record_id) ids.add(q.record_id);
    if (!ids.size) return;
    const allowed = new Set<string>(), rejected = new Map<string, Set<string>>();
    const input = JSON.stringify([...ids]);
    type Link = { id: string; denied: string | null };
    const rows = project
      ? this.hub.db.prepare<[string, string], Link>(`
        SELECT e.value id, x.thread_id denied FROM json_each(?) e CROSS JOIN ${assignedSource}
        LEFT JOIN frame_rejections x ON x.frame_id=fr.frame_id WHERE ${evidenceRoot} AND t.project_id=?`).iterate(input, project)
      : this.hub.db.prepare<[string, string], Link>(`SELECT r.id, NULL denied FROM json_each(?) e
        CROSS JOIN records r ON r.id=e.value WHERE ${publicRecord} AND (${notApprovalVersionSql})
          AND ${acceptedByThreadSql("?")}`).iterate(input, thread!);
    for (const { id, denied } of rows) {
      allowed.add(id);
      if (denied) {
        if (!rejected.has(id)) rejected.set(id, new Set());
        rejected.get(id)!.add(denied);
      }
    }
    const belongs = (id: string, owner?: string | null) => allowed.has(id) && (!owner || !rejected.get(id)?.has(owner));
    if (item.facts) item.facts = item.facts.filter((f: Fact) => (!project || !f.project_id || f.project_id === project)
      && f.evidence.every(rid => belongs(rid, f.thread_id)));
    if (item.records) item.records = item.records.filter((r: Item) => belongs(r.id, thread));
    if (Array.isArray(quotes)) item.detail.quotes = quotes.filter(q => belongs(q?.record_id, thread));
  }

  // Recheck stored reviews before creating segments, headings, cursors or audit IDs. Live
  // drafts and focus blocks already select public versions. Use the full saved membership
  // here because the date get deliberately omits member IDs from its response.
  private hiddenDayRecords(date: string) {
    const visible = this.hub.frozen ? publicRecord : publicThreadInput;
    return new Set(this.hub.db.prepare<[string], string>(`SELECT ref.record_id FROM derived_record_refs ref
      LEFT JOIN records r ON r.id=ref.record_id WHERE ref.kind='day' AND ref.owner_id=? AND NOT (${visible} AND (${notApprovalVersionSql}))`)
      .pluck().all(date));
  }

  private dayView(date: string, options: Parameters<DistillStore["dayView"]>[1]) {
    const row = this.store.dayView(date, options);
    if (!row?.detail) return row;
    const hidden = this.hiddenDayRecords(date);
    const original = this.store.day(date)?.detail as ReviewDetail;
    const isPublic = (id: string) => !hidden.has(id);
    const visible = (row.detail.items ?? []) as ReviewItem[];
    const members = new Map(original.items?.map(item => [item.id, item]));
    const items = visible.filter(item => {
      if (item.kind === "focus") return true;
      const full = members.get(item.id);
      return full && isPublic(item.id.split(":")[0]!) &&
        canShareTimelineItem({ ...item, record_ids: full.record_ids }, original, isPublic);
    });
    if (!shareableDayOverview(original, visible.length, items.length, isPublic)) {
      row.brief = null;
      row.detail.summary = null;
      delete row.detail.timeline;
    }
    if (row.detail.items) row.detail.items = items;
    if (row.detail.omitted_record_ids) row.detail.omitted_record_ids = row.detail.omitted_record_ids.filter(isPublic);
    return row;
  }

  private record(id: string, level: string, params: URLSearchParams, pinned?: string) {
    const requested = pinned ?? (params.has("version_id") ? required(params, "version_id", 128) : null);
    const r = requested ? this.hub.stored(requested) : this.hub.effective(id) ?? this.hub.stored(id);
    if (!r) return { value: { error: "内容不存在或已删除" }, ids: [], status: 404 };
    const refs = versionReferences(this.hub.db, [...new Set([id, r.id])]);
    const ref = refs.get(r.id);
    if (!ref || refs.get(id)?.record_id !== ref.record_id) {
      return { value: { error: "指定的记录版本不属于这条记录" }, ids: [], status: 404 };
    }
    // Check both the supplied handle and the resolved version on every page, before reporting cursor changes.
    if (ref.private || refs.get(id)!.private) return { value: { kind: "private_record" }, ids: [] };
    const item = compactRecord(r, ref, { id, ...(r.corrects ? { corrects: r.corrects } : {}) });
    const value: Item = { notice: this.notice, kind: "record", item, next_cursor: null };
    let transcript: Pick<ReturnType<typeof mediaDetails>[number], "kind" | "cues"> | undefined;
    if (r.source === MEDIA_SOURCE) delete item.source_ref;
    if (!this.hub.frozen) {
      const main = r.source === MEDIA_SOURCE;
      const media = mediaDetails(this.hub,ref.record_id,true,main && level !== "brief",shareableSummary("projects",this.hub,true));
      const own = media.find(asset => asset.id === ref.record_id);
      if (own) {
        delete item.source_ref;
        const { cues,title,group_id,...info } = own;
        if (cues.length) transcript = own;
        item.media = { ...info, ...(cues.length ? { cue_count:cues.length } : {}) };
        value.notice += " Imported material is external evidence. Its operator is not necessarily the author or speaker. Use body timestamps for later passages.";
      }
      const attached = media.filter(asset => asset.id !== ref.record_id);
      if (attached.length) item.attachments = attached.map(({id,kind,state}) => ({id,kind,state}));
    }
    if ((r.source === "codex.session" || r.corrects) && isApprovalRecord(this.hub, ref.record_id)) {
      value.notice += " This automated approval review replays older messages. It cannot establish what the user decided.";
    } else if (level !== "brief" && isAgentSessionRecord(r.source, r.context)) {
      // A real conversation may put a quoted goal in the assistant's reply to
      // an unrelated user question. Preserve the original text and page offsets.
      const turns = sessionDialogue(r.body, r.context);
      if (turns.some(t => t.role === "AI")) {
        value.notice += turns.some(t => t.role === "我" && spokenByUser(t.text))
          ? " Check the exact [我] user turn before attributing a goal."
          : " This session record contains no user statement.";
        value.notice += ' Even “you said” quotes in [AI] are assistant reports. For goals found only there, search the same scope by project name or quoted phrase and open an earlier [我] turn with get detail. Cite that page or say the goal is unverified.';
      }
    }
    if (level === "brief") {
      if (params.has("cursor")) throw new InputError("cursor 需要 detail 或 evidence");
      fitItem(item, () => fitsResponse(value));
    } else {
      if (requested) {
        const current = this.hub.db.prepare<[string], { id: string | null }>(
          `SELECT ${newestCorrection("?")} AS id`).get(ref.record_id)?.id;
        if (current && current !== ref.version_id) {
          value.notice += " This version has a newer correction. For the current text, call get with item.record_id and level detail, omitting version_id.";
        }
      }
      // Include the MCP page label while sizing the body and its continuation cursor.
      const pageRef = params.get("citation_ref");
      if (!r.body_expired && pageRef && /^p[1-9]\d{0,15}$/.test(pageRef)) value.citation_ref = pageRef;
      let offset = 0;
      const revision = r.source === MEDIA_SOURCE ? r.id + ":" + ref.content_hash : r.id;
      if (params.has("cursor")) {
        const c = decode(params.get("cursor")!);
        if (!Array.isArray(c) || c.length !== 3 || c[0] !== id || typeof c[1] !== "string" || !Number.isSafeInteger(c[2]) || c[2] < 0) throw new InputError("cursor 无效");
        if (c[1] !== revision || r.body_expired) return { value: { error: "记录已修正，请从第一页重新读取" }, ids: [id], status: 409 };
        offset = c[2];
      }
      const points = Array.from(r.body);
      if (offset > points.length) throw new InputError("cursor 超出原文范围");
      const timed = transcript && cuePages(transcript.kind,transcript.cues,Number(r.context?.extra?.media_note_length ?? 0),points);
      const render = (end: number) => {
        item.body = points.slice(offset, end).join("");
        item.body_range = { start: offset, end, total: points.length };
        if (timed && item.media) item.media.cues = timed(offset,end);
        value.next_cursor = end < points.length ? encode([id, revision, end]) : null;
      };
      // 限制完整 JSON 而非仅正文；按 Unicode 码点续读，不截断中文或代理对。
      let low = Math.min(offset + 1, points.length), high = Math.min(points.length, offset + 16000);
      // Size the metadata against a real advancing page, including JSON escapes and the actual cursor.
      render(low);
      fitItem(item, () => fitsResponse(value));
      while (low < high) {
        const middle = Math.ceil((low + high) / 2); render(middle);
        if (fitsResponse(value)) low = middle; else high = middle - 1;
      }
      render(low);
    }
    return { value, ids: [...new Set([ref.record_id, r.id])], status: 200 };
  }

  private segment(date: string, id: string, params: URLSearchParams): ReadResult {
    if (localDayStart(date) === null) throw new InputError("日期无效");
    const day = this.store.dayView(date, { historicalDrafts: true });
    const item = ([...(day?.detail?.items ?? []), ...(day?.drafts ?? [])] as (ReviewItem | DraftItem)[])
      .find(item => item.id === id);
    if (!item) return { value: { error: "内容不存在或已删除" }, ids: [], status: 404 };
    const hidden = "excerpt" in item || item.kind === "focus" ? new Set<string>() : this.hiddenDayRecords(date);
    if (hidden.has(id.split(":")[0]!)) return { value: { error: "内容不存在或已删除" }, ids: [], status: 404 };
    const handle = segmentHandle(date, id);
    let after: Position = null;
    if (params.has("cursor")) {
      const c = decode(params.get("cursor")!, true);
      if (!Array.isArray(c) || c.length !== 2 || c[0] !== handle || !position(c[1]) || c[1] === null) {
        throw new InputError("cursor 无效");
      }
      after = c[1];
    }
    const evidence: Item[] = [], versionIds: string[] = [];
    // An old handle for a mixed segment can still page through its public sources.
    const shareText = !hidden.size || "excerpt" in item || canShareTimelineItem(item, this.store.day(date)?.detail, rid => !hidden.has(rid));
    const value = { notice: this.notice, kind: "segment", item: shareText ? timelineSegment(date, item) : { id: handle },
      evidence, next_cursor: null as string | null };
    const excerpt = recordSearchExcerpt(this.hub, [], "public");
    const members = this.hub.db.prepare<[string], { id: string; t_start_ms: number; t_start: string; source: string }>(`
      SELECT r.id,r.t_start_ms,r.t_start,r.source FROM records r WHERE r.id IN (SELECT value FROM json_each(?))
      AND ${publicRecord} ORDER BY r.t_start_ms,r.id`).all(JSON.stringify(item.record_ids ?? []));
    if (!shareText && !members.length) return { value: { error: "内容不存在或已删除" }, ids: [], status: 404 };
    let previous = after;
    for (const member of members) {
      if (after && (member.t_start_ms < after[0] || member.t_start_ms === after[0] && member.id <= after[1])) continue;
      const record = this.hub.effective(member.id);
      if (!record) continue;
      if (evidence.length === 20) { value.next_cursor = encode([handle, previous]); break; }
      evidence.push({ id: versionHandle(record.id), t_start: member.t_start, source: clip(member.source, 128),
        source_name: pluginSessionName(member.source, record.context), snippet: excerpt(record.title, record.body),
        ...(record.body_expired ? { body_expired: true } : {}) });
      const next = [member.t_start_ms, member.id] satisfies Position;
      if (!fitsResponse({ ...value, next_cursor: encode([handle, next]) })) {
        evidence.pop();
        value.next_cursor = encode([handle, previous]);
        break;
      }
      versionIds.push(record.id);
      previous = next;
    }
    const versions = [...versionReferences(this.hub.db, versionIds).values()];
    return { value, ids: [handle, ...versionIds], versions };
  }

  private versionHit(record: Item, snippet?: string) {
    const item = searchRecord(record, snippet);
    const current = this.hub.effective(record.id);
    return current && current.id !== record.id
      ? { ...item, record_id: this.hub.rootId(record.id)!, superseded: true }
      : item;
  }

  private search(params: URLSearchParams, remote: string | null, ask = false): ReadResult {
    const q = params.get("q")?.trim() ?? "", limit = limitOf(params), times = range(params);
    if (q.length > 4096 || /[\x00-\x1f\x7f]/.test(q)) throw new InputError("q 无效");
    const source = optionalFilter(params, "source"), device = optionalFilter(params, "device");
    const media = params.get("media");
    if (!q && times.from === null && times.to === null && source === null && device === null && media === null) throw new InputError("q 或时间、来源、设备过滤条件至少提供一项");
    let cursor: SearchCursor = { records: null, threads: null, projects: null };
    if (params.has("cursor")) {
      const parsed = decode(params.get("cursor")!, true) as SearchCursor | null;
      if (!parsed || Object.keys(parsed).sort().join(",") !== "projects,records,threads" || (parsed.records !== null && (!Array.isArray(parsed.records) || parsed.records.length !== 3
          || ![0, 1].includes(parsed.records[0]) || !position(parsed.records.slice(1)))) || !position(parsed.threads) || !position(parsed.projects)
        || parsed.records && !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(parsed.records[2])) throw new InputError("cursor 无效");
      cursor = parsed;
    }
    const project = this.scopedProject(params, remote);
    if (project === null) return { value: { notice: NO_PROJECT, threads: [], projects: [], records: [], next_cursor: null }, ids: [] };
    const candidates: { kind: keyof SearchCursor; ms: number; id: string; item: Item }[] = [];
    const terms = q ? q.split(/\s+/) : [];
    const activity = ask ? askSearchScope(this.hub, times, source, q) : null;
    const rp = recordFilters(activity?.times ?? times, activity ? activity.source : source, device);
    if (media !== null) rp.set("media",media);
    const firstWithKeywords = !!q && !params.has("cursor");
    // Read up to the strict threshold in the same query for a caller requesting a smaller page.
    const recordLimit = firstWithKeywords && limit < 3 && approximateQueryTerms(q).length ? 3 : limit;
    rp.set("limit", String(recordLimit)); rp.set("body", "1");
    if (q) rp.set("q", q);
    if (cursor.records) rp.set("cursor",encode(cursor.records));
    const mediaProject = project && !this.hub.frozen;
    const projectFilter = project ? `(${notApprovalVersionSql}) AND (EXISTS (
      SELECT 1 FROM frame_records f JOIN assignments a ON a.frame_id=f.frame_id
      JOIN threads t ON t.id=a.thread_id WHERE f.record_id=(${recordRoot("r")}) AND t.project_id=? AND t.domain IS NOT 'life')
      ${mediaProject ? `OR EXISTS(SELECT 1 FROM media_links l WHERE l.media_id=(${recordRoot("r")}) AND l.relation='project' AND l.target=?)` : ""})` : "";
    const recordOptions = {
      collapseScreenMatches: !!q, prioritizeContent: true, publicAliasesOnly: true, projectId: project,
      recordFilter: [publicRecord, projectFilter, activity && `(${activity.filter})`].filter(Boolean).join(" AND "),
      recordFilterArgs: [...(project ? (mediaProject ? [project, project] : [project]) : []), ...activity?.args ?? []],
    };
    const records = this.hub.list(rp, recordOptions);
    const strictPage = records.records.slice(0, limit);
    const excerptFor = strictPage.length ? recordSearchExcerpt(this.hub, terms, "public") : undefined;
    for (const record of strictPage) {
      const { body, participant_match, ...r } = record, excerpt = participant_match?.text ?? excerptFor!(r.title!, body ?? "");
      const item = participant_match ? {
        ...searchRecord({ ...r, id: participant_match.revision_id }, excerpt),
        record_id: r.id, line_index: participant_match.line_index,
      } : this.versionHit(r, excerpt);
      candidates.push({ kind: "records", ms: Date.parse(r.t_start!), id: r.id!, item });
    }
    let more = records.next_cursor !== null || records.records.length > limit;
    // Ask can cite only source records. A page of summaries would spend its
    // bounded lookups without giving it a single usable passage.
    const includeSummaries = !ask && !!q && source === null && device === null && media === null;
    for (const kind of includeSummaries ? ["threads","projects"] as const : []) {
      const { where: matches, args } = summaryMatches(kind, terms);
      const decisions = kind === "threads" && project;
      const where = decisions
        ? [`((${matches.join(" AND ")}) OR id IN (SELECT thread_id FROM decision_hits))`, "domain IS NOT 'life'"]
        : matches;
      if (decisions) args.unshift(decisions, JSON.stringify(terms), Number(times.from === null && times.to === null),
        times.from ?? Number.MIN_SAFE_INTEGER, times.to ?? Number.MAX_SAFE_INTEGER);
      where.push(shareableSummary(kind, this.hub));
      if (project) { where.push(kind === "threads" ? "project_id=?" : "id=?"); args.push(project); }
      if (times.from !== null) { where.push("COALESCE(last_ms,0)>=?"); args.push(times.from); }
      if (times.to !== null) { where.push("COALESCE(last_ms,0)<=?"); args.push(times.to); }
      const pos = cursor[kind];
      if (pos) { where.push("(COALESCE(last_ms,0)<? OR (COALESCE(last_ms,0)=? AND id<?))"); args.push(pos[0],pos[0],pos[1]); }
      const select = decisions ? `${projectDecisionHits}
        SELECT threads.*, (SELECT CASE WHEN kind='rejected' THEN '[rejected] ' || text ELSE text END
          FROM decision_hits WHERE thread_id=threads.id
          ORDER BY julianday(valid_at) DESC,id DESC LIMIT 1) AS decision` : "SELECT *";
      const rows = this.hub.db.prepare(`${select} FROM ${kind} WHERE ${where.join(" AND ")} ORDER BY COALESCE(last_ms,0) DESC,id DESC LIMIT ?`).all(...args,limit+1) as Item[];
      more ||= rows.length > limit;
      for (const row of rows.slice(0,limit)) {
        const title = kind === "threads" ? row.title : row.name;
        // Thread hits keep the latest three open facts (2026-11-18 rule); everything else stays one line.
        const open = kind === "threads" ? this.openFacts(row.id, 3) : [];
        const snippets = [row.decision, row.brief, ...open]
          .filter((text): text is string => typeof text === "string" && !!text.trim());
        const snippet = snippets.find(text => terms.some(term => text.toLowerCase().includes(term.toLowerCase()))) ?? snippets[0];
        const start = row.first_ms ?? row.last_ms;
        candidates.push({ kind, ms: row.last_ms ?? 0, id: row.id, item: {
          id: row.id, title: clip(title, 120), source: kind === "threads" ? "thread" : "project",
          t_start: start == null ? undefined : toLocalIso(start), t_end: row.last_ms == null ? undefined : toLocalIso(row.last_ms),
          snippet: snippet === undefined ? undefined : clip(line(snippet), 120),
          ...(open.length && { open: open.map(text => clip(line(text), 60)) }),
        } });
      }
    }
    // 线程和项目（整理好的摘要）排在原始记录前面，各自按时间倒序；用户 2026-11-12 确认：
    // 按时间混排时，搜关键词的第一页常被几分钟前的屏幕记录占满，相关线程被挤到后面几页。
    const rank = { threads: 0, projects: 1, records: 2 } as const;
    candidates.sort((a,b) => rank[a.kind]-rank[b.kind] || (a.kind === "records" && b.kind === "records" ? recordTier(a.item.source)-recordTier(b.item.source) : 0) || b.ms-a.ms || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const page = candidates.slice(0,limit), result: Record<keyof SearchCursor, Item[]> = { threads: [],projects: [],records: [] };
    let notice = this.notice;
    // A withheld digest is not a hit. Project detail can still expose facts
    // verified individually. Don't offer a wider read under a date or source filter.
    const projectDetail = project && firstWithKeywords && !source && !device && !media && times.from === null && times.to === null
      && /^[\w-]{1,128}$/.test(project)
      ? `For missing goals, open the project's earlier decisions with get ${JSON.stringify({ id: project, level: "detail" })} before retrying.`
      : null;
    if (!candidates.length) {
      const hasRecords = this.hub.db.prepare(`SELECT 1 FROM records r WHERE ${publicRecord} LIMIT 1`).get();
      notice = hasRecords
        ? `Tacit has saved records. This search returned no matches. ${projectDetail ?? "Try a shorter term or a known date within the requested scope."}`
        : "Tacit has no saved records yet. Open Tacit, start recording, and retry after a record has been saved.";
    } else if (projectDetail && page[0]?.kind === "projects") notice += " " + projectDetail;
    if (project) notice = `${notice} ${PROJECT_SCOPE} If a choice hinges on a missing fact, ask for it before recommending either option.`;
    let taken = 0;
    for (const entry of page) {
      const next = { ...cursor };
      if (entry.kind === "records") next.records = [recordTier(entry.item.source), entry.ms, entry.id];
      else next[entry.kind] = [entry.ms,entry.id];
      result[entry.kind].push(entry.item);
      const nextCursor = more || taken + 1 < candidates.length ? encode(next) : null;
      const fits = () => fitsResponse({ notice, ...result, next_cursor: nextCursor });
      if (!fits()) {
        if (taken) { result[entry.kind].pop(); break; }
        fitItem(entry.item, fits);
      }
      taken++;
      cursor = next;
    }
    const value: typeof result & { notice: string; next_cursor: string | null; approximate_records?: Item[]; hint?: string } = {
      notice, ...result, next_cursor: more || taken < candidates.length ? encode(cursor) : null,
    };
    const ids = page.slice(0, taken).map(entry => entry.id);
    const recordIds = result.records.map(r => sourceVersionId(r.id)!);
    if (firstWithKeywords && records.records.length < 3) {
      const matches = selectApproximateRecordMatches(this.hub, rp, recordOptions, records.records.map(row => row.id!));
      const approximate_records: Item[] = [];
      const hint = "These approximate results use relaxed matching; verify the original with get before relying on them.";
      for (const match of matches) {
        const record = this.hub.stored(match.id);
        if (!record) continue;
        const { id, match_mode, matched_terms, missing_terms } = match;
        const item = { ...this.versionHit(record, approximateRecordExcerpt(this.hub, match, record.title, record.body, "public")),
          match_mode, matched_terms, missing_terms };
        approximate_records.push(item);
        if (!fitsResponse({ ...value, approximate_records, hint })) { approximate_records.pop(); continue; }
        ids.push(id);
        recordIds.push(id);
      }
      if (approximate_records.length) Object.assign(value, { approximate_records, hint });
    }
    // Named participant hits point to the current transcript revision, not the root used for pagination.
    const versions = versionReferences(this.hub.db, recordIds);
    return { value, ids, versions: [...versions.values()], project };
  }

  private timeline(params: URLSearchParams, remote: string | null, focus = true): ReadResult {
    const notice = this.notice, times = range(params), limit = limitOf(params);
    const source = optionalFilter(params, "source"), device = optionalFilter(params, "device");
    const family = recordDeviceFamily(device);
    const matchDevice = family && new RegExp(`^${family.glob}$`);
    const cursor = params.has("cursor") ? decode(params.get("cursor")!, true) : null;
    if (params.has("cursor") && (!Array.isArray(cursor) || cursor.length !== 2 ||
        typeof cursor[0] !== "string" || localDayStart(cursor[0]) === null || !position(cursor[1]))) {
      throw new InputError("cursor 无效");
    }
    const after = cursor as TimelineCursor | null;
    const days: { date: string; summary?: string; segments: ReturnType<typeof timelineSegment>[] }[] = [];
    const value = { notice, days, next_cursor: null as string | null };
    const project = this.scopedProject(params, remote);
    if (project === null) return { value: { ...value, notice: NO_PROJECT }, ids: [] };
    if (project) value.notice = `${notice} ${PROJECT_SCOPE}`;
    const now = Date.now(), restricted = project || source || device;
    const linked = project && !this.hub.frozen ? this.hub.db.prepare(
      "SELECT 1 FROM media_links WHERE media_id=? AND relation='project' AND target=?") : null;
    const ids: string[] = [];
    const before = after ? localDayStartAt(localDayStart(after[0])!, 1) - 1 : times.to;
    const upper = before !== null ? Math.min(before, times.to ?? before) : null;
    let taken = 0, previous: TimelineCursor | null = null;
    for (const date of timelineDayDates(this.hub, times.from, upper, now)) {
      if (date === after?.[0] && after[1] === null) continue;
      const row = this.dayView(date, { historicalDrafts: true, now, focus });
      if (!row) continue;
      const items = ([...(row.detail?.items ?? []), ...(row.drafts ?? [])] as (ReviewItem | DraftItem)[])
        .filter(item => {
          const start = Date.parse(item.t_start);
          return Number.isFinite(start) && (times.from === null || start >= times.from) && (times.to === null || start <= times.to) &&
            (!project || item.project_id === project || item.sources?.includes(MEDIA_SOURCE) && linked?.get(item.id, project)) &&
            (!source || item.sources?.includes(source)) &&
            (!device || item.devices?.some(id => id === device || matchDevice?.test(id)));
        })
        .sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start) || a.id.localeCompare(b.id));
      const start = localDayStart(date)!;
      const partialDay = (times.from !== null && times.from > start) ||
        (times.to !== null && times.to < localDayStartAt(start, 1) - 1);
      // A segment may have drawn on records outside the requested hours even when it starts inside them.
      const heading = partialDay ? undefined : restricted
        ? overviewFromDayItems(items.filter((item): item is ReviewItem => !("excerpt" in item)),
          localDayBounds(start), readGeneral(this.hub).language)
        : row.detail?.summary ?? row.brief;
      const summary = date !== after?.[0] && typeof heading === "string" && heading ? clip(heading, 1200) : undefined;
      const afterPosition = date === after?.[0] ? after[1] : null;
      const page = afterPosition ? items.filter(item => {
        const start = Date.parse(item.t_start);
        return start < afterPosition[0] || start === afterPosition[0] && item.id.localeCompare(afterPosition[1]) > 0;
      }) : items;
      if (!page.length && !summary) continue;
      const day: typeof days[number] = { date, summary, segments: [] };
      days.push(day);
      for (const item of page.length ? page : [null]) {
        const segment = item && timelineSegment(date, item);
        if (segment) day.segments.push(segment);
        const next: TimelineCursor = [date, item ? [Date.parse(item.t_start), item.id] : null];
        if (taken >= limit || !fitsResponse({ ...value, next_cursor: encode(next) })) {
          if (segment) day.segments.pop();
          if (!day.segments.length) days.pop();
          value.next_cursor = encode(previous);
          return { value, ids, project };
        }
        taken++;
        previous = next;
        ids.push(segment?.id ?? date);
      }
    }
    return { value, ids, project };
  }

  /** 问问复用 MCP search / timeline 的同一套查找；不在这里记审计，问问只把实际送给模型的记录记进审计。 */
  askRead(kind: "search" | "timeline", params: URLSearchParams): ReadResult {
    return this.hub.db.transaction(() => kind === "search" ? this.search(params, null, true) : this.timeline(params, null, false))();
  }

  async handle(kind: string, params: URLSearchParams): Promise<Response> {
    const result = this.read(kind, params);
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { "Content-Type": "application/json" } });
  }

  /** Who is asking, and the short parameters kept in the audit row. */
  caller(params: URLSearchParams, device?: string, keys = ["cwd","session"]) {
    const tool = required(params,"tool",32);
    if (/\s/.test(tool)) throw new InputError("tool 无效");
    const args: Item = device ? { agent_device: device } : {};
    if (this.mcpConnection) args.mcp_connection = this.mcpConnection;
    for (const key of keys) if (params.has(key)) {
      if (params.get(key)!.length > (key === "cwd" || key === "cursor" ? 4096 : 128)) throw new InputError(`${key} 过长`);
      const value = params.get(key)!;
      args[key] = this.mcpConnection ? redactString(value).text : value;
    }
    return { tool, args };
  }

  read(kind: string, params: URLSearchParams, device?: string, options?: { cache: boolean; remote: string | null }) {
    // 审计不复制响应内容。检索词脱敏后截断保存，删除任一原始记录时清空、7 天后过期（见 runtime-log）。
    const { tool, args } = this.caller(params, device, ["cwd","session","event","id","version_id","level","from","to","source","device","media","limit","cursor"]);
    const q = params.get("q");
    if (kind === "search" && q !== null) {
      args.q_length = q.length;
      args.q = Array.from(redactString(q.trim()).text).slice(0, QUERY_AUDIT_CHARS).join("");
    }
    const scoped = (kind === "search" || kind === "timeline" || kind === "tasks") && scopesQuery(params);
    if (!scoped && kind !== "context" && typeof args.cwd === "string" && clientPathPlatform(args.cwd)) {
      try { const project = this.projectAt(args.cwd); if (project) args.project = project.id; } catch { /* 项目只是统计口径，查不到不影响读取 */ }
    }
    const remote = options?.remote ?? params.get("remote");
    let value: unknown, ids: string[] = [], status = 200;
    let versions: VersionReference[] | undefined;
    const auditId = ulid(), revision = contentRevision(this.hub);
    const operation = new OperationLog(this.hub).start("agent.read", { kind,tool }, { device,component:"agent",link:{type:"agent_read",id:auditId} });
    try {
      const result: ReadResult = this.hub.db.transaction(() => kind === "context" ? this.context(params, options?.cache ?? false, options?.remote ?? null) : kind === "now" ? this.now() : kind === "status" ? { value: agentStatus(this.hub), ids: [] } : kind === "get" ? this.get(params, device) : kind === "search" ? this.search(params, remote) : kind === "timeline" ? this.timeline(params, remote) : kind === "tasks" ? this.tasks(params, remote) : { value: { error: "接口不存在" },ids: [],status: 404 })();
      value = result.value; ids = result.ids; status = result.status ?? 200; versions = result.versions;
      if (scoped) {
        if (result.project) args.project = result.project;
        else delete args.project;
      }
    } catch (error) {
      if (error instanceof InputError) { operation.fail(error); throw error; }
      if (!isDatabaseBusy(error)) logFailure("agent.storage", error);
      value = { error: isDatabaseBusy(error) ? "数据库忙，稍后再试" : "存储操作失败" }; status = isDatabaseBusy(error) ? 503 : 500;
    }
    const json = JSON.stringify(value);
    if (status === 200 && kind === "get") args.target_kind = (value as Item).kind;
    // Raw results (strict, then approximate) follow the summary IDs in search audit. The count is
    // strict matches only, so a page that found nothing but approximate rows still reads as a miss.
    if (status === 200 && kind === "search") {
      const output = value as Item, approximate: Item[] = output.approximate_records ?? [];
      args.record_result_count = output.records.length;
      if (approximate.length) args.approximate_result_ids = ids.slice(-approximate.length);
      if ((value as Item).next_cursor) args.has_more = true;
    }
    if (kind === "context" && status === 200) {
      const { project_id } = value as { project_id: string | null };
      if (project_id) args.project = project_id;
      const timeout = this.hub.db.pragma("busy_timeout", { simple: true }) as number;
      try {
        this.hub.db.pragma("busy_timeout=0");
        new RuntimeLog(this.hub).context(auditId,(value as { text: string }).text,ids,revision,operation);
        args.snapshot_state = "available";
      } catch { args.snapshot_state = "unavailable"; }
      finally { this.hub.db.pragma(`busy_timeout=${timeout}`); }
    }
    if (status === 200) {
      const output = value as Item;
      if (ids.length && (kind === "get" || kind === "search")) args.versioned_results = true;
      const raw = versions ?? (kind === "get" && output.kind === "record" ? [output.item as VersionReference] : []);
      if (raw.length) args.result_versions = raw.map(r => ({ result_id: r.record_id, version_id: r.version_id, content_hash: r.content_hash }));
    }
    args.response_tokens_est = estimateTokens(json);
    const row: AgentAuditRow = [auditId,new Date().toISOString(),tool,kind,JSON.stringify(args),JSON.stringify(ids),Buffer.byteLength(json),Number(status < 400)];
    // 设备请求已持有写事务，审计随 nonce 一起提交。
    if (device) insertAgentAudit(this.hub).run(...row);
    else enqueueAgentAudit(this.hub, row);
    operation.finish(status < 400 ? "succeeded" : "failed", {status_code:status, record_count:ids.length, error_code:status >= 400 ? httpError(status) : undefined});
    return { status, body: value as object };
  }

  /**
   * Agent 追加一条 History。只追加：同一外部条目内容不变返回 unchanged，变了挂一条修正；
   * 用户删过的条目（有墓碑）不再写入。密钥拦截由 ingest 完成，这里只用同一规则算比较用的内容。
   */
  append(params: URLSearchParams, raw: unknown): Response {
    const result = this.appendResult(params, raw);
    return new Response(JSON.stringify(result.body), { status: result.status, headers: { "Content-Type": "application/json" } });
  }

  appendResult(params: URLSearchParams, raw: unknown, device?: string) {
    const tool = required(params,"tool",32);
    if (/\s/.test(tool)) throw new InputError("tool 无效");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InputError("请求体必须是对象");
    const input = raw as Item;
    for (const key of Object.keys(input)) if (!["title","body","source_ref","occurred_at","url","project","tags","sensitivity"].includes(key)) throw new InputError(`不支持的字段 ${key}`);
    const text = (key: string, max: number, optional = true) => {
      const value = input[key];
      if (value === undefined && optional) return undefined;
      if (typeof value !== "string" || value.length > max || key !== "body" && (!value.trim() || /[\x00-\x1f\x7f]/.test(value))) throw new InputError(`${key} 无效`);
      return key === "body" ? value : value.trim();
    };
    const title = text("title",200,false)!, body = text("body",200000,false)!;
    const ref = text("source_ref",400), url = text("url",2048), project = text("project",200);
    const occurred = text("occurred_at",64);
    if (occurred !== undefined && (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(occurred) || !Number.isFinite(Date.parse(occurred)))) throw new InputError("occurred_at 必须是带时区的 RFC 3339 时间");
    const tags = input.tags;
    if (tags !== undefined && (!Array.isArray(tags) || tags.length > 20 || !tags.every(t => typeof t === "string" && t.trim() && t.length <= 50 && !/[\x00-\x1f\x7f]/.test(t)))) throw new InputError("tags 无效");
    const sensitivity = input.sensitivity ?? "normal";
    if (!["normal","private"].includes(sensitivity)) throw new InputError("sensitivity 无效");
    // 比较用脱敏后的内容，和库里存的一致；哈希只用来在没有外部标识时当去重键。
    const clean = { title: redactString(title).text, body: redactString(body).text };
    const sourceRef = ref ?? `sha256:${createHash("sha256").update(JSON.stringify([clean.title,clean.body])).digest("hex")}`;
    const link = url ?? (ref && /^https?:\/\//i.test(ref) ? ref : undefined);
    const extra: Item = { ...(project ? { project } : {}), ...(tags?.length ? { tags: (tags as string[]).map(t => t.trim()).join(", ") } : {}) };
    const context = { app: tool, ...(link ? { url: link } : {}), ...(Object.keys(extra).length ? { extra } : {}) };
    // 审计只记结果和长度，不存标题、正文和外部标识，记录真删后审计里不残留内容。
    const args: Item = { ...(device ? { agent_device: device } : {}), title_length: title.length, body_length: body.length, has_ref: ref !== undefined };
    const auditId = ulid();
    const operation = new OperationLog(this.hub).start("agent.append", {tool}, {device, component:"agent", link:{type:"agent_read", id:auditId}});
    let value: Item, ids: string[] = [], status = 200;
    try {
      value = receiptTransaction(this.hub.db, () => {
        const perform = (): Item => {
        const ingest = (record: RecordV1) => {
          const result = this.hub.ingest([record]);
          if (result.rejected.length) throw new InputError(result.rejected[0]!.errors.join("；"));
          const stored = this.hub.db.prepare("SELECT redactions FROM records WHERE id=?").get(record.id) as { redactions: number } | undefined;
          if (!stored) throw new Error("写入未生效");
          return stored.redactions;
        };
        if (this.hub.db.prepare("SELECT 1 FROM tombstones WHERE source=? AND source_ref=?").get(AGENT_SOURCE,sourceRef))
          return { result: "deleted", message: "用户删除过这条内容，不再写入。" };
        const original = this.hub.db.prepare("SELECT id FROM records WHERE source=? AND source_ref=?").get(AGENT_SOURCE,sourceRef) as { id: string } | undefined;
        const now = toLocalIso(new Date());
        if (!original) {
          const id = ulid();
          const redactions = ingest({ id,schema: 1,device: device ?? LEGACY_AGENT_DEVICE,source: AGENT_SOURCE,source_ref: sourceRef,kind: "event",t_start: occurred ?? now,title,body,context,capture: { method: "manual" },sensitivity });
          ids = [id];
          return { result: "created", id, redactions };
        }
        // 和最新版本比：有修正时以最后一条修正为准（与网页、客户端显示一致）。
        const latest = this.hub.effective(original.id)!;
        if (latest.title === clean.title && latest.body === clean.body) {
          ids = [...new Set([original.id,latest.id])];
          return { result: "unchanged", id: original.id, latest_id: latest.id };
        }
        const id = ulid();
        const redactions = ingest({ id,schema: 1,device: device ?? LEGACY_AGENT_DEVICE,source: "manual.correction",kind: "event",t_start: now,title,body,corrects: original.id,context,capture: { method: "manual" },
          sensitivity: latest.sensitivity === "private" || sensitivity === "private" ? "private" : "normal" });
        ids = [original.id,id];
        return { result: "corrected", id: original.id, correction_id: id, redactions };
        };
        const result = perform();
        const auditArgs = { ...args, result: result.result ?? "error", ...(result.redactions ? { redactions: result.redactions } : {}) };
        // 追加与成功审计同一事务；不能出现内容已写入但没有审计的窗口。
        insertAgentAudit(this.hub)
          .run(auditId, new Date().toISOString(), tool, "append", JSON.stringify(auditArgs), JSON.stringify(ids), Buffer.byteLength(JSON.stringify(result)), 1);
        return result;
      }) as Item;
    } catch (error) {
      if (error instanceof InputError) {
        operation.fail(error);
        throw error;
      }
      if (!isDatabaseBusy(error)) logFailure("agent.storage", error);
      value = { error: isDatabaseBusy(error) ? "数据库忙，稍后再试" : "存储操作失败" }; status = isDatabaseBusy(error) ? 503 : 500;
    }
    args.result = value.result ?? "error";
    if (value.redactions) args.redactions = value.redactions;
    const json = JSON.stringify(value);
    if (status >= 400) {
      const row: AgentAuditRow = [auditId,new Date().toISOString(),tool,"append",JSON.stringify(args),"[]",Buffer.byteLength(json),0];
      if (device) insertAgentAudit(this.hub).run(...row);
      else enqueueAgentAudit(this.hub, row);
    }
    operation.finish(status < 400 ? "succeeded" : "failed", {status_code:status, record_count:ids.length, error_code:status >= 400 ? httpError(status) : undefined});
    return { status, body: value };
  }

  audit(params: URLSearchParams): { reads: Item[]; next_cursor: string | null } {
    flushAgentAudit(this.hub);
    const limit = limitOf(params), where: string[] = [], args: unknown[] = [];
    if (params.has("tool")) { where.push("tool=?"); args.push(required(params,"tool",32)); }
    if (params.has("cursor")) {
      const c = decode(params.get("cursor")!);
      if (!Array.isArray(c) || c.length !== 2 || typeof c[0] !== "string" || !Number.isFinite(Date.parse(c[0])) || typeof c[1] !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(c[1])) throw new InputError("cursor 无效");
      where.push("(at<? OR (at=? AND id<?))"); args.push(c[0],c[0],c[1]);
    }
    const rows = this.hub.db.prepare(`SELECT *, (SELECT l.trace_id FROM operation_links l JOIN operation_runs r USING(trace_id)
      WHERE l.entity_type='agent_read' AND l.entity_id=agent_reads.id AND r.started_ms>?) AS trace_id FROM agent_reads ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY at DESC,id DESC LIMIT ?`).all(Date.now()-retentionMs,...args,limit+1) as Item[];
    const page = rows.slice(0,limit), last = page.at(-1);
    const expiredBefore = auditQueryExpiry();
    const versionRows = page.length ? this.hub.db.prepare(`SELECT audit_id,result_id,version_id,content_hash FROM agent_read_versions
      WHERE audit_id IN (${page.map(() => "?").join(",")}) ORDER BY audit_id,result_id,version_id`).all(...page.map(row => row.id)) as (AgentAuditVersion & { audit_id: string })[] : [];
    const versionsByAudit = new Map<string, AgentAuditVersion[]>();
    for (const row of versionRows) {
      const list = versionsByAudit.get(row.audit_id) ?? [];
      list.push({ result_id: row.result_id, version_id: row.version_id, content_hash: row.content_hash });
      versionsByAudit.set(row.audit_id, list);
    }
    const reads = page.map(r => {
      const args = JSON.parse(r.args);
      delete args.versioned_results;
      if (r.kind === "search" && r.at <= expiredBefore) delete args.q;
      if (r.kind === "project_rename" && r.at <= expiredBefore) { delete args.before_name; delete args.after_name; }
      const versions = versionsByAudit.get(r.id);
      return { ...r, args, result_ids: JSON.parse(r.result_ids), ...(versions?.length ? { result_versions: versions } : {}) };
    });
    return { reads, next_cursor: rows.length > limit && last ? encode([last.at, last.id]) : null };
  }
}
