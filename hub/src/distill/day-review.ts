import { createHash } from "node:crypto";
import { newestCorrection, privateLineage, publicRecord } from "../record-catalog.ts";
import { toLocalIso } from "../../../packages/record/index.ts";
import { recordedAppName } from "../../../packages/record/recorded-app-name.ts";
import { chatApp, chatBodyKey, chatKey, isForwardImport, recordChat } from "../chat.ts";
import { chatAliases } from "../chat-aliases.ts";
import { CONVERSATION_GAP_MS, groupConversations, recordingScene } from "../conversations.ts";
import { shareTimelineConversation } from "../audio-match.ts";
import { readGeneral } from "../general-settings.ts";
import type { Lang } from "../../../packages/i18n/language.ts";
import { hasCjkLeakage, speechUnits, summaryLength } from "../i18n/units.ts";
import type { HubDB } from "../db.ts";
import { localDateString, localDayStartAt, type DayBounds } from "../local-date.ts";
import { unionSeconds, unionSpans } from "../durations.ts";
import { redactString } from "../redact.ts";
import { conflictsWithRelease, contradictsSession, dayDisplayName, leaksActivityKey, overstatesRecovery,
  readDayEvidence, releaseReceipt, sampleDayEvidence, sessionOpening, showTitleReferences,
  type DayReference, type UnnumberedEvidence } from "./day-evidence.ts";
import { sessionDialogue } from "./quotes.ts";
import { sessionProjectCheck } from "./session-project.ts";
import { agentSessionSql, AUDIO_SOURCES, SKELETON_SOURCES, WECHAT_SOURCES, audioDeviceGroup, isAgentSessionRecord, isWeChatSource, pluginSessionName, sourceList } from "../record-sources.ts";
import { excludedSession, notApprovalReviewSql, requestOnly } from "./session-purpose.ts";
import { frameKey } from "./frames.ts";
import { daySchema, fitSummary, MAX_DAY_SUMMARY_CHARS, MAX_REVIEW_CANDIDATES, MAX_REVIEW_SEGMENTS, summarySentences, type DayOutput } from "./prompts.ts";
import { DAY_DESCRIPTION_WORDS } from "./prompts/en.ts";
import { timelineApps, type TimelineApp } from "./timeline-apps.ts";
import { eligibleDistillRoot } from "./segment-exclusion.ts";
import type { ConversationReview, ConversationText } from "./conversation-review.ts";

const MINUTE = 60_000;
// 和 store.ts 撤下事项派生文字时写入的占位标题一致。
const WITHDRAWN_THREAD_TITLE = "正在重新整理";
const MISC_SECONDS = 5 * 60;
/** 停顿或被另一件事打断不到这么久，仍算同一段（2026-12-04 决定）。 */
const PAUSE = 10 * MINUTE;
/**
 * 断断续续的 AI 会话和聊天满 50 分钟后，到整点另起一段：再长，一两句话就说不清里面做了几件事。
 * 切点跟着钟面走，补进更早的记录时后面的段不用重做。录音按场算，不限。
 */
const pausesUntil = (start: number) => new Date(start + 50 * MINUTE - 1).setMinutes(60, 0, 0);
const EVIDENCE_WINDOW = 2 * MINUTE;
// 跨进窗口的记录最早从窗口前多久开始：录音、AI 会话批次都不超过 24 小时，留一倍余量；否则按结束时间找跨界记录要扫全部历史。
const LONGEST_RECORD = 48 * 60 * MINUTE;
export const reviewWindowFilter = `r.t_start_ms>=? AND r.t_start_ms<? AND (r.t_start_ms>=? OR julianday(r.t_end)>julianday(?))
  AND (r.source IN (${sourceList(SKELETON_SOURCES)},${sourceList(AUDIO_SOURCES)},${sourceList(WECHAT_SOURCES)},'manual.note')
    OR ${agentSessionSql("r")}
    OR (r.source NOT IN ('mac.shell','mac.git','mac.file','mac.clipboard','android.notification','manual.agent','manual.correction')
      AND json_type(r.context,'$.chat')='text' AND json_extract(r.context,'$.extra.from_me') IN (0,1)))`;
export const reviewWindowArgs = (start: number, end: number): [number, number, number, string] =>
  [start - LONGEST_RECORD, end, start, new Date(start).toISOString()];
const terse = (text: string, max: number) => Array.from(text.replace(/\s+/g, " ").trim()).slice(0, max).join("");
/** 标题放不下时截断并以“…”结尾。 */
const clipTitle = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim(), cut = terse(line, 60);
  return cut === line ? line : `${cut.trimEnd()}…`;
};

type ReviewRecord = DayReference & {
  start: number; end: number; lastActivity: number; key: string; thread: string | null; projectId: string | null; session: string | null; isSession: boolean;
  projectName: string | null; threadTitle?: string;
  related?: ReviewRecord[]; scene?: string; app: string | null; name?: string; chat: string | null; chatApp: string; device: string; evidence: UnnumberedEvidence[];
  /** Full effective batch, before excerpting. Used only to share limited candidate slots. */
  batchDigest?: string;
  /** Last input before reserving published records, even if that input isn't selected. */
  previousInput?: string;
  workspaceProject?: string | null;
  /** AI 会话批次里一句“我”都没有：是上一条输入那一轮的回复，不是自动续跑。 */
  replyOnly?: boolean;
  userAssigned?: boolean;
  /** 对照原文改过的首条输入，代替记录标题里的那一句。 */
  opening?: string;
  batch?: Span;
  audioClaims?: Span[];
  /** 用户在这场录音里说过话，不一定在这一条里：整场都算用户参与。 */
  userSpoke?: boolean;
  /** Listening to a substantive meeting deserves a separate row without claiming the user spoke. */
  meetingDiscussion?: boolean;
  /** 群聊消息。 */
  group?: boolean;
  /** 聊天消息前后不久用户也在这个聊天里说过话：对话还在继续，不只是收到。 */
  answered?: boolean;
  corrected?: boolean;
};
type Kind = "thread" | "speech" | "chat" | "session" | "misc";
type Span = [number, number];
type Activity = {
  key: string; kind: Kind; projectId: string | null;
  start: number; end: number; records: ReviewRecord[]; audioClaims?: Span[]; combinedAudio?: true;
};
type Piece = { activity: Activity; start: number; end: number };
/** One owner per input in a concurrent window. Keep the original key for
 * each window when two pieces are joined later. */
type PeerWindow = { owners: ReadonlyMap<ReviewRecord, string>; key: string };
type Candidate = Piece & { primary: ReviewRecord[]; seconds: number; spans: Span[]; peers?: ReadonlySet<PeerWindow> };
export interface ReviewItem {
  reading_group?: string;
  id: string; title: string; description: string; t_start: string; t_end: string;
  active_seconds: number; sources: string[]; evidence: DayReference[];
  active_intervals?: { start: string; end: string }[];
  apps: TimelineApp[]; record_ids: string[]; devices?: string[]; project_id: string | null;
  /** A single-conversation summary can have no whole sentence short enough for the segment. */
  conversation_summary?: true;
  quiet?: true;
  kind?: "focus";
}
type TimelineFields = "apps" | "record_ids" | "project_id";
export type StoredReviewItem = Omit<ReviewItem, TimelineFields> & Partial<Pick<ReviewItem, TimelineFields>>;
export type TimelineCorrection = { record_ids: string[]; description: string; revision?: number; t_start?: string; t_end?: string };
export type TimelineCorrections = Record<string, TimelineCorrection>;
export const timelineCorrectionKey = (date: string) => `timeline_corrections:${date}`;

export function isTimelineItem(item: StoredReviewItem): item is ReviewItem {
  return Array.isArray(item.record_ids);
}

export function applyTimelineCorrections(items: StoredReviewItem[], corrections: TimelineCorrections | null) {
  if (!corrections) return items;
  return items.map(item => {
    const correction = Object.hasOwn(corrections, item.id) ? corrections[item.id] : undefined;
    if (!correction || !isTimelineItem(item)) return item;
    const members = new Set(item.record_ids);
    // 新记录可并入原段。旧段被拆成别的活动时，不把原修正套到剩余的一部分。
    return correction.record_ids.every(id => members.has(id)) ? { ...item, description: correction.description } : item;
  });
}

export type DraftItem = Omit<ReviewItem, "description" | "evidence"> & { excerpt: string; description?: string; thread_id?: string; title_kind?: "conversation";
  /** 等那天写入整理结果，过了零点仍可显示。 */
  late?: true };
export interface ReviewDetail extends Partial<DayBounds> {
  summary: string | null;
  timeline: { start: string; end: string; text: string }[];
  items: ReviewItem[];
  cutoff: string;
  // 撤下含这些记录的派生文字，包括依据里没直接引用的记录。
  record_ids: string[];
  omitted_record_ids: string[];
  polished_segments?: PolishedSegment[];
  // 中枢内部的逐原文取材范围。界面在场时段和模型引用都不足以还原它。
  item_claims?: Record<string, RecordClaims>;
  overview_input?: string;
  overview_checked_ms?: number;
  overview_closed?: boolean;
  organize_boundaries?: number[];
  /** Rejected overview drafts for one input; a past day stops asking after MAX_POLISH_FAILURES. */
  overview_failure?: { input: string; count: number };
}

/** A whole-day heading is reusable only when its original interval is known. */
export function reviewWindowChanged(detail: Partial<ReviewDetail> | null, bounds: DayBounds): boolean {
  if (!detail) return false;
  return !detail.day_start || !detail.day_end || Date.parse(detail.day_start) !== Date.parse(bounds.day_start) ||
    Date.parse(detail.day_end) !== Date.parse(bounds.day_end);
}

/** A previous whole-day heading can no longer describe this window; reuse only its retained, polished rows. */
export function overviewFromDayItems(items: Pick<ReviewItem, "id" | "t_start" | "title" | "description" | "quiet" | "kind">[],
  bounds: DayBounds, lang: Lang): string | null {
  const start = Date.parse(bounds.day_start), end = Date.parse(bounds.day_end);
  const sorted = items.filter(item => {
    const at = Date.parse(item.t_start);
    return !item.quiet && item.kind !== "focus" && at >= start && at < end;
  }).sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start) || a.id.localeCompare(b.id));
  return overviewOrDetails(sorted, lang);
}

/** A verbatim activity title is not a whole-day overview, whether returned
 * by the model or saved by an older close under a valid input hash. */
export function overviewOrDetails(items: Pick<ReviewItem, "title" | "description">[], lang: Lang, heading?: string) {
  if (heading && !items.some(item => item.title === heading)) return heading;
  const facts = items.flatMap(item => [item.title, item.description]);
  const sentences = new Set<string>();
  for (const item of items) {
    const text = firstSentence(item.description || item.title).trim();
    if (conflictsWithRelease(facts, text)) continue;
    if (text) sentences.add(/[。！？.!?]$/u.test(text) ? text : text + (lang === "zh" ? "。" : "."));
    if (sentences.size === 4) break;
  }
  return fitSummary([...sentences].join(lang === "zh" ? "" : " "), lang) || null;
}

export type PolishedSegment = {
  id: string; anchor: string; start: number; end: number;
  record_ids: string[]; dependencies: string[]; model_dependencies?: string[]; pending?: true;
  /** Which activity (app, chat or session) the rows were grouped under, hashed: a renamed chat is written again. */
  activity?: string;
  outcome?: "polished" | "omitted";
  omission_reason?: "request_only" | "empty";
  failure?: { reason: PolishFailure; count: number };
  waiting_for_summary?: true;
  conversation_summary?: { id: string; version: string };
  /** The displayed item that covers this checkpoint after the final local merge. */
  item_id?: string;
};

function activeIntervals(spans: Span[]) {
  return unionSpans(spans).map(([start, end]) => ({
    start: new Date(start).toISOString(), end: new Date(end).toISOString(),
  }));
}

// 采集成功不等于有值得阅读的内容。旧回顾在读取时也使用同一个筛选规则。
const CAPTURE_ONLY = new Set([
  "有 Codex 会话记录", "有 Claude Code 会话记录", "有浏览记录", "有前台窗口记录",
  "有应用使用记录", "有录音记录", "写了一条记录", "有聊天消息",
]);
export function isReadableReviewItem(item: { title?: unknown; description?: unknown; conversation_summary?: true }) {
  if (typeof item.title !== "string" || typeof item.description !== "string") return false;
  const text = item.description.trim().replace(/[。.!！]+$/u, "");
  return !!item.title.trim() && (item.conversation_summary === true || !!text && !CAPTURE_ONLY.has(text));
}

const reviewMembership = (item: ReviewItem) => [...new Set([...(item.record_ids ?? []), ...item.evidence.map(ref => ref.id)])];

// Published text can depend on more than its displayed citations, including
// other segments in the same model call. Older checkpoints lack per-call IDs.
function reviewInputs(item: StoredReviewItem, detail: Partial<ReviewDetail> | null) {
  const parts = detail?.polished_segments?.filter(entry => (entry.item_id ?? entry.id) === item.id);
  const deps = parts?.length && parts.every(part => part.model_dependencies)
    ? parts.flatMap(part => part.model_dependencies!)
    : detail?.polished_segments?.flatMap(entry => entry.dependencies) ?? detail?.record_ids ?? [];
  return { pending: parts?.some(part => part.pending),
    ids: new Set([...(item.record_ids ?? []), ...item.evidence.map(ref => ref.id), ...deps]) };
}

export function canShareTimelineItem(item: StoredReviewItem, detail: Partial<ReviewDetail> | null,
  isPublic: (id: string) => boolean) {
  if (!item.evidence?.length || !isReadableReviewItem(item)) return false;
  const inputs = reviewInputs(item, detail);
  return !inputs.pending && [...inputs.ids].every(isPublic);
}

const published = (detail: Partial<ReviewDetail> | null, corrections: TimelineCorrections | null) => {
  const items = detail?.items ?? [], adjusted = applyTimelineCorrections(items, corrections);
  return items.filter((item, i) => isReadableReviewItem(adjusted[i]!) && Array.isArray(item.evidence) && item.evidence.length);
};
type RecordClaims = Record<string, Span[]>;
type ReviewOwnership = ReadonlyMap<string, Span[]>;
type ClaimRecord = { id: string; source: string; source_ref: string | null; device: string; t_start_ms: number; t_end: string | null; is_session: number; reply_only: number };
const itemClaimKey = (item: Pick<ReviewItem, "id" | "t_start">) => JSON.stringify([item.id, Date.parse(item.t_start)]);
const recordEnd = (record: Pick<ClaimRecord, "t_start_ms" | "t_end">) =>
  Math.max(record.t_start_ms, Date.parse(record.t_end ?? "") || record.t_start_ms);
// 区间右边界不含在内，AI 批次的末条消息可以正好落在原记录的结束时刻。
const batchClaim = (record: Pick<ClaimRecord, "t_start_ms" | "t_end">): Span => [record.t_start_ms, recordEnd(record) + 1];
const sessionKey = (source: string, ref: string | null) =>
  ref ? JSON.stringify([source, ref.split("#", 1)[0]]) : null;
const turnKey = (r: ReviewRecord) => JSON.stringify([r.device, r.session]);

/** Keep ownership only for rows that are still published. Older rows keep using their stored intervals. */
export function copyItemClaims(detail: Partial<ReviewDetail> | null, items: ReviewItem[]) {
  return Object.fromEntries(items.flatMap(item => {
    const key = itemClaimKey(item), claims = detail?.item_claims?.[key];
    return claims ? [[key, claims] as const] : [];
  }));
}

function legacyClaims(item: ReviewItem, members: ClaimRecord[], anchorId: string): RecordClaims {
  const from = Date.parse(item.t_start), to = Date.parse(item.t_end);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to) return {};
  const active: Span[] = item.active_intervals?.length
    ? item.active_intervals.map(({ start, end }) => [Date.parse(start), Date.parse(end)]) : [[from, to]];
  const anchor = members.find(row => row.id === anchorId || `${row.id}:${from}` === anchorId);
  const session = anchor?.is_session && sessionKey(anchor.source, anchor.source_ref);
  const cited = new Set(item.evidence.map(ref => ref.id));
  const claims: RecordClaims = {};
  for (const record of members) {
    const begin = record.t_start_ms, finish = recordEnd(record);
    if (record.is_session) {
      // The old format did not distinguish primary material from accompanying records.
      // The anchor and its own session can still identify full batches and attached replies.
      if (record === anchor || session && record.device === anchor?.device && session === sessionKey(record.source, record.source_ref) &&
        (begin === from || begin < to && finish > from || record.reply_only && begin >= from)) claims[record.id] = [batchClaim(record)];
      continue;
    }
    if (AUDIO_SOURCES.has(record.source) && record !== anchor &&
      !(anchor?.source === record.source && anchor.device === record.device) && !cited.has(record.id)) continue;
    const spans: Span[] = active.flatMap(([a, b]): Span[] => {
      const start = Math.max(a, begin), end = Math.min(b, finish);
      return start < end || start === end && (begin === finish || a === b) ? [[start, end]] : [];
    });
    if (spans.length) claims[record.id] = spans;
  }
  return claims;
}

/** Look up candidate owners via the time and evidence indexes. The index also contains
 * omissions and prompt dependencies, so only the public, displayed item can claim a span. */
export function reviewAttribution(hub: HubDB, date: string, start: number, end: number,
  previous: Partial<ReviewDetail> | null = null, dayEnd = localDayStartAt(start, 1), edits?: TimelineCorrections) {
  const owners = hub.db.prepare<[number, number, number, string, string], { detail: string; corrections: string | null; records: string }>(`
    SELECT d.detail, state.v AS corrections, owners.records FROM (
      SELECT refs.owner_id, json_group_array(r.id) AS records FROM records r
      CROSS JOIN derived_record_refs refs ON refs.record_id=r.id AND refs.kind='day'
      WHERE ${reviewWindowFilter} AND ${eligibleDistillRoot} AND refs.owner_id<>?
      GROUP BY refs.owner_id
    ) owners CROSS JOIN days d ON d.date=owners.owner_id
    LEFT JOIN distill_state state ON state.k='${timelineCorrectionKey("")}'||d.date
    ORDER BY d.date
  `).all(...reviewWindowArgs(start, end), date);
  const state = previous && !edits && hub.db.prepare<[string], { v: string }>("SELECT v FROM distill_state WHERE k=?").get(timelineCorrectionKey(date));
  const candidates = (detail: Partial<ReviewDetail> | null, corrections: TimelineCorrections | null, matches?: Set<string>) =>
    published(detail, corrections).flatMap(item => {
      const members = reviewMembership(item);
      if (matches && !members.some(id => matches.has(id))) return [];
      const claims = detail?.item_claims?.[itemClaimKey(item)];
      const anchor = claims ? item.id :
        detail?.polished_segments?.find(segment => segment.id === item.id && segment.start === Date.parse(item.t_start))?.anchor ?? item.id;
      const edit = corrections?.[item.id];
      const edited = !!edit && edit.record_ids.every(id => item.record_ids?.includes(id));
      return [{ item, members, claims, matches, anchor, edited, inputs: reviewInputs(item, detail) }];
    });
  const foreign = owners.flatMap(row => candidates(JSON.parse(row.detail), row.corrections ? JSON.parse(row.corrections) : null, new Set(JSON.parse(row.records))));
  const own = candidates(previous, edits ?? (state ? JSON.parse(state.v) : null));
  const all = [...foreign, ...own];
  const ids = [...new Set(all.flatMap(row => [...row.inputs.ids]))];
  const legacyIds = [...new Set(all.flatMap(row => row.claims ? [] : row.members))];
  const records = new Map(ids.length ? hub.db.prepare<[string, string], ClaimRecord>(`
    SELECT r.id,r.source,r.source_ref,r.device,r.t_start_ms,r.t_end,
      ${agentSessionSql("r")} AS is_session,
      CASE WHEN ${agentSessionSql("r")} AND r.id IN (SELECT value FROM json_each(?))
        THEN substr(r.body,1,4)<>'[我] ' AND instr(r.body,char(10)||'[我] ')=0 ELSE 0 END AS reply_only
    FROM json_each(?) ids CROSS JOIN records r ON r.id=ids.value WHERE ${publicRecord} AND ${eligibleDistillRoot} AND ${notApprovalReviewSql}
  `).all(JSON.stringify(legacyIds), JSON.stringify(ids)).map(record => [record.id, record]) : []);
  const claimsFor = ({ item, members, claims, anchor, inputs }: typeof all[number]) => {
    if (inputs.pending || ![...inputs.ids].every(id => records.has(id))) return null;
    if (!claims) return legacyClaims(item, members.map(id => records.get(id)!), anchor);
    // A new attachment or stale metadata cannot grant ownership of a different record.
    return Object.fromEntries(members.flatMap(id => claims[id] ? [[id, claims[id]] as const] : []));
  };
  const ownership = new Map<string, Span[]>();
  const add = (claims: RecordClaims, matches?: ReadonlySet<string>) => {
    for (const [id, spans] of Object.entries(claims)) {
      if (!matches || matches.has(id)) ownership.set(id, [...ownership.get(id) ?? [], ...spans]);
    }
  };
  for (const row of foreign) {
    const claims = claimsFor(row);
    if (claims) add(claims, row.matches);
  }
  const previousStart = Date.parse(previous?.day_start ?? ""), previousEnd = Date.parse(previous?.day_end ?? "");
  const outside = (from: number, to: number) =>
    from < start || from >= dayEnd || to > dayEnd ||
    from < previousStart || from >= previousEnd || to > previousEnd;
  const reusable = new Map<string, { item: ReviewItem; claims: RecordClaims; edited: boolean; session?: string; device?: string }>();
  const withdrawn = new Set<string>();
  const retained = own.flatMap(row => {
    const claims = claimsFor(row);
    if (!claims) { withdrawn.add(row.item.id); return []; }
    const { item } = row;
    // A moved window or a recording shared with another day must keep each published
    // fragment intact. The remaining ranges can still make new segments.
    if (outside(Date.parse(item.t_start), Date.parse(item.t_end)) ||
      Object.entries(claims).some(([id, spans]) => spans.some(([from, to]) => outside(from, to) ||
        AUDIO_SOURCES.has(records.get(id)!.source) && ownership.get(id)?.some(([a, b]) => a < b && (b <= from || a >= to))))) {
      return [{ item, claims }];
    }
    // Only recorded primary claims establish a continuation. The older
    // membership lists also include unrelated, concurrent activities.
    const primary = row.claims ? Object.keys(claims).map(id => records.get(id)!) : [];
    const first = primary[0];
    const session = first?.is_session && sessionKey(first.source, first.source_ref);
    const single = session && primary.every(r => r.device === first.device && r.is_session &&
      sessionKey(r.source, r.source_ref) === session);
    reusable.set(item.id, { item, claims, edited: row.edited, ...(single ? { session, device: first.device } : {}) });
    return [];
  });
  for (const row of retained) add(row.claims);
  return { retained: retained.map(row => row.item), ownership, reusable, withdrawn };
}

const claimedPoint = (at: number, [from, to]: Span) => from === to ? at === from : from <= at && at < to;

function unclaimedSpans(start: number, end: number, claims: Span[]): Span[] {
  if (start === end) return claims.some(([from, to]) => from <= start && start <= to) ? [] : [[start, end]];
  let spans: Span[] = [[start, end]];
  for (const [from, to] of claims) {
    if (from === to) continue;
    spans = spans.flatMap(([a, b]): Span[] => {
      if (to <= a || from >= b) return [[a, b]];
      return [...(from > a ? [[a, from] as Span] : []), ...(to < b ? [[to, b] as Span] : [])];
    });
  }
  return spans;
}

type DraftWindow = { from?: number; cutoff?: number; covered: ReadonlySet<string>; includeRelated?: boolean; only?: string[]; excludeIgnored?: boolean };

// Keep the parsed material only for the duration of one plan. Reserving the
// original ranges can require another cut, never another read of the day.
function readWindow(hub: HubDB, start: number, end: number, lang: Lang, initial: ReviewOwnership, draft?: DraftWindow, purpose: "model" | "draft" = "model") {
  type RawRow = {
    id: string; source: string; source_ref: string | null; title: string; effective_title: string; t_start: string; t_start_ms: number; t_end: string | null;
    context: string | null; key: string | null; thread_id: string | null; assignment: string | null; thread_title: string | null; project_id: string | null; project_name: string | null; device: string;
    body: string | null; corrected: number;
  };
  const cutoff = draft?.cutoff;
  const only = draft?.only && [JSON.stringify(draft.only)];
  const queryStart = Math.max(start, draft?.from ?? start, cutoff ?? start);
  const rows = hub.db.prepare<unknown[], RawRow>(`SELECT r.id,r.source,r.source_ref,r.title,COALESCE(c.title,r.title) AS effective_title,r.t_start,r.t_start_ms,r.t_end,r.context,r.device,f.key,a.thread_id,a.method AS assignment,t.title AS thread_title,t.project_id,p.name AS project_name,
    CASE WHEN r.source IN (${sourceList(SKELETON_SOURCES)}) THEN NULL ELSE COALESCE(c.body,r.body) END AS body,
    c.id IS NOT NULL AS corrected
    FROM records r
    LEFT JOIN frame_records fr ON fr.record_id=r.id LEFT JOIN frames f ON f.id=fr.frame_id
    LEFT JOIN assignments a ON a.frame_id=f.id LEFT JOIN threads t ON t.id=a.thread_id
    LEFT JOIN projects p ON p.id=t.project_id
    LEFT JOIN records c ON c.id=${newestCorrection("r.id")}
    WHERE ${reviewWindowFilter}
      AND r.sensitivity<>'private' AND NOT ${privateLineage('c.id')} AND ${eligibleDistillRoot} AND ${notApprovalReviewSql}
      ${draft?.excludeIgnored ? "AND COALESCE(f.status,'')<>'ignored'" : ""}
      ${only ? "AND r.id IN (SELECT value FROM json_each(?))" : ""}
    ORDER BY r.t_start_ms,r.id`);
  // Repeated labels share one redaction within this read. Never cache bodies,
  // excerpts, or results across reads.
  const labels = new Map<string, string>();
  const label = (text: string) => {
    if (!text) return "";
    let value = labels.get(text);
    if (value === undefined) labels.set(text, value = redactString(text).text);
    return value;
  };
  const material: { record: ReviewRecord; copyKey?: string; readChat?: string }[] = [];
  // Identical fork batches share the redaction and excerpt work in this
  // window. Every occurrence still gets its own record ids and citations.
  const forkBatches = new Map<string, UnnumberedEvidence[]>();
  const excluded = new Set<string>();
  const sessions = new Map<string, string>();
  const { conflicts, owner } = sessionProjectCheck(hub);
  const rejected = hub.db.prepare("SELECT 1 FROM frame_records fr JOIN frame_rejections x ON x.frame_id=fr.frame_id WHERE fr.record_id=? LIMIT 1");
  const lastInput = new Map<string, string>();
  const aliases = chatAliases(hub, "distill");
  const windowStart = queryStart;
  const evidenceStart = Math.max(windowStart, cutoff === undefined ? start : cutoff + 1);
  // 到这里才打开逐行读取：它一创建就占住连接，没走进循环就出错的话没人关它，后台从此写不进任何东西，直到重启。
  for (const row of rows.iterate(...reviewWindowArgs(queryStart, end), ...only ?? [])) {
    let context = row.context ? JSON.parse(row.context) as Parameters<typeof frameKey>[0]["context"] : undefined;
    let copyKey: string | undefined, readChat: string | undefined;
    if (isWeChatSource(row.source) && context?.chat) {
      const app = chatApp({ source: row.source, context });
      const read = readChat = context.chat, chat = aliases.name(app, read), extra = context.extra;
      const sender = extra?.group === 0 && extra.sender === read ? chat : extra?.sender;
      if (chat !== read) context = { ...context, chat, ...(extra ? { extra: { ...extra, sender } } : {}) };
      // 转发记录没有读窗口的时间分隔，跨来源已在入库去重。保留批次里独立编号的消息。
      if (!isForwardImport({ source: row.source, context })) {
        copyKey = [app, chatKey(chat), extra?.from_me, chatBodyKey(row.body ?? ""), extra?.shown_time ?? ""].join("\u0000");
      }
    }
    const original = { ...row, context };
    const isSession = isAgentSessionRecord(row.source, context);
    const session = isSession ? sessionKey(row.source, row.source_ref) : null;
    if (isSession) {
      if (row.t_start_ms >= start) sessions.set(row.id, session ?? row.id);
      if (excludedSession(row.body ?? "", context)) excluded.add(session ?? row.id);
    }
    const finish = recordEnd(row);
    if (cutoff !== undefined && (finish <= cutoff ||
      (row.t_start_ms >= cutoff && draft?.covered.has(row.id)))) continue;
    const from = Math.max(windowStart, row.t_start_ms), to = Math.min(end, finish);
    const claimed = initial.get(row.id);
    if (claimed && !unclaimedSpans(from, to, claimed).length) continue;
    const key = row.key ?? frameKey({
      id: row.id, source: row.source, source_ref: row.source_ref ?? undefined, title: row.title, context,
    } as Parameters<typeof frameKey>[0], aliases);
    const title = terse(label(row.effective_title), 120) || (lang === "en" ? "Source record" : "原始记录");
    const reference = { id: row.id, source: row.source, title, at: row.t_start };
    const batchDigest = row.source === "claude_code.session" && session && !row.corrected && row.assignment !== "user" && row.body
      ? createHash("sha256").update(row.body).digest("hex") : undefined;
    const batchKey = batchDigest && JSON.stringify([row.device, row.t_start, row.t_end, batchDigest]);
    const shared = batchKey ? forkBatches.get(batchKey) : undefined;
    const evidence = shared ? shared.map(entry => ({ ...entry, reference }))
      : readDayEvidence(reference, original, row.body, !!row.corrected, evidenceStart, end, purpose);
    if (!evidence) continue;
    if (batchKey && !shared) forkBatches.set(batchKey, evidence);
    const path = context?.cwd ?? context?.repo;
    const requestAlone = evidence.length === 1 && evidence[0]!.role === "user";
    if (isSession && row.assignment === "llm" && row.project_id && !row.corrected &&
        conflicts(row.project_id, path, row.body ?? "", requestAlone)) {
      row.thread_id = row.thread_title = row.project_id = row.project_name = null;
    }
    const opening = isSession && !row.corrected ? sessionOpening({ source: row.source, title: row.title, body: row.body ?? "", context }) : undefined;
    // 依据被撤下、等重新整理的事项只剩占位标题，不能拿来当草稿标题。
    const threadTitle = row.thread_title && row.thread_title !== WITHDRAWN_THREAD_TITLE
      ? clipTitle(showTitleReferences(label(row.thread_title))) : "";
    const record: ReviewRecord = {
      ...reference, ...(row.corrected ? { corrected: true } : {}),
      ...(batchDigest ? { batchDigest } : {}),
      start: from, end: to,
      key, lastActivity: to, thread: row.thread_id, projectId: row.project_id, projectName: row.project_name, session, isSession, evidence,
      userAssigned: row.assignment === "user",
      replyOnly: isSession && !sessionDialogue(row.body ?? "", context).some(turn => turn.role === "我"),
      ...(opening ? { opening } : {}), ...(threadTitle ? { threadTitle } : {}),
      ...(isSession ? { batch: batchClaim(row) } : {}),
      scene: recordingScene(row.source, context),
      app: context?.app ? label(context.app) : null, chat: label(recordChat(original) ?? "") || null,
      name: pluginSessionName(row.source, context) ?? recordedAppName(row.source, context?.app, title),
      // One chat is one activity whichever device saved it: a phone export joins the Mac window's chat, as frames do.
      chatApp: chatApp({ source: row.source, context }), device: row.device, ...(context?.extra?.group === 1 ? { group: true } : {}),
    };
    if (session && !record.corrected && path && (record.replyOnly && record.projectId ||
        !row.assignment && requestAlone && requestOnly(evidence[0]!.text) && !rejected.get(row.id))) {
      record.workspaceProject = owner(path);
    }
    if (session && !record.replyOnly) {
      const turn = turnKey(record);
      record.previousInput = lastInput.get(turn);
      lastInput.set(turn, record.id);
    }
    material.push({ record, copyKey, readChat });
  }
  // 草稿只读截止之后的记录；评测或发布检查的标记可能只在截止前的批次里，只为截止后出现的会话补查。
  if (queryStart > start) {
    const earlier = hub.db.prepare<[string, string, string, string, number, number], { body: string | null; context: string | null }>(`
      SELECT body,context FROM records r WHERE source=? AND (source_ref=? OR substr(source_ref,1,length(?))=?)
        AND t_start_ms>=? AND t_start_ms<? AND ${agentSessionSql("r")} AND ${eligibleDistillRoot}`);
    for (const key of new Set(material.flatMap(({ record }) => record.session ? [record.session] : []))) {
      if (excluded.has(key)) continue;
      const [source, ref] = JSON.parse(key) as [string, string], prefix = `${ref}#`;
      for (const row of earlier.iterate(source, ref, prefix, prefix, start, queryStart)) {
        if (excludedSession(row.body ?? "", row.context ? JSON.parse(row.context) : undefined)) { excluded.add(key); break; }
      }
    }
  }
  return (ownership: ReviewOwnership, excludedIds?: Set<string>): ReviewRecord[] => {
    // Check the whole session, even if a previous time zone already owns
    // the first batch and none of its text will need another excerpt.
    if (excludedIds && excluded.size) for (const [id, session] of sessions) {
      if (excluded.has(session)) excludedIds.add(id);
    }
    const records: ReviewRecord[] = [];
    const firstCopy = new Map<string, { record: ReviewRecord; read: string }>();
    for (const { record: row, copyKey, readChat } of material) {
      const { start: from, end: to, evidence, isSession } = row;
      const claims = ownership.get(row.id);
      const spans = claims ? unclaimedSpans(from, to, claims) : [[from, to] as Span];
      if (!spans.length) continue;
      const clipped = spans.length > 1 || spans[0]![0] !== from || spans[0]![1] !== to;
      for (const [pieceStart, pieceEnd] of spans) {
        const entries = claims ? evidence.filter(entry => {
          const at = Date.parse(entry.at);
          return !claims.some(span => claimedPoint(at, span)) &&
            (!clipped || at >= pieceStart && (at < pieceEnd || at === pieceEnd && pieceEnd === to));
        }) : isSession ? [...evidence] : evidence;
        if (draft && !SKELETON_SOURCES.has(row.source) &&
          (!entries.length || (isSession && !draft.includeRelated && !entries.some(entry => entry.role === "user")))) continue;
        // Grouping replies and recording bundles mutates the per-cut views.
        const record = { ...row, start: pieceStart, end: pieceEnd, evidence: entries,
          ...(claims && AUDIO_SOURCES.has(row.source) ? { audioClaims: claims } : {}) };
        // 只合并因聊天名读法不同而重复存下的；同一写法下的两条一样的话照旧各算一条。
        const first = copyKey === undefined ? undefined : firstCopy.get(copyKey);
        if (first && first.read !== readChat) { (first.record.related ??= []).push({ ...record, evidence: [] }); continue; }
        if (copyKey !== undefined && !first) firstCopy.set(copyKey, { record, read: readChat! });
        records.push(record);
      }
    }
    const present = presenceRecords(records.filter(r => !excluded.has(r.session ?? r.id))
      .sort((a, b) => a.start - b.start), windowStart, end);
    return draft?.includeRelated ? present.filter(record => !record.key.startsWith("autonomous:")) : present;
  };
}

function loadRecords(hub: HubDB, start: number, end: number, lang: Lang, ownership: ReviewOwnership, draft?: DraftWindow) {
  // Drafts use the opening line and speaker roles. Save the detailed reply selection for model input.
  return readWindow(hub, start, end, lang, ownership, draft, "draft")(ownership);
}

/** 聊天消息。录音和时间骨架也带聊天名，不算。 */
const pointNote = (r: ReviewRecord) => r.source === "manual.note" && r.start === r.end;
const isMessage = (r: ReviewRecord) => !!r.chat && !SKELETON_SOURCES.has(r.source) && !AUDIO_SOURCES.has(r.source);
const chatOf = (r: ReviewRecord) => `${r.chatApp}:${chatKey(r.chat!)}`;
/** 群里用户没说话、也没归到哪件事的消息：不成段，也不混进同时在做的事。后台也在读微信，热闹的群会刷满时间线。 */
const overheard = (r: ReviewRecord) => r.group && !r.thread && !r.answered;

/** 批次只有首末时刻：按实际跨度计，每条真实输入最多支持 30 分钟。 */
function presenceRecords(records: ReviewRecord[], dayStart: number, dayEnd: number): ReviewRecord[] {
  const result: ReviewRecord[] = [];
  // 聊天里用户说话的时刻。前后短停顿以内的消息算用户在聊，其余只是收到。
  const spoke = new Map<string, number[]>();
  for (const r of records) if (isMessage(r) && r.evidence.some(e => e.role === "user")) {
    const times = spoke.get(chatOf(r));
    if (times) times.push(r.start); else spoke.set(chatOf(r), [r.start]);
  }
  // 每个在场区间还能延到哪：区间内每条输入最多 30 分钟。只有 AI 回复的后续批次是上一条输入那一轮的回复，在这之内接着计时。
  const lastTurn = new Map<string, { input: ReviewRecord; until: number }>();
  for (const record of records) {
    if (!record.isSession) {
      // 聊天点先扩为在场窗口，统一用于裁决、覆盖率、排序与最终计时。
      const point = isMessage(record) && record.start === record.end;
      result.push(point ? { ...record, start: Math.max(dayStart, record.start - EVIDENCE_WINDOW),
        end: Math.min(dayEnd, record.end + EVIDENCE_WINDOW),
        answered: spoke.get(chatOf(record))?.some(at => Math.abs(at - record.start) < PAUSE + 2 * EVIDENCE_WINDOW) } : record);
      continue;
    }
    const users = record.evidence.filter(e => e.role === "user");
    if (!users.length) {
      // 事项归属是推断。同一事项里并行提问时，回复只能接回原会话。
      const turn = record.session && lastTurn.get(turnKey(record));
      if (turn) {
        const initiator = turn.input;
        initiator.evidence.push(...record.evidence);
        (initiator.related ??= []).push(record);
        // 中间自动续跑过，再往后的回复就不是用户那一轮的了。
        if (!record.replyOnly) turn.until = initiator.end;
        else if (record.start <= turn.until) initiator.end = Math.max(initiator.end, Math.min(record.end, turn.until));
      } else result.push({ ...record, key: `autonomous:${record.id}`, end: record.start });
      continue;
    }
    // within_batch 没有逐条时刻，不把占位 at 当成输入时刻。已知末条输入可支持末端的零时长点。
    const spans: [number, number, number][] = record.end - record.start <= users.length * 30 * MINUTE
      ? [[record.start, record.end, record.start + users.length * 30 * MINUTE]] : [];
    for (const user of spans.length ? [] : users) {
      const at = user.position === "within_batch" ? record.start : Math.max(record.start, Date.parse(user.at));
      const last = spans.at(-1);
      if (last && at <= last[1]) { last[2] += 30 * MINUTE; last[1] = Math.min(record.end, last[2]); }
      else spans.push([at, Math.min(record.end, at + 30 * MINUTE), at + 30 * MINUTE]);
    }
    for (const [start, end, limit] of spans) {
      const span = { ...record, start: Math.max(dayStart, start), end: Math.min(dayEnd, end) };
      if (record.session) lastTurn.set(turnKey(record), { input: span, until: Math.min(dayEnd, limit) });
      result.push(span);
    }
  }
  // A bare continuation can have an ignored frame. Let it appear under the
  // reply's project only on matching workspaces, without assigning its frame
  // or merging its activity with another thread.
  for (const input of result) {
    if (!input.workspaceProject || input.projectId || !input.related?.length) continue;
    if (input.related.every(reply => reply.replyOnly && reply.device === input.device &&
        reply.projectId === input.workspaceProject && reply.workspaceProject === input.workspaceProject) &&
        input.evidence.some(substantiveReply)) {
      input.projectId = input.workspaceProject;
      input.projectName = input.related[0]!.projectName;
    }
  }
  return result.sort((a,b) => a.start-b.start);
}

type Recording = Pick<ReviewRecord, "id" | "source" | "device" | "scene" | "start" | "end" | "app" | "corrected" | "evidence">;

export function recordingBundles<T extends Recording>(rows: T[], normalizeDevice: ((device: string | undefined) => string | undefined) | undefined,
  combineDevices: boolean) {
  // One raw recording can appear as several fragments. Conversation membership
  // must identify the fragment, while published references still use the raw ID.
  const recordings = new Map(rows.filter(r => AUDIO_SOURCES.has(r.source)).map(r => [`${r.id}:${r.start}`, r]));
  const audio = groupConversations([...recordings].map(([id, r]) =>
    ({ id, source: r.source, device: r.device, scene: r.scene, start_ms: r.start, end_ms: r.end, app: r.app, private: false })), normalizeDevice);
  const scenes = audio.map(conversation => {
    const members = conversation.record_ids.map(id => recordings.get(id)!);
    const device = normalizeDevice?.(conversation.device) ?? conversation.device ?? "";
    return { conversation, members, scene: { source: members[0]!.source, device, roots: combineDevices ? members.map(record => ({
      rootId: record.id, versionId: record.id, startMs: record.start, endMs: record.end,
      turns: record.corrected ? [] : record.evidence.map((entry, lineIndex) => ({
        atMs: entry.audioTimed ? Date.parse(entry.at) : null, text: entry.text, speaker: entry.speaker ?? "", lineIndex,
      })),
    })) : [] } };
  });
  const bundles: (typeof scenes)[] = [];
  for (const entry of scenes) {
    // A third device must independently match every recording in the bundle.
    // This prevents one recording from linking two conversations that diverged.
    const bundle = combineDevices ? bundles.find(group => group.every(other =>
      other.conversation.end_ms > entry.conversation.start_ms && shareTimelineConversation(other.scene, entry.scene))) : undefined;
    if (bundle) bundle.push(entry);
    else bundles.push([entry]);
  }
  return bundles;
}

function recordedVoices(rows: ReviewRecord[], normalizeDevice: ((device: string | undefined) => string | undefined) | undefined,
  combineDevices = false) {
  const bundles = recordingBundles(rows, normalizeDevice, combineDevices);
  const voices = new Map<ReviewRecord, { id: string; thread: string | null; combined?: true }>();
  for (const bundle of bundles) {
    const members = bundle.flatMap(entry => entry.members);
    const threads = new Set(members.flatMap(record => record.thread ?? []));
    const thread = threads.size === 1 ? [...threads][0]! : null;
    const userSpoke = members.some(record => record.evidence.some(e => e.role === "user"));
    const voice = { id: bundle[0]!.conversation.id, thread, ...(bundle.length > 1 ? { combined: true as const } : {}) };
    const discussion = members.some(r => r.app) &&
      speechUnits(members.flatMap(r => r.evidence.map(e => e.text)).join("\n")) >= BRIEF_TALK_UNITS;
    for (const record of members) {
      record.userSpoke = userSpoke;
      record.meetingDiscussion = discussion;
      voices.set(record, voice);
    }
  }
  return voices;
}

// 已归到同一事项的先后两次工作仍可接续。只要两个会话并行过，
// 切段、补证据和最后合并都用各自的会话身份，防止下游再拼回去。
function parallelThreads(rows: ReviewRecord[]) {
  const parallel = new Set<string>(), active = new Map<string, ReviewRecord>();
  for (const r of rows) {
    if (!r.thread || !r.isSession || r.key.startsWith("autonomous:")) continue;
    const last = active.get(r.thread);
    if (last && (r.start < last.end || r.start === last.start) && (!last.session || last.session !== r.session))
      parallel.add(r.thread);
    if (!last || r.end > last.end || r.start >= last.end) active.set(r.thread, r);
  }
  return parallel;
}

function groupRecords(rows: ReviewRecord[], gap: number, normalizeDevice?: (device: string | undefined) => string | undefined): Activity[] {
  const voices = recordedVoices(rows, normalizeDevice, true);
  const parallel = parallelThreads(rows);
  const projects = new Map(rows.flatMap(r => r.thread ? [[r.thread, r.projectId] as const] : []));
  const groups: Activity[] = [], open = new Map<string, Activity>();
  for (const row of rows) {
    const voice = voices.get(row), thread = voice ? voice.thread : row.thread;
    const kind = voice ? "speech" : thread ? "thread" : row.isSession ? "session"
      : isMessage(row) ? "chat" : "misc";
    // A user-assigned note can describe the time spent on that thread. Do not infer
    // this from a shared timestamp or an automatic assignment.
    const key = pointNote(row) && !row.userAssigned ? `note:${row.id}`
      : row.key.startsWith("autonomous:") ? row.key : voice ? `speech:${voice.id}`
      : thread && row.isSession && parallel.has(thread) ? `thread:${thread}:session:${row.session ?? row.id}`
      : thread ? `thread:${thread}`
      : kind === "chat" ? chatOf(row)
      : kind === "session" ? (row.session ? `session:${row.session}` : `record:${row.id}`) : row.key;
    let group = open.get(key);
    const end = Math.max(row.end, group?.end ?? row.end);
    if (!group || crossesOwnedAudio(group.audioClaims, group.start, end) || crossesOwnedAudio(row.audioClaims, group.start, end) ||
      (row.start > group.end && !briefPause(kind, group, row) &&
        (row.start > group.end + gap || !hasCoverage([...group.records, row], group.start, row.end)))) {
      group = { key, kind, projectId: thread ? projects.get(thread) ?? null : row.isSession ? row.projectId : null, start: row.start, end: row.end, records: [],
        ...(voice?.combined ? { combinedAudio: true } : {}) };
      open.set(key, group); groups.push(group);
    }
    group.records.push(row);
    if (row.audioClaims) (group.audioClaims ??= []).push(...row.audioClaims);
    group.end = Math.max(group.end, row.end);
  }
  return groups;
}

// The other day's fragment still separates these pieces even though it isn't in today's candidates.
function crossesOwnedAudio(claims: Span[] | undefined, start: number, end: number) {
  return claims?.some(([from, to]) => from < to && start < from && to < end);
}

function briefPause(kind: Kind, last: Pick<Activity, "start" | "end"> | undefined, next: ReviewRecord) {
  return last && CONCURRENT_KINDS.has(kind) && next.start - last.end < PAUSE && (kind !== "chat" || next.answered) &&
    (AUDIO_SOURCES.has(next.source) || next.start < pausesUntil(last.start));
}

function hasCoverage(records: ReviewRecord[], start: number, end: number) {
  if (end === start) return true;
  const support: Span[] = records.map(r => [Math.max(start, r.start), Math.min(end, r.end)]);
  return unionSeconds(support) * 1000 >= 0.6 * (end - start);
}

function inPiece(record: ReviewRecord, { activity, start, end }: Piece) {
  if (record.start !== record.end) return start === end
    ? record.start <= start && start < record.end
    : record.start < end && record.end > start;
  const at = record.start;
  if (start === end) return at === start;
  return start <= at && (at < end || (at === end && end === activity.end && activity.records.includes(record)));
}

function makeCandidate(piece: Piece): Candidate | null {
  const primary = piece.activity.records.filter(r => inPiece(r, piece));
  if (!primary.length) return null;
  const spans: Span[] = primary.map(r => [Math.max(r.start, piece.start), Math.min(r.end, piece.end)]);
  const end = spans.reduce((latest, s) => Math.max(latest, s[1]), piece.start);
  return { ...piece, primary, spans, seconds: unionSeconds(spans), start: spans[0]![0], end };
}

function candidatesIn(piece: Piece): Candidate[] {
  const whole = makeCandidate(piece);
  if (!whole) return [];
  if (hasCoverage(whole.primary, whole.start, whole.end)) return [whole];
  // 优先级裁决可能剪掉先前支撑时间空档的实录，剪完后按剩余的覆盖率重新分段。
  const groups: Activity[] = [];
  for (const r of whole.primary) {
    const start = Math.max(r.start, whole.start), end = Math.min(r.end, whole.end);
    const last = groups.at(-1);
    // 被剪剩的一截里没有内容，不用它把停顿接上。
    const resumes = briefPause(piece.activity.kind, last, r) && r.evidence.some(entry => evidenceInPiece(entry, r, whole));
    if (!last || start > last.end && !resumes && !hasCoverage([...last.records, r], last.start, end)) {
      groups.push({ ...piece.activity, records: [r], start, end });
    } else {
      last.records.push(r);
      last.end = Math.max(last.end, end);
    }
  }
  return groups.flatMap(activity => {
    const candidate = makeCandidate({ activity, start: activity.start, end: activity.end });
    return candidate ? [candidate] : [];
  });
}

const eligible = (kind: Kind, records: ReviewRecord[], seconds: number) =>
  kind === "thread" || kind === "speech" || kind === "session"
  || (kind === "chat" && records.length > 1)
  || seconds >= MISC_SECONDS;
const byImportance = (a: { seconds: number; start: number }, b: { seconds: number; start: number }) =>
  b.seconds - a.seconds || a.start - b.start;

function rankWindows(r: ReviewRecord, activity: Activity): { span: Span; rank: number }[] {
  if (SKELETON_SOURCES.has(r.source)) return [{ span: [r.start, r.end], rank: 0 }];
  // 用户参与的活动在其有效记录跨度内保底为 2：不被后台收到的未回复聊天、旁边的人聊天（rank 1）切碎，但长 AI 会话中部仍让位给会议里对方说话（rank 3）。
  const bodyRank = concurrentActivity(activity) ? 2 : 0;
  if (r.isSession) {
    // r 已裁成用户在场窗口；机器产出只提供文字依据。
    const windows: { span: Span; rank: number }[] = [
      { span: [r.start, r.end], rank: Math.max(bodyRank, r.evidence.some(e => e.role === "assistant") ? 1 : 0) },
    ];
    if (r.evidence.some(e => e.role === "user")) windows.push(
      { span: [r.start, Math.min(r.end, r.start + EVIDENCE_WINDOW)], rank: 4 },
      { span: [Math.max(r.start, r.end - EVIDENCE_WINDOW), r.end], rank: 4 },
    );
    return windows;
  }
  const start = r.start === r.end ? activity.start : r.start;
  const end = r.start === r.end ? activity.end : r.end;
  const otherRank = AUDIO_SOURCES.has(r.source) && r.app ? 3 : 1;
  return [{ span: [r.start, r.end], rank: bodyRank }, ...r.evidence.map(e => {
    const at = Date.parse(e.at);
    const span: Span = [Math.max(start, at - EVIDENCE_WINDOW), Math.min(end, at + EVIDENCE_WINDOW)];
    return { span, rank: e.role === "user" ? 4 : otherRank };
  })];
}

function eventRank(r: ReviewRecord) { return r.evidence.some(e => e.role === "user") ? 3 : r.evidence.length ? 2 : 0; }

function splitOverlaps(activities: Activity[], accepts = eligible): Candidate[] {
  type Changes = { starts: Activity[]; ends: Activity[]; coverage: { activity: Activity; rank: number; delta: number }[] };
  const events = new Map<number, Changes>();
  const change = (at: number) => {
    let event = events.get(at);
    if (!event) { event = { starts: [], ends: [], coverage: [] }; events.set(at, event); }
    return event;
  };
  const points: Activity[] = [];
  for (const activity of activities) {
    const spans = activity.records.filter(r => r.end > r.start);
    if (!accepts(activity.kind, activity.records, unionSeconds(spans.map(r => [r.start, r.end])))) continue;
    if (activity.start === activity.end) { points.push(activity); continue; }
    change(activity.start).starts.push(activity);
    change(activity.end).ends.push(activity);
    for (const r of activity.records) {
      for (const { span: [from, to], rank } of rankWindows(r, activity)) {
        if (to <= from) continue;
        change(from).coverage.push({ activity, rank, delta: 1 });
        change(to).coverage.push({ activity, rank, delta: -1 });
      }
    }
    if (!concurrentActivity(activity)) continue;
    // 短暂停顿里仍算在做这件事，不被旁人说话、没回的消息和随手翻看切开。
    const busy = unionSpans(spans.map(r => [r.start, r.end]));
    for (const [i, [, from]] of busy.entries()) {
      const to = busy[i + 1]?.[0];
      if (to === undefined || to - from >= PAUSE) continue;
      change(from).coverage.push({ activity, rank: 2, delta: 1 });
      change(to).coverage.push({ activity, rank: 2, delta: -1 });
    }
  }

  const active = new Map<Activity, number[]>(), pieces: Piece[] = [];
  const boundaries = [...events.keys()].sort((a, b) => a - b);
  for (const [i, start] of boundaries.entries()) {
    const end = boundaries[i + 1];
    if (end === undefined) break;
    const { starts, ends, coverage } = events.get(start)!;
    for (const a of ends) active.delete(a);
    for (const a of starts) active.set(a, [0, 0, 0, 0, 0]);
    for (const c of coverage) {
      const counts = active.get(c.activity);
      if (counts) counts[c.rank] = counts[c.rank]! + c.delta;
    }
    // 同时进行、各有内容的活动（AI 会话、录音、聊天）作为一个整体和时间骨架裁决，赢下的时间各自成段、可以交叠：
    // 一边录音一边在几个 Agent 之间轮流输入时，按发言来回切会把每件事剪成一两分钟的碎段（2026-11-26 决定）。
    const contenders = new Map<Activity, { score: number; start: number; key: string }>();
    for (const [a, counts] of active) {
      const contender = concurrentActivity(a) ? concurrent : a, score = counts.findLastIndex(n => n > 0);
      const seen = contenders.get(contender);
      if (!seen) contenders.set(contender, { score, start: a.start, key: a.key });
      else contenders.set(contender, { score: Math.max(seen.score, score), start: Math.min(seen.start, a.start),
        key: seen.key < a.key ? seen.key : a.key });
    }
    let winner: Activity | undefined, best = -2, winnerStart = 0, winnerKey = "";
    const last = pieces.at(-1), incumbent = last?.end === start ? last.activity : undefined;
    for (const [a, { score, start: began, key }] of contenders) {
      // 并行活动意图相同，保留较早开始的当前段，避免同级短活动反复打断正文。
      const preferred = a === incumbent || winner !== incumbent && winner &&
        (began < winnerStart || (began === winnerStart && key < winnerKey));
      if (score > best || (score === best && preferred)) {
        winner = a; best = score; winnerStart = began; winnerKey = key;
      }
    }
    if (!winner) continue;
    if (last?.activity === winner && last.end === start) last.end = end;
    else pieces.push({ activity: winner, start, end });
  }

  const members = activities.filter(a => concurrentActivity(a) && a.start !== a.end &&
    accepts(a.kind, a.records, unionSeconds(a.records.filter(r => r.end > r.start).map(r => [r.start, r.end]))));
  const accepted = (a: Candidate) => accepts(a.activity.kind, a.primary, a.seconds);
  const candidates = pieces.flatMap(piece => {
    if (piece.activity !== concurrent) return candidatesIn(piece).filter(accepted);
    const whole = members.filter(a => a.start < piece.end && a.end > piece.start)
      .flatMap(activity => candidatesIn({ activity, start: piece.start, end: piece.end })).filter(accepted);
    // 按 key 认“另一件事”：同一场对话、同一会话断开的小组随后可能接回一段，彼此的记录不能互相排除。
    const shown = whole.flatMap(c => splitAtSwitches(c, whole)).filter(accepted);
    // groupRecords assigns each row to one activity. Share that index instead
    // of copying every other activity's records into every candidate.
    const owners = new Map<ReviewRecord, string>();
    for (const { activity } of shown) for (const record of activity.records) owners.set(record, activity.key);
    return shown.map(c => ({ ...c, peers: new Set([{ owners, key: c.activity.key }]) }));
  });
  // 即使用户在场时间为零，独立会话也不借另一件事的时段和标题。
  points.sort((a, b) => a.start - b.start || eventRank(b.records[0]!) - eventRank(a.records[0]!) || a.key.localeCompare(b.key));
  const covered = candidates.slice();
  let lastPoint: number | undefined;
  for (const a of points) {
    const independent = a.records.some(r => pointNote(r) || r.isSession && !r.key.startsWith("autonomous:"));
    if (!independent && (a.start === lastPoint || covered.some(c => c.start <= a.start && a.start < c.end))) continue;
    candidates.push(makeCandidate({ activity: a, start: a.start, end: a.end })!);
    lastPoint = a.start;
  }
  return candidates.sort((a, b) => a.start - b.start || a.activity.key.localeCompare(b.activity.key));
}

/** 另一件事整个落在这段自己不短于 PAUSE 的记录空档里，是中途换了事：在那里断开，回来另起一段。 */
function splitAtSwitches(candidate: Candidate, others: Candidate[]): Candidate[] {
  const spans = [...candidate.spans].sort((x, y) => x[0] - y[0]);
  const groups: Span[] = [];
  for (const [from, to] of spans) {
    const last = groups.at(-1);
    if (last && (from - last[1] < PAUSE || !others.some(o =>
      o.activity.key !== candidate.activity.key && o.start >= last[1] && o.end <= from))) last[1] = Math.max(last[1], to);
    else groups.push([from, to]);
  }
  if (groups.length < 2) return [candidate];
  return groups.flatMap(([start, end]) => makeCandidate({ activity: candidate.activity, start, end }) ?? []);
}

const CONCURRENT_KINDS = new Set<Kind>(["thread", "speech", "session", "chat"]);
/**
 * 用户自己在里面说了、写了的活动（AI 会话、录音、聊天）：几个同时进行时各自成段，时间可以交叠。
 * 有实质内容的会议即使只听也独立保留。旁人闲聊和时间骨架不混入其他活动。
 */
function concurrentActivity(a: Activity) {
  return CONCURRENT_KINDS.has(a.kind) && a.records.some(r => r.userSpoke || r.meetingDiscussion ||
    !SKELETON_SOURCES.has(r.source) && r.evidence.some(e => e.role === "user"));
}
const concurrent: Activity = { key: "", kind: "misc", projectId: null, start: 0, end: 0, records: [] };

function sameActivity(a: Candidate, b: Candidate) {
  return a.activity.key === b.activity.key && ["thread", "session", "chat"].includes(a.activity.kind);
}

function canMerge(a: Candidate, b: Candidate, gap: number) {
  return sameActivity(a, b) && b.start - a.end <= gap &&
    ![...a.primary, ...b.primary].some(record => crossesOwnedAudio(record.audioClaims, a.start, Math.max(a.end, b.end))) &&
    unionSeconds([...a.spans, ...b.spans]) * 1000 >= 0.6 * (b.end - a.start);
}

/**
 * 排在 i 后面、可与它接续的同活动段。和它同时进行的其他段不算隔开；
 * 完全落在两段空档里的段说明中途换了事，照旧挡在中间。
 */
function neighbors<T>(list: T[], i: number, j: number, candidate: (item: T) => Candidate) {
  const a = candidate(list[i]!), b = candidate(list[j]!);
  for (let k = i + 1; k < j; k++) {
    const c = candidate(list[k]!);
    if (!concurrentActivity(a.activity) || !concurrentActivity(c.activity) || (c.start >= a.end && c.end <= b.start)) return false;
  }
  return true;
}

function mergedCandidate(a: Candidate, b: Candidate): Candidate {
  const primary = [...new Set([...a.primary, ...b.primary])], spans = [...a.spans, ...b.spans];
  const peers = a.peers || b.peers ? new Set([...a.peers ?? [], ...b.peers ?? []]) : undefined;
  return { ...a, end: b.end, primary, spans, seconds: unionSeconds(spans), ...(peers ? { peers } : {}),
    activity: { ...a.activity, start: a.start, end: b.end, records: primary } };
}

function mergeAdjacent(candidates: Candidate[], gap: number) {
  // 每次优先合并最短的一对，合并后重新检查两侧，直到没有合规的相邻段。
  for (;;) {
    let merge = -1, partner = -1, shortest = Infinity;
    // A reverse scan gives each segment its nearest successor. Take equal
    // durations too so the leftmost pair still wins. Rebuild after a merge.
    const next = new Map<string, number>();
    for (let i = candidates.length - 1; i >= 0; i--) {
      const a = candidates[i]!, j = next.get(a.activity.key);
      next.set(a.activity.key, i);
      if (j === undefined) continue;
      const b = candidates[j]!;
      if (a.seconds + b.seconds > shortest || !canMerge(a, b, gap) || !neighbors(candidates, i, j, c => c)) continue;
      merge = i; partner = j; shortest = a.seconds + b.seconds;
    }
    if (merge < 0) break;
    candidates[merge] = mergedCandidate(candidates[merge]!, candidates[partner]!);
    candidates.splice(partner, 1);
  }
  return candidates;
}

function mergedDescription(preferred: string, other: string, lang: Lang) {
  if (lang === "en") {
    if (preferred === other) return preferred;
    const merged = [fitSummary(preferred, lang, 1), fitSummary(other, lang, 1)].filter(Boolean).join(" ");
    const limit = daySchema(lang).properties.items.items.properties.description.maxLength;
    return summaryLength(merged, lang) <= DAY_DESCRIPTION_WORDS && singleLine(merged, limit) ? merged : preferred;
  }
  const sentences = (text: string) => text.split(/(?<=[。！？!?])|(?<=\.)\s+/u).map(s => s.trim()).filter(Boolean);
  return (preferred === other ? sentences(preferred).slice(0, 2)
    : [sentences(preferred)[0], sentences(other)[0]]).filter(Boolean).join(" ");
}

// A progress acknowledgement alone is neither the outcome of a delayed request nor a new activity.
const substantiveReply = (e: UnnumberedEvidence) => e.role === "assistant" && !requestOnly(e.text) && !emptySpeech(e.text)
  && !/^(?:(?:我|我会)?(?:正在|马上|稍等|继续)(?:继续|检查|核对|处理|查看|分析|操作|验证)?|(?:I['’]m )?working on it|checking|one moment)[。.!！…\s]*$/iu.test(e.text.trim());
const draftResult = (r: ReviewRecord) => r.isSession && r.evidence.some(e => e.role === "user") &&
  r.evidence.some(substantiveReply);
const summaryEligible = (c: Candidate) => c.seconds > 0 || c.primary.some(draftResult);
// A short reversal can change what an earlier, much longer activity means.
// Only prioritize a reversal with both a request and a matching confirmation.
const reversals = [
  [/归档|\barchive\b/iu, /已(?:经)?(?:将.{0,30})?归档|\barchived\b/iu],
  [/去掉|移除|删除|\bremove\b/iu, /已(?:经)?(?:去掉|移除|删除)|\bremoved\b/iu],
  [/取消|撤销|\b(?:cancel|revoke)\b/iu, /已(?:经)?(?:取消|撤销)|\b(?:cancelled|canceled|revoked)\b/iu],
] as const;
const confirmedReversal = (c: Candidate) => c.primary.some(r => r.isSession && reversals.some(([action, done]) => {
  const request = r.evidence.findLastIndex(e => e.role === "user" && action.test(e.text));
  return request >= 0 && r.evidence.slice(request + 1).some(e => e.role === "assistant" && done.test(e.text));
}));

// Legacy fork batches have no parent IDs. Give distinct sequences first
// choice of scarce slots, without merging records or discarding any branch.
function prioritizeDistinct<T>(ranked: T[], candidate: (row: T) => Candidate) {
  const seen = new Set<string>(), first: T[] = [], repeats: T[] = [];
  for (const row of ranked) {
    const a = candidate(row);
    const parts = a.primary.flatMap(r => [r, ...r.related ?? []]);
    const root = parts[0]!;
    if (parts.length < 2 || !a.primary.some(draftResult) || !parts.every(r => r.batchDigest &&
        r.device === root.device && r.session === root.session && r.batch)) {
      first.push(row);
      continue;
    }
    const signature = JSON.stringify([root.device, a.activity.projectId, a.start, a.end,
      parts.map(r => [r.batch, r.batchDigest])]);
    (seen.has(signature) ? repeats : first).push(row);
    seen.add(signature);
  }
  return { first, repeats };
}

function limitCandidates<T extends Candidate>(candidates: T[], leadingActivity: string | undefined, limit = MAX_REVIEW_CANDIDATES) {
  if (limit <= 0) return [];
  if (candidates.length <= limit) return candidates;
  // 后台一直在读微信：只有别人发消息的段再长，也不挤掉用户自己的事。
  const received = (c: Candidate) => Number(c.primary.every(r => isMessage(r) && !r.answered));
  // 在场上限外回来的结果可能完全没有时长。保留最长活动和各项目代表，再用时长填余位。
  const { first: ranked, repeats } = prioritizeDistinct([...candidates].sort((a, b) =>
    received(a) - received(b) || byImportance(a, b)), c => c);
  const decisive = ranked.filter(c => !c.seconds && summaryEligible(c) || confirmedReversal(c));
  const projects = new Set<string>(), selected = new Set<T>();
  for (const seed of [ranked[0], ranked.find(c => c.activity.key === leadingActivity)]) {
    if (!seed) continue;
    selected.add(seed);
    if (seed.activity.projectId) projects.add(seed.activity.projectId);
    if (selected.size === limit) return candidates.filter(c => selected.has(c));
  }
  for (const candidate of ranked) {
    const project = candidate.activity.projectId;
    if (!project || projects.has(project)) continue;
    projects.add(project);
    selected.add(candidate);
    if (selected.size === limit) return candidates.filter(c => selected.has(c));
  }
  for (const candidate of decisive) {
    selected.add(candidate);
    if (selected.size === limit) return candidates.filter(c => selected.has(c));
  }
  for (const candidate of [...ranked, ...repeats]) {
    selected.add(candidate);
    if (selected.size === limit) break;
  }
  return candidates.filter(c => selected.has(c));
}

function evidenceInPiece(entry: UnnumberedEvidence, record: ReviewRecord, segment: Candidate) {
  const at = Date.parse(entry.at), { start, end } = segment;
  if (record.isSession) return true;
  if (entry.position === "within_batch" && (record.start < start || record.end > end)) return false;
  // 末消息正好等于切分点时只归给结束在该处的一段，下一段使用自己的开始依据。
  if (entry.position === "last" && record.start !== record.end) return at > start && at <= end;
  return at >= start && (at < end || (at === end && record.start === record.end && segment.primary.includes(record)));
}

function longerConversationBudget(segments: Candidate[]) {
  const extras = new Map<Candidate, number>();
  let available = 24;
  for (const a of [...segments].sort(byImportance)) {
    if (!available || a.seconds < 20 * 60) break;
    const hasConversation = a.primary.some(r => AUDIO_SOURCES.has(r.source) || r.evidence.some(e => e.role === "other"));
    if (!hasConversation) continue;
    const bonus = Math.min(available, a.seconds >= 40 * 60 ? 4 : 2);
    extras.set(a, bonus);
    available -= bonus;
  }
  return extras;
}

function cutCandidates(rows: ReviewRecord[], gap: number, accepts = eligible, normalizeDevice?: (device: string | undefined) => string | undefined) {
  const sessionThreads = new Set(rows.filter(r => r.isSession).flatMap(r => r.thread ?? []));
  return splitOverlaps(groupRecords(rows.filter(r => !overheard(r) &&
    (!SKELETON_SOURCES.has(r.source) || !r.thread || !sessionThreads.has(r.thread))), gap, normalizeDevice), accepts);
}

function segmentId(a: Candidate) {
  const anchor = a.primary[0]!;
  return a.start > Date.parse(anchor.at) ? `${anchor.id}:${a.start}` : anchor.id;
}

function recordMembership(a: Candidate, overlapping: ReviewRecord[]) {
  // Time overlap is a dependency for recutting, not evidence of ownership.
  // Keep the activity's own turns and their linked replies even across assignments.
  const members = new Set(a.primary.flatMap(r => [r, ...r.related ?? []]));
  return overlapping.filter(r => members.has(r));
}

// Only accept cases that can be recognized from the local evidence. An assistant
// reply or a user statement about the outcome makes the segment ineligible.
const plainRequest = (text: string) => requestOnly(text) ||
  /^(?:请(?:帮我)?(?:检查|核对|调整|修复|查看|测试|安装|运行|更新|继续|分析)[^。！？!?,，；;\r\n]*[。！？!?]?|please (?:check|review|fix|test|install|run|update|continue)\b[^.!?,;\r\n]*[.!?]?)$/iu
    .test(text.trim()) && !/(?:…|已经|已通过|已验收|已完成|\b(?:already|passed|finished|approved)\b)/iu.test(text);
const emptySpeech = (text: string) =>
  /^(?:嗯[，, ]*那个|早安|早上好|你好|您好|嗨|今天早呀(?:[，, ]*天气不错)?|hello|hi|good morning)[。.!！?？\s]*$/iu.test(text.trim());

function verifiedOmission(entries: UnnumberedEvidence[]): "request_only" | "empty" | null {
  if (entries.length && entries.every(e => e.role === "user" &&
    (e.isSession ? plainRequest(e.text) : requestOnly(e.text)))) return "request_only";
  if (entries.every(e => emptySpeech(e.text))) return "empty";
  // Excluded sessions have already been removed by loadRecords using excludedSession.
  return null;
}

function belongsToPeer(record: ReviewRecord, windows: Candidate["peers"]) {
  if (windows) for (const { owners, key } of windows) {
    const owner = owners.get(record);
    if (owner !== undefined && owner !== key) return true;
  }
  return false;
}

function recordsInPiece(rows: ReviewRecord[], candidate: Candidate) {
  if (candidate.start === candidate.end && candidate.primary.some(r => r.isSession || pointNote(r)))
    return candidate.primary.flatMap(r => [r, ...r.related ?? []]);
  const own = new Set(candidate.primary);
  // 同时进行的其他活动有自己的段，它们的记录不算进这一段的记录和依据。
  return rows.filter(r => (own.has(r) || !r.isSession && !pointNote(r)) &&
      inPiece(r, candidate) && !belongsToPeer(r, candidate.peers) && !overheard(r))
    .flatMap(r => [r, ...(r.related ?? [])]);
}

const byRecordedTime = (x: ReviewRecord, y: ReviewRecord) => Date.parse(x.at) - Date.parse(y.at) || x.id.localeCompare(y.id);

function overlappingRecords(rows: ReviewRecord[], candidate: Candidate) {
  return [...new Set(recordsInPiece(rows, candidate))].sort(byRecordedTime);
}

export function timedSpeech(entry: UnnumberedEvidence, record: { start: number; end: number }) {
  if (!entry.audioTimed || !AUDIO_SOURCES.has(entry.source)) return;
  // The phone retains its device-local "对方 N" marker. Mac omits the generic label.
  const speaker = entry.speaker?.match(/^对方\s*\d*$/u) ? undefined : entry.speaker;
  // Different devices retain different fractions of the same printed clock.
  const second = Math.floor(Date.parse(entry.at) / 1000) * 1000;
  const start = Math.max(second, record.start), end = Math.min(second + 1000, record.end);
  if (!(start < end)) return;
  return { key: JSON.stringify([second, entry.role, speaker, entry.text]), start, end };
}

// Only an already-matched conversation can share an utterance. Keep the original
// records, their dependencies and every differing word, including late corrections.
function sharedSpeech(entries: UnnumberedEvidence[], primary: ReviewRecord[]) {
  const records = new Map(primary.map(r => [r.id, r]));
  const turns = new Map<string, { start: number; end: number; devices: Set<string> }[]>();
  return entries.filter(entry => {
    const record = records.get(entry.reference.id);
    if (!record?.device) return true;
    const speech = timedSpeech(entry, record);
    if (!speech) return true;
    // The displayed clock can be identical for two successive replies.
    // Each occurrence needs a common interval and at most one per device.
    const { key, start, end } = speech;
    const same = turns.get(key) ?? [];
    const turn = same.find(t => !t.devices.has(record.device) && t.start < end && start < t.end);
    if (!turn) {
      same.push({ start, end, devices: new Set([record.device]) });
      turns.set(key, same);
      return true;
    }
    turn.start = Math.max(turn.start, start);
    turn.end = Math.min(turn.end, end);
    turn.devices.add(record.device);
    return false;
  });
}

function reviewSegments(rows: ReviewRecord[], selected: Candidate[], evidenceLimit?: number,
  prepared?: { overlaps: Map<Candidate, ReviewRecord[]>; ready?: Map<Candidate, string> }) {
  if (!selected.length || prepared?.ready?.size === 0) return [];
  const projectNames = new Map(rows.flatMap(r => r.projectId && r.projectName ? [[r.projectId, r.projectName] as const] : []));
  const baseLimit = evidenceLimit ?? Math.max(4, Math.floor(120 / Math.max(1, selected.length)));
  const extraEvidence = longerConversationBudget(selected);
  return selected.flatMap((a, i) => {
    // Keep the same numbering and evidence budget. Only assemble excerpts
    // for segments that will actually be submitted.
    if (prepared?.ready && !prepared.ready.has(a)) return [];
    const limit = baseLimit + (extraEvidence.get(a) ?? 0);
    const overlapping = prepared?.overlaps.get(a) ?? overlappingRecords(rows, a);
    const records = recordMembership(a, overlapping);
    const apps = timelineApps(records);
    const unique = [...new Map(records.flatMap(r => r.evidence.filter(entry => evidenceInPiece(entry, r, a))).map(e => [JSON.stringify([e.reference.id,e.at,e.role,e.text]),e])).values()];
    const entries = a.activity.combinedAudio ? sharedSpeech(unique, a.primary) : unique;
    const evidence = sampleDayEvidence(entries, limit)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .map((e, index) => ({ ...e, key: `r${index + 1}` }));
    const projectName = a.activity.projectId ? projectNames.get(a.activity.projectId) : undefined;
    return { ...a, id: prepared?.ready?.get(a) ?? segmentId(a), dependencies: [...new Set(overlapping.map(r => r.id))], kind: a.activity.kind, key: `a${i + 1}`,
      projectName, records, apps, evidence, verifiedOmission: verifiedOmission(entries) };
  });
}

function candidateClaims(candidate: Candidate): RecordClaims {
  const claims: RecordClaims = {};
  for (const primary of candidate.primary) for (const record of [primary, ...primary.related ?? []]) {
    if (record.batch) {
      if (record.evidence.length) (claims[record.id] ??= []).push(record.batch);
    } else if (record === primary || inPiece(record, candidate)) {
      (claims[record.id] ??= []).push([Math.max(record.start, candidate.start), Math.min(record.end, candidate.end)]);
    }
  }
  for (const id of Object.keys(claims)) {
    const spans = claims[id]!;
    claims[id] = [...unionSpans(spans), ...spans.filter(([a, b]) => a === b)];
  }
  return claims;
}

export function reviewPlan(hub: HubDB, start: number, end: number, gapMinutes = 30, lang = readGeneral(hub).language,
  ownership: ReviewOwnership = reviewAttribution(hub, localDateString(start), start, end).ownership,
  knownMembers: ReadonlySet<string> = new Set()) {
  const excluded = new Set<string>();
  const rows = readWindow(hub, start, end, lang, ownership)(ownership, excluded);
  const { selected, overlaps, diagnostics, ...inputs } = planRows(hub, rows, gapMinutes, knownMembers, excluded);
  const segments = reviewSegments(rows, selected, undefined, { overlaps });
  return { segments, ...inputs, diagnostics: { ...diagnostics, fallbackCount: segments.filter(s => !s.evidence.length).length } };
}

function planRows(hub: HubDB, rows: ReviewRecord[], gapMinutes: number, knownMembers: ReadonlySet<string>, excludedIds: Set<string>,
  context?: ReadonlySet<string>) {
  const gap = gapMinutes * MINUTE;
  const allCandidates = cutCandidates(rows, gap, (kind, records, seconds) => eligible(kind, records, seconds) ||
    records.some(record => knownMembers.has(record.id)), audioDeviceGroup(hub));
  const candidates = allCandidates.filter(a => !alreadyIncluded(a, context) && a.primary.some(r =>
    r.evidence.some(entry => evidenceInPiece(entry, r, a))));
  const candidateCount = allCandidates.length, evidenceCount = candidates.length;
  const activitySeconds = new Map<string, number>();
  for (const c of candidates) activitySeconds.set(c.activity.key, (activitySeconds.get(c.activity.key) ?? 0) + c.seconds);
  const leadingActivity = [...activitySeconds.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  mergeAdjacent(candidates, gap);
  const selected = limitCandidates(candidates, leadingActivity);
  const overlaps = new Map(selected.map(candidate => [candidate, overlappingRecords(rows, candidate)]));
  const dependencyRecordIds = new Set<string>(), visibleIds = new Set<string>();
  for (const [candidate, records] of overlaps) {
    for (const r of records) dependencyRecordIds.add(r.id);
    for (const r of recordMembership(candidate, records)) visibleIds.add(r.id);
  }
  const omittedRecordIds = [...new Set([...excludedIds, ...rows.flatMap(r => [r, ...r.related ?? []])
    .filter(r => !visibleIds.has(r.id)).map(r => r.id)])];
  return {
    selected, overlaps, omittedRecordIds, dependencyRecordIds: [...dependencyRecordIds],
    diagnostics: { candidateCount, mergedCount: evidenceCount - candidates.length,
      omittedCount: candidateCount - evidenceCount + candidates.length - selected.length,
      longestActivityRetained: !leadingActivity || selected.some(c => c.activity.key === leadingActivity) },
  };
}

const draftSpeech = (entry: UnnumberedEvidence) => entry.role !== "assistant" && !requestOnly(entry.text);
const draftEntries = (record: ReviewRecord, candidate: Candidate, allowAssistant: boolean) => {
  const entries = record.evidence.filter(e => evidenceInPiece(e, record, candidate));
  const speech = entries.filter(draftSpeech);
  return speech.length || !(allowAssistant || draftResult(record)) ? speech : entries.filter(substantiveReply);
};

const SEGMENT_QUIET_MS = 30 * MINUTE;
const POLISH_EVIDENCE_PER_SEGMENT = 6;

function draftCandidates(rows: ReviewRecord[], normalizeDevice?: (device: string | undefined) => string | undefined) {
  // 单条实质聊天或手记也可实时显示，无需等到模型整理的候选门槛。
  const candidates = cutCandidates(rows, SEGMENT_QUIET_MS, (_kind, records) =>
    records.some(r => r.evidence.some(draftSpeech) || draftResult(r)), normalizeDevice)
    .filter(a => a.primary.some(r => draftEntries(r, a, false).length));
  return mergeAdjacent(candidates, SEGMENT_QUIET_MS);
}

const firstSentence = (text: string) => redactString(text).text.split(/(?<=[。！？!?])|(?<=\.)\s+|\r?\n/u, 1)[0]!;
const comparable = (text: string) => terse(text, 60).replace(/[\s。！？!?，,.…]+$/u, "");
// 记录标题有长度上限，长输入在标题里只剩开头，也算重复。
const repeats = (a: string, b: string) => a === b || (Math.min(a.length, b.length) >= 8 && (a.startsWith(b) || b.startsWith(a)));
/**
 * 草稿那一行取信息最多的一句：聊天第一句常是“卧槽”“好的”这类，看不出在聊什么（2026-11-23 用户反馈）。
 * 不足 5 个字的当语气词跳过，剩下取最长的，同样长取先说的。只用于聊天、录音这类对话，AI 会话仍按输入顺序。
 */
function informative(quotes: string[]) {
  const size = (q: string) => speechUnits(comparable(q));
  return quotes.filter(q => size(q) >= 5).reduce<string | undefined>((best, q) => best && size(best) >= size(q) ? best : q, undefined);
}
/**
 * AI 会话记录标题是“工具 · 项目 · 首条输入”；工具已由图标表示、项目按当天项目数另标，草稿只用首条输入。
 * 首条输入短得看不出在做什么时改用事项标题。
 */
function sessionTopic({ title, opening }: ReviewRecord, threadTitle: string | undefined) {
  const parts = title.split(" · ");
  if (parts.length < 3) return title;
  const topic = clipTitle(firstSentence(opening ?? showTitleReferences(parts.slice(2).join(" · "))));
  const bare = comparable(topic);
  return (requestOnly(bare) || speechUnits(bare) < 5 ? threadTitle : undefined) ?? (topic || title);
}

/** 一场录音总共说了不到这么多语音单位（普通语速约十秒），多半是随口几句。 */
const BRIEF_TALK_UNITS = 40;
function conversationUnits(a: Candidate) {
  return speechUnits(a.primary.flatMap(r => r.evidence.filter(e => evidenceInPiece(e, r, a)).map(e => e.text)).join("\n"));
}

// A discussion can be worth revisiting without a decision. This does not make it a result for the overview.
function substantiveConversation(a: Candidate) {
  return a.activity.kind === "speech" && a.primary.some(r => r.app || r.userSpoke) && conversationUnits(a) >= BRIEF_TALK_UNITS;
}

function briefTalk(a: Candidate, until: number) {
  return until - a.end > CONVERSATION_GAP_MS && a.activity.kind === "speech" && a.primary.every(r => !r.app && !r.thread) &&
    conversationUnits(a) < BRIEF_TALK_UNITS;
}

function draftItem(a: Candidate, id: string, recordIds: string[], until: number, allowAssistant = false): DraftItem {
  const speaking = a.primary.flatMap(r => {
    const entries = draftEntries(r, a, allowAssistant);
    return entries.length ? [{ record: r, entries }] : [];
  });
  const primary = speaking[0]!.record;
  const entries = speaking.flatMap(s => s.entries);
  const apps = timelineApps(a.activity.combinedAudio ? a.primary : speaking.map(({ record }) => record));
  const threads = new Set(speaking.flatMap(({ record }) => record.thread ?? []));
  const conversation = AUDIO_SOURCES.has(primary.source);
  const threadTitle = threads.size === 1 ? speaking.find(({ record }) => record.threadTitle)?.record.threadTitle : undefined;
  const title = conversation ? "一场对话"
    : primary.chat || (primary.isSession ? sessionTopic(primary, threadTitle) : primary.app || primary.title);
  // 标题已经是某句原话（AI 会话标题就是首条输入）时换一句，没有别的就不重复。
  const usable = (list: UnnumberedEvidence[]) => list.map(e => terse(firstSentence(e.text), 60))
    .filter(q => comparable(q) && !repeats(comparable(q), comparable(title)));
  const mine = usable(entries.filter(e => e.role === "user")), others = usable(entries.filter(e => e.role !== "user"));
  // AI 会话按输入顺序取：最长的常是贴进去的日志或工具自动插入的提示，不是用户的意思。
  const excerpt = (primary.isSession ? undefined : informative(mine) ?? informative(others))
    ?? mine[0] ?? others[0] ?? "";
  return {
    id, t_start: toLocalIso(a.start), t_end: toLocalIso(a.end), active_seconds: a.seconds,
    active_intervals: activeIntervals(a.spans),
    title, ...(conversation ? { title_kind: "conversation" } : {}), excerpt, sources: [...new Set(apps.map(app => app.source))], apps,
    record_ids: recordIds, project_id: a.activity.projectId,
    ...(threads.size === 1 ? { thread_id: [...threads][0]! } : {}), ...(briefTalk(a, until) && { quiet: true as const }),
  };
}

export function dayDrafts(hub: HubDB, start: number, end: number, window: DraftWindow,
  date = localDateString(start), limit?: number): DraftItem[] {
  if (window.cutoff !== undefined && window.cutoff >= end - 1) return [];
  const { ownership } = reviewAttribution(hub, date, start, end);
  const rows = loadRecords(hub, start, end, readGeneral(hub).language, ownership, { ...window, includeRelated: window.cutoff === undefined });
  const candidates = draftCandidates(rows, audioDeviceGroup(hub));
  const selected = limit === undefined ? candidates : limitCandidates(candidates, undefined, limit);
  // Drafts display members, not dependencies from other overlapping activities.
  // Linked replies and chat copies are attached to their owner by loadRecords.
  // Keep the original window order for segments assembled from several pieces.
  const order = new Map(rows.map((row, index) => [row, index]));
  return selected.map(a => {
    const own = a.primary.length < 2 ? a.primary : [...a.primary].sort((x, y) => order.get(x)! - order.get(y)!);
    const members = recordsInPiece(own, a);
    return draftItem(a, segmentId(a), [...new Set(members.map(r => r.id))], end);
  });
}

/** Find displayed segments in which the user actually participated, including multi-record conversations. */
export function participatingSpans(hub: HubDB, start: number, end: number, lang: Lang,
  items: readonly (StoredReviewItem | DraftItem)[]): Span[] {
  const candidates = items.filter(item => item.kind !== "focus").map(item => ({
    span: [Date.parse(item.t_start), Date.parse(item.t_end)] as Span,
    members: item.record_ids ?? ("evidence" in item ? item.evidence?.map(ref => ref.id) ?? [] : []),
  }));
  const only = [...new Set(candidates.flatMap(({ members }) => members))];
  if (!only.length) return [];
  const rows = loadRecords(hub, start, end, lang, new Map(), { only, covered: new Set(), includeRelated: true });
  recordedVoices(rows, audioDeviceGroup(hub));
  const speakers = new Set(rows.filter(record => record.userSpoke || record.evidence.some(e => e.role === "user")).map(r => r.id));
  return unionSpans(candidates.flatMap(({ span, members }) => members.some(id => speakers.has(id)) ? [span] : []));
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && a.every(id => b.includes(id));

type Checkpoint = {
  candidate: Candidate; snapshot: PolishedSegment; conversation?: ReturnType<ConversationReview>;
};

/** Match by the original checkpoint, not the model's positional key. Even a
 * non-overlapping receipt can extend a turn, change its owner or split a day. */
export function unchangedReviewIds(before: Checkpoint[], after: Checkpoint[], arrivals: readonly (readonly [number, number])[]) {
  const current = new Map(after.map(entry => [entry.snapshot.id, entry]));
  const signature = ({ snapshot, conversation, candidate }: Checkpoint) => JSON.stringify([
    snapshot, conversation, candidate.spans, candidate.activity.kind, candidate.activity.projectId, candidateClaims(candidate),
  ]);
  const unchanged = new Set<string>();
  for (const entry of before) {
    const { start, end, id } = entry.snapshot;
    const next = current.get(id);
    if (!next || arrivals.some(([from, to]) => from <= end && to >= start)) continue;
    if (signature(entry) === signature(next)) unchanged.add(id);
  }
  return unchanged;
}

function checkpoint(candidate: Candidate, overlapping: ReviewRecord[], reviewConversation?: ConversationReview): Checkpoint {
  const anchor = segmentId(candidate);
  const members = recordMembership(candidate, overlapping);
  return { candidate, conversation: reviewConversation?.(members, candidate.activity.combinedAudio ? candidate.primary : undefined), snapshot: {
    id: anchor, anchor, start: candidate.start, end: candidate.end,
    record_ids: [...new Set(members.map(r => r.id))],
    dependencies: [...new Set(overlapping.map(r => r.id))],
    activity: createHash("sha256").update(candidate.activity.key).digest("hex").slice(0, 16),
  } };
}

function matchCheckpoints(candidates: Checkpoint[], detail: ReviewDetail | null, retained: ReviewItem[],
  withdrawn: ReadonlySet<string>, legacyOmitted: ReadonlySet<string>, retryExhausted: boolean, checkConversations: boolean) {
  const retainedById = new Map(retained.map(item => [item.id, item]));
  const priorItems = new Map((detail?.items ?? []).map(item => [item.id, item]));
  const previous: PolishedSegment[] = detail?.polished_segments ?? (detail?.items ?? [])
    .filter(item => Array.isArray(item.record_ids) || retainedById.has(item.id))
    .map(item => ({
      id: item.id, anchor: item.id, start: Date.parse(item.t_start), end: Date.parse(item.t_end),
      record_ids: item.record_ids ?? reviewMembership(item), dependencies: item.record_ids ?? reviewMembership(item),
      model_dependencies: detail?.record_ids,
    }));
  const ownerId = (segment: PolishedSegment) => segment.item_id ?? segment.id;
  const mergedOwners = new Set(previous.flatMap(part => part.item_id ?? []));
  // Exact anchors win even when a late record splits a segment. Otherwise preserve the
  // old ID on the first overlapping piece with surviving members (including a deleted anchor).
  const matched = new Map<PolishedSegment, PolishedSegment>();
  const unused = new Set(previous.filter(entry => !retainedById.has(ownerId(entry))));
  const byId = new Map([...unused].map(entry => [entry.id, entry]));
  const byAnchor = new Map([...unused].map(entry => [entry.anchor, entry]));
  for (const index of [byId, byAnchor]) {
    for (const { snapshot } of candidates) {
      const old = index.get(snapshot.anchor);
      if (old && unused.has(old) && !matched.has(snapshot)) {
        matched.set(snapshot, old);
        unused.delete(old);
      }
    }
  }
  for (const { snapshot, candidate } of candidates) {
    if (matched.has(snapshot)) continue;
    // Concurrent activities can share hundreds of background messages.
    // Only surviving primary material can carry the old edit or retry ID.
    const old = [...unused].find(entry => {
      if (entry.start > snapshot.end || entry.end < snapshot.start) return false;
      const owner = priorItems.get(ownerId(entry));
      const claims = owner && detail?.item_claims?.[itemClaimKey(owner)];
      if (!claims && entry.activity && entry.activity !== snapshot.activity) return false;
      return candidate.primary.some(r => entry.record_ids.includes(r.id) && (!claims || claims[r.id]));
    });
    if (old) { matched.set(snapshot, old); unused.delete(old); }
  }

  // A carried row can still own an ID from an earlier anchor. A newly
  // uncovered piece of that anchor must not share its edit/retry identity.
  const occupied = new Set([...retainedById.keys(), ...previous.filter(part => retainedById.has(ownerId(part))).map(part => part.id),
    ...[...matched.values()].map(part => part.id)]);
  for (const { snapshot } of candidates) {
    if (matched.has(snapshot)) continue;
    while (occupied.has(snapshot.id)) snapshot.id += `:${snapshot.start}`;
    occupied.add(snapshot.id);
  }

  const unchanged = new Set<PolishedSegment>();
  for (const { candidate, snapshot, conversation } of candidates) {
    const old = matched.get(snapshot);
    if (!old) continue;
    snapshot.id = old.id;
    const oldClaims = detail?.item_claims?.[itemClaimKey({ id: old.id, t_start: toLocalIso(old.start) })];
    const merged = mergedOwners.has(ownerId(old));
    const current = conversation === "waiting" ? undefined : conversation;
    if (!withdrawn.has(ownerId(old)) && old.start === snapshot.start && old.end === snapshot.end &&
        sameIds(old.record_ids, snapshot.record_ids) &&
        (!detail?.polished_segments || sameIds(old.dependencies, snapshot.dependencies)) &&
        // Checkpoints written before the activity was kept are taken as unchanged rather than written again.
        (old.activity === undefined || old.activity === snapshot.activity) &&
        (!checkConversations || (old.conversation_summary?.id === current?.id && old.conversation_summary?.version === current?.version)) &&
        // During a retry the claims still describe the last readable text.
        (old.failure || merged || !oldClaims || JSON.stringify(oldClaims) === JSON.stringify(candidateClaims(candidate)))) unchanged.add(old);
  }
  const incompleteGroups = new Set(previous.filter(part => !unchanged.has(part) || part.pending || part.failure).map(ownerId));
  const preserved: Checkpoint[] = [], pending: Checkpoint[] = [];
  for (const entry of candidates) {
    const { snapshot } = entry, old = matched.get(snapshot);
    if (old && unchanged.has(old) && !incompleteGroups.has(ownerId(old)) &&
        (old.outcome || priorItems.has(ownerId(old)))) {
      snapshot.model_dependencies = old.model_dependencies;
      snapshot.outcome = old.outcome;
      snapshot.omission_reason = old.omission_reason;
      snapshot.item_id = old.item_id;
      snapshot.conversation_summary = old.conversation_summary;
      preserved.push(entry);
    } else if (!old && !entry.conversation && snapshot.record_ids.every(id => legacyOmitted.has(id))) {
      // Diaries written before there were checkpoints cannot tell us why a row was omitted.
      snapshot.outcome = "omitted";
      preserved.push(entry);
    } else {
      snapshot.pending = true;
      if (entry.conversation === "waiting" || !checkConversations && old?.waiting_for_summary) snapshot.waiting_for_summary = true;
      if (old && unchanged.has(old) && old.failure) {
        snapshot.failure = retryExhausted ? { ...old.failure, count: 0 } : old.failure;
      }
      pending.push(entry);
    }
  }
  const keep = new Map(preserved.map(({ snapshot, candidate }) => [ownerId(snapshot), candidate.activity.projectId]));
  const items = [...priorItems.values()].flatMap(item => keep.has(item.id) && !retainedById.has(item.id)
    ? [{ ...item, project_id: keep.get(item.id) ?? null }] : []);
  const discussions = new Set(preserved.filter(({ candidate }) => substantiveConversation(candidate)).map(({ snapshot }) => ownerId(snapshot)));
  for (const item of items) if (discussions.has(item.id)) delete item.quiet;
  const carried = previous.filter(segment => !segment.pending && retainedById.has(ownerId(segment))).map(segment => ({ ...segment }));
  return { preserved, carried, pending, items, previous };
}

type ReviewAttribution = ReturnType<typeof reviewAttribution>;

// Older diaries included concurrent point turns and incoming messages as
// context. Reserving the main activity removes its time from the next cut,
// which can make that same context look like new work. It has no ownership:
// never use it to reserve time or as proof that a new reply was processed.
function reservedContext(detail: ReviewDetail | null, retained: ReviewItem[], attribution: ReviewAttribution) {
  const claims = detail?.item_claims;
  if (!retained.length || !claims || !detail.polished_segments) return;
  const members = new Map(retained.filter(item => attribution.reusable.has(item.id) && Object.keys(claims[itemClaimKey(item)] ?? {}).length)
    .map(item => [item.id, new Set(item.record_ids)]));
  const context = new Set<string>();
  for (const part of detail.polished_segments) {
    const known = members.get(part.item_id ?? part.id);
    if (known && part.outcome === "polished" && !part.pending) {
      for (const id of part.record_ids) if (known.has(id)) context.add(id);
    }
  }
  for (const group of Object.values(claims)) for (const id of Object.keys(group)) context.delete(id);
  for (const part of detail.polished_segments) {
    context.delete((part.anchor ?? part.id).split(":", 1)[0]!);
    if (part.pending) for (const id of part.record_ids) context.delete(id);
  }
  return context;
}

function alreadyIncluded(candidate: Candidate, context?: ReadonlySet<string>) {
  if (!context?.size) return false;
  return candidate.primary.every(r => {
    if (r.userAssigned || r.corrected) return false;
    if (SKELETON_SOURCES.has(r.source)) return true;
    if (r.isSession ? r.start !== r.end : !isMessage(r) || r.answered || r.evidence.some(e => e.role === "user")) return false;
    return context.has(r.id) && (r.related ?? []).every(p => context.has(p.id) && !p.userAssigned && !p.corrected);
  });
}

/** An ID in a neighboring activity or in another slice of a long recording
 * doesn't account for the original occurrence. Reserve only the original
 * material, then cut the remainder so late records can still get their own row. */
function planWithPublished<Plan extends { candidates: Checkpoint[] }>(
  detail: ReviewDetail | null, attribution: ReviewAttribution,
  build: (ownership: ReviewOwnership, excluded: Set<string>, context?: ReadonlySet<string>) => Plan,
  checkConversations: boolean, retryExhausted = false, legacyOmitted: ReadonlySet<string> = new Set(),
) {
  const ownership = new Map(attribution.ownership), retained = [...attribution.retained];
  const reusable = new Map(attribution.reusable), withdrawn = new Set(attribution.withdrawn);
  const edited = new Set([...reusable].flatMap(([id, row]) => row.edited ? [id] : []));
  const reserve = (id: string) => {
    const old = reusable.get(id)!;
    reusable.delete(id);
    retained.push(old.item);
    for (const [member, spans] of Object.entries(old.claims)) {
      ownership.set(member, [...ownership.get(member) ?? [], ...spans]);
    }
  };
  // Citations on their own do not establish the complete membership of a
  // pre-checkpoint diary. Keep its text without minting edit permissions.
  for (const [id, { item }] of reusable) if (!isTimelineItem(item)) reserve(id);
  const excluded = new Set<string>();
  for (;;) {
    const plan = build(ownership, excluded, reservedContext(detail, retained, attribution));
    if (excluded.size) for (const item of detail?.items ?? []) {
      if (item.evidence?.length && [...reviewInputs(item, detail).ids].some(id => excluded.has(id))) {
        withdrawn.add(item.id);
        reusable.delete(item.id);
        const index = retained.findIndex(row => row.id === item.id);
        if (index >= 0) retained.splice(index, 1);
      }
    }
    const match = matchCheckpoints(plan.candidates, detail, retained, withdrawn,
      legacyOmitted, retryExhausted, checkConversations);
    const kept = new Set(match.items.map(item => item.id));
    const candidateIds = new Set(plan.candidates.map(({ snapshot }) => snapshot.id));
    const replacements = new Map<string, ReviewItem[]>();
    const claims = new Map<Candidate, RecordClaims>();
    const before = retained.length;
    const pendingAudio = new Set<string>(), pendingWork = new Set<string>();
    for (const { candidate } of match.pending) {
      const ids = candidate.activity.kind === "speech" ? pendingAudio : pendingWork;
      for (const record of candidate.primary) ids.add(record.id);
    }
    for (const [id, old] of reusable) {
      if (kept.has(id)) continue;
      const destinations = match.pending.filter(({ candidate, snapshot }) => {
        if (!old.item.record_ids.every(member => snapshot.record_ids.includes(member)) ||
            !old.item.evidence.every(ref => snapshot.record_ids.includes(ref.id)) || old.edited && snapshot.id !== id) return false;
        const next = claims.get(candidate) ?? candidateClaims(candidate);
        claims.set(candidate, next);
        return Object.entries(old.claims).every(([member, spans]) => spans.every(([from, to]) =>
          next[member]?.some(([a, b]) => a <= from && b >= to)));
      });
      if (destinations.length === 1) {
        const { snapshot, candidate } = destinations[0]!;
        // A later explicit reversal takes precedence over showing a previous
        // answer when the rewrite fails.
        const primary = candidate.primary.flatMap(record =>
          record.evidence.filter(entry => evidenceInPiece(entry, record, candidate)));
        if (contradictsSession(primary, old.item.title, old.item.description)) {
          withdrawn.add(id);
          reusable.delete(id);
          continue;
        }
        // On a missed answer we keep the old item and all its checkpoints.
        // An unrelated piece can claim one of their IDs via an earlier anchor.
        if (id !== snapshot.id && candidateIds.has(id) || match.previous.some(part =>
            part.item_id === id && part.id !== snapshot.id && candidateIds.has(part.id))) {
          reserve(id);
          continue;
        }
        const key = snapshot.id;
        const rows = replacements.get(key) ?? [];
        rows.push(old.item);
        replacements.set(key, rows);
        continue;
      }
      // Older automatic segments could claim a whole meeting along with a task.
      // Only retire that grouping once both activities have independent replacements.
      if (!old.edited && old.item.record_ids.some(member => pendingAudio.has(member)) &&
          old.item.record_ids.some(member => pendingWork.has(member) && old.claims[member])) {
        withdrawn.add(id);
        reusable.delete(id);
        continue;
      }
      reserve(id);
    }
    // An edit about the first activity must not become the description of
    // several previously separate, published activities at day close.
    for (const rows of replacements.values()) {
      if (rows.length > 1 && rows.some(item => edited.has(item.id))) for (const item of rows) reserve(item.id);
    }
    // Every additional pass has permanently reserved at least one old item.
    if (retained.length === before) return { ...plan, ...match, retained, ownership, replacements, edited,
      withdrawn, excluded, reserved: retained.filter(item => !attribution.retained.includes(item)) };
  }
}

/** The replacement's retry budget belongs to its new inputs. Until it succeeds,
 * publish only the earlier text, original citations and original dependencies.
 * Unsent work has no retry count and keeps its original checkpoint unchanged. */
export function keepPublishedOnRetry(plan: {
  replacements: Map<string, ReviewItem[]>; previous: PolishedSegment[];
}, snapshots: PolishedSegment[]) {
  const items: ReviewItem[] = [];
  const saved = snapshots.flatMap(snapshot => {
    const old = snapshot.pending && plan.replacements.get(snapshot.id);
    if (!old) return [snapshot];
    items.push(...old);
    const owners = new Set(old.map(item => item.id));
    const prior = plan.previous.filter(part => owners.has(part.item_id ?? part.id));
    if (!snapshot.failure) return prior;
    const original = prior.find(part => part.id === snapshot.id);
    if (!original) return [...prior, snapshot];
    const { pending: _pending, ...attempt } = snapshot;
    return [...prior.filter(part => part !== original), { ...attempt, model_dependencies: original.model_dependencies ??
      plan.previous.flatMap(part => part.dependencies) }];
  });
  return { items, snapshots: saved };
}

function refreshRetainedConversations(hub: HubDB, retained: ReviewItem[], carried: PolishedSegment[],
  detail: ReviewDetail | null, review?: ConversationReview) {
  const refreshed: string[] = [];
  if (!review || !carried.some(segment => segment.conversation_summary)) return { retained, refreshed };
  const byItem = new Map(carried.filter(segment => segment.conversation_summary).map(segment => [segment.item_id ?? segment.id, segment]));
  const records = hub.db.prepare<[string], { id: string; source: string; corrected: number }>(`
    SELECT r.id,r.source,(${newestCorrection("r.id")}) IS NOT NULL AS corrected
    FROM json_each(?) member CROSS JOIN records r ON r.id=member.value WHERE ${publicRecord} AND ${eligibleDistillRoot}
  `);
  return { refreshed, retained: retained.map(item => {
    const checkpoint = byItem.get(item.id);
    if (!checkpoint) return item;
    const members = records.all(JSON.stringify(reviewMembership(item))).map(r => ({ ...r, corrected: !!r.corrected }));
    const claims = detail?.item_claims?.[itemClaimKey(item)];
    const primary = claims ? members.filter(r => claims[r.id]) : [];
    const current = review(members, primary.length && primary.every(r => AUDIO_SOURCES.has(r.source)) ? primary : undefined);
    if (!current || current === "waiting" || current.version === checkpoint.conversation_summary?.version) return item;
    refreshed.push(item.id);
    checkpoint.conversation_summary = { id: current.id, version: current.version };
    checkpoint.model_dependencies = [...new Set([...checkpoint.dependencies, ...current.recordIds])];
    return { ...item, title: current.title, description: current.description };
  }) };
}

export const MAX_POLISH_FAILURES = 3;
const canRetryPolish = ({ snapshot, conversation }: Checkpoint) =>
  conversation !== "waiting" && (conversation !== undefined || (snapshot.failure?.count ?? 0) < MAX_POLISH_FAILURES);

/** Cut the full day locally. An explicit boundary keeps later activity in its own draft until day close. */
export function incrementalReview(hub: HubDB, start: number, now: number, detail: ReviewDetail | null,
  attribution = reviewAttribution(hub, localDateString(start), start, now + 1, detail),
  excludeIgnored = false, organizeThrough?: number, reviewConversation?: ConversationReview) {
  const savedBoundaries = detail?.organize_boundaries ?? [];
  const boundaries = [...new Set(organizeThrough === undefined ? savedBoundaries : [...savedBoundaries, organizeThrough])]
    .filter(at => at > start && at <= now + 1).sort((a, b) => a - b);
  const cuts = [...new Set([start, ...boundaries, now + 1])];
  const normalizeDevice = audioDeviceGroup(hub);
  const lang = readGeneral(hub).language;
  const legacyOmitted = new Set(detail?.polished_segments ? [] : detail?.omitted_record_ids);
  const windowsAt = cuts.slice(1).map((end, index) => readWindow(hub, start, end, lang, attribution.ownership, {
    from: cuts[index]!, covered: new Set(), includeRelated: true, excludeIgnored,
  }));
  const matched = planWithPublished(detail, attribution, (ownership, excluded, context) => {
    const windows = windowsAt.map(cut => {
      const rows = cut(ownership, excluded);
      return { rows, candidates: draftCandidates(rows, normalizeDevice).filter(a => !alreadyIncluded(a, context)) };
    });
    const candidates = windows.flatMap(({ rows, candidates }) =>
      candidates.map(candidate => checkpoint(candidate, overlappingRecords(rows, candidate), reviewConversation)));
    return { windows, candidates };
  }, !!reviewConversation, false, legacyOmitted);
  const { pending, retained, ownership, candidates, windows } = matched;
  const kept = refreshRetainedConversations(hub, retained, matched.carried, detail, reviewConversation);
  const items = [...matched.items, ...kept.retained];
  const preserved = [...matched.preserved.map(entry => entry.snapshot), ...matched.carried];
  const covered = new Set(candidates.flatMap(({ snapshot }) => snapshot.record_ids));
  const otherIds = hub.db.prepare<[number, number], { id: string; t_start_ms: number; t_end: string | null }>(
    "SELECT id,t_start_ms,t_end FROM records WHERE t_start_ms>=? AND t_start_ms<? ORDER BY t_start_ms,id"
  ).all(start, now + 1).filter(row => {
    if (covered.has(row.id)) return false;
    const spans = ownership.get(row.id);
    const end = Math.min(now + 1, Math.max(row.t_start_ms, Date.parse(row.t_end ?? "") || row.t_start_ms));
    return !spans || unclaimedSpans(row.t_start_ms, end, spans).length > 0;
  }).map(row => row.id);
  const retries = pending.filter(({ snapshot }) => snapshot.failure && matched.replacements.has(snapshot.id));
  const omittedIds = (items: ReviewItem[], snapshots: PolishedSegment[]) => {
    const processed = new Set(snapshots.map(snapshot => snapshot.id));
    // A failed rewrite shows the earlier row instead of its draft. The late
    // inputs still need a route through the day's unlisted records.
    const visible = new Set([...items.flatMap(reviewMembership), ...pending
      .filter(entry => !processed.has(entry.snapshot.id) && !retries.includes(entry)).flatMap(({ snapshot }) => snapshot.record_ids)]);
    return [...new Set([...otherIds, ...snapshots.flatMap(segment => segment.record_ids),
      ...retries.flatMap(({ snapshot }) => snapshot.record_ids)])].filter(id => !visible.has(id));
  };
  const quietBefore = now - SEGMENT_QUIET_MS;
  const eligible = pending.filter(({ candidate }) => candidate.primary.every(record =>
    [record, ...record.related ?? []].every(part => organizeThrough === undefined
      ? part.lastActivity < quietBefore : part.start < organizeThrough && part.lastActivity <= organizeThrough)))
    .filter(canRetryPolish);
  const { first, repeats } = eligible.length > MAX_REVIEW_CANDIDATES
    ? prioritizeDistinct(eligible, entry => entry.candidate) : { first: eligible, repeats: [] };
  const ready = [...first, ...repeats].slice(0, MAX_REVIEW_CANDIDATES);
  const readyByCandidate = new Map(ready.map(entry => [entry.candidate, entry.snapshot]));

  return {
    items, ready, preserved, pending, omittedIds, boundaries, refreshed: kept.refreshed, moreReady: eligible.length > ready.length,
    replacements: matched.replacements, previous: matched.previous, withdrawn: matched.withdrawn, excluded: matched.excluded,
    retryItems: retries.flatMap(({ snapshot }) => matched.replacements.get(snapshot.id)!),
    eligibleCount: eligible.length,
    drafts: () => pending.map(({ candidate, snapshot }) => draftItem(candidate, snapshot.id, snapshot.record_ids, now)),
    segments: () => windows.flatMap(({ rows, candidates }) => {
      const selected = candidates.filter(candidate => readyByCandidate.has(candidate));
      return reviewSegments(rows, selected, POLISH_EVIDENCE_PER_SEGMENT)
        .map((segment, i) => ({ ...segment, id: readyByCandidate.get(selected[i]!)!.id }));
    }).map((segment, i) => ({ ...segment, key: `a${i + 1}` })),
  };
}

/** `retryExhausted` is a person asking for a past day again: segments that used up their retries get a fresh budget; written ones stay as they are. */
export function closingReview(hub: HubDB, start: number, end: number, detail: ReviewDetail | null,
  attribution = reviewAttribution(hub, localDateString(start), start, end, detail), lang = readGeneral(hub).language,
  retryExhausted = false, reviewConversation?: ConversationReview) {
  // Being nearby in the previous prompt does not make a short message a
  // previously published activity. Only the anchor and its own material count.
  const knownMembers = new Set(detail?.polished_segments?.map(segment => (segment.anchor ?? segment.id).split(":", 1)[0]!));
  for (const { claims } of attribution.reusable.values()) for (const id of Object.keys(claims)) knownMembers.add(id);
  // Live polish has no display cap. On the first nightly close an oversized
  // list still needs the normal ranking, including its longest activity. Do
  // not reserve all the *unselected* short rows at the expense of that list.
  const reusable = new Map(attribution.reusable);
  const closed = detail?.overview_closed || Date.parse(detail?.cutoff ?? "") >= Date.parse(detail?.day_end ?? "");
  if (!closed) for (const quiet of [false, true]) {
    const group = [...reusable.values()].filter(({ item }) => !!item.quiet === quiet);
    if (group.length > MAX_REVIEW_SEGMENTS) {
      for (const { item, edited } of group) if (!edited) reusable.delete(item.id);
    }
  }
  const cut = readWindow(hub, start, end, lang, attribution.ownership);
  let firstCut: ReviewRecord[] | undefined;
  const { rows, selected, overlaps, ...match } = planWithPublished(detail, { ...attribution, reusable }, (ownership, excluded, context) => {
    const rows = cut(ownership, excluded);
    // A note added to a past day already has its own draft. Carry it through
    // the full-day cut without changing the thresholds for partial previews.
    if (!firstCut && end >= localDayStartAt(start, 1)) {
      const seen = new Set([...(detail?.record_ids ?? []), ...(detail?.omitted_record_ids ?? [])]);
      for (const row of rows) if (pointNote(row) && !seen.has(row.id)) knownMembers.add(row.id);
    }
    firstCut ??= rows;
    const { selected, overlaps, omittedRecordIds, dependencyRecordIds } = planRows(hub, rows, 30, knownMembers, excluded, context);
    const candidates = selected.map(candidate => checkpoint(candidate, overlaps.get(candidate)!, reviewConversation));
    return { rows, selected, overlaps, candidates, omittedRecordIds, dependencyRecordIds };
  }, !!reviewConversation, retryExhausted);
  const ready = match.pending.filter(canRetryPolish);
  const kept = refreshRetainedConversations(hub, match.retained, match.carried, detail, reviewConversation);
  const segments = reviewSegments(rows, selected, undefined, { overlaps,
    ready: new Map(ready.map(({ candidate, snapshot }) => [candidate, snapshot.id])) });
  const published = new Set([...match.items.filter(item => reusable.has(item.id)).map(item => item.id),
    ...match.replacements.keys()]);
  const pointResults = new Set(match.candidates.flatMap(({ candidate, snapshot }) =>
    !candidate.seconds && summaryEligible(candidate) ? [snapshot.item_id ?? snapshot.id] : []));
  const continuations = new Map<string, { item: ReviewItem; claims: RecordClaims }>();
  const full = [...match.items, ...kept.retained].filter(i => !i.quiet && i.kind !== "focus").length >= MAX_REVIEW_SEGMENTS;
  for (const s of segments) {
    const r = s.primary[0]!;
    if (!pointResults.has(s.id) || s.primary.length !== 1 || !r.session || !r.previousInput || r.userAssigned || r.corrected ||
        !r.evidence.filter(e => e.role === "user").every(e => /^(?:继续(?:吧)?|continue|go ahead|go on|proceed)[。！!.\s]*$/iu.test(e.text)) ||
        !r.related?.length || r.related.some(p => !p.replyOnly || p.userAssigned || p.corrected || p.device !== r.device)) continue;
    const owners = [...reusable.values()].filter(entry => entry.session === r.session && entry.device === r.device &&
      entry.claims[r.previousInput!]);
    const owner = owners[0];
    if (owners.length !== 1 || !owner || owner.edited || owner.item.quiet || !isTimelineItem(owner.item) ||
        s.start < Date.parse(owner.item.t_end) || s.start - Date.parse(owner.item.t_end) > 30 * MINUTE ||
        [r, ...r.related].some(p => p.projectId && owner.item.project_id && p.projectId !== owner.item.project_id)) continue;
    continuations.set(s.id, owner);
    // A one-platform patch can finish a multi-platform release. When the
    // result has to share the old row, include that turn's previous receipt
    // as context. It can never count as proof of the new release.
    if (full && s.evidence.some(releaseReceipt)) {
      const receipt = firstCut?.filter(p => owner.claims[p.id] && !p.corrected && !p.userAssigned)
        .flatMap(p => p.evidence).findLast(e => owner.claims[e.reference.id] && Date.parse(e.at) < s.start && releaseReceipt(e));
      if (receipt) s.evidence.unshift({ ...receipt, secondary: true, key: "r0" });
    }
  }
  return { ...match, ...kept, ready, segments, published, pointResults, continuations };
}

export function closingDrafts(hub: HubDB, date: string, detail: ReviewDetail | null, corrections: () => TimelineCorrections) {
  const incomplete = new Set(detail?.polished_segments?.filter(segment => segment.pending || segment.failure || segment.waiting_for_summary)
    .map(segment => segment.id));
  if (!detail || !incomplete.size) return null;
  const start = Date.parse(detail.day_start ?? "");
  const end = Date.parse(detail.day_end ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const plan = closingReview(hub, start, end, detail, reviewAttribution(hub, date, start, end, detail, end, corrections()));
  const failed = plan.pending.filter(({ snapshot }) => incomplete.has(snapshot.id));
  const readable = failed.filter(({ candidate, snapshot }) => !plan.replacements.has(snapshot.id) &&
    candidate.primary.some(r => draftEntries(r, candidate, true).length));
  const limit = Math.max(0, MAX_REVIEW_SEGMENTS - detail.items.filter(item => !item.quiet && item.kind !== "focus").length);
  const shown = new Set(limit ? limitCandidates(readable.map(entry => ({ ...entry.candidate, entry })), undefined, limit).map(a => a.entry) : []);
  return {
    drafts: readable.filter(entry => shown.has(entry))
      // The existing late flag keeps a draft visible after its live day ends.
      .map(({ candidate, snapshot }): DraftItem => ({ ...draftItem(candidate, snapshot.id, snapshot.record_ids, end, true), late: true })),
    omitted: failed.filter(entry => !shown.has(entry)).flatMap(({ snapshot }) => snapshot.record_ids),
  };
}

export function reviewInput(hub: HubDB, start: number, end: number, gapMinutes = 30) {
  return reviewPlan(hub, start, end, gapMinutes).segments;
}

type ReviewSegment = ReturnType<typeof reviewInput>[number];
const requiresReply = (a: ReviewSegment) => !a.seconds && a.primary.some(draftResult) &&
  a.evidence.every(e => e.secondary || e.role !== "user" || requestOnly(e.text));

export function reviewMaterial(segments: ReviewSegment[], ready: readonly { snapshot: PolishedSegment }[] = []) {
  const missing = new Set(ready.filter(r => r.snapshot.failure?.reason === "missing").map(r => r.snapshot.id));
  const retryRefs = new Set(ready.filter(({ snapshot }) => snapshot.failure?.reason === "invalid_refs").map(({ snapshot }) => snapshot.id));
  const previous = new Map<string, string>();
  return segments.filter(a => a.evidence.length).map(a => {
    const continues = previous.get(a.activity.key);
    previous.set(a.activity.key, a.key);
    const evidence = a.evidence.map(({ reference: _reference, isSession: _isSession, audioTimed: _audioTimed, position, ...entry }) =>
      ({ ...entry, key: `${a.key}:${entry.key}`, ...(position === "within_batch" ? { at: undefined } : {}) }));
    return {
      key: a.key, kind: a.kind, start: toLocalIso(a.start).slice(11, 16), continues,
      project: dayDisplayName(a.projectName, MAX_DAY_SUMMARY_CHARS) ?? null, active_minutes: Math.round(a.seconds / 60),
      summary_eligible: summaryEligible(a), evidence,
      ...(missing.has(a.id) ? { retry: { reason: "missing" } } : retryRefs.has(a.id) ? { retry: { reason: "invalid_refs",
        primary_refs: evidence.filter((entry, i) => !entry.secondary && (!requiresReply(a) || substantiveReply(a.evidence[i]!))).map(entry => entry.key) } } : {}),
    };
  });
}

const singleLine = (text: string, limit: number) => {
  const line = text.trim();
  return line && Array.from(line).length <= limit && !/[\r\n\u2028\u2029]/u.test(line) ? line : null;
};

function summaryLine(text: string, lang: Lang): string | null {
  const line = redactString(text).text.replace(/\s*[\r\n\u2028\u2029]+\s*/gu, " ").trim();
  // 一句都放不下时按码点截，码点数不超过上限时按字数也一定不超。
  const fitted = fitSummary(line, lang);
  if (lang === "en") return fitted && !hasCjkLeakage(fitted) && summarySentences(fitted, lang) >= 2 ? fitted : null;
  return fitted ?? Array.from(line).slice(0, MAX_DAY_SUMMARY_CHARS).join("").trimEnd();
}

type PolishFailure = "missing" | "invalid_refs" | "invalid_text" | "unverified_omission";
type InvalidRefs = "unmatched" | "secondary_only";
type SegmentOutcome = { status: "polished"; reported_omission: boolean } | { status: "omitted"; reason: "request_only" | "empty" }
  | { status: "retry"; reason: PolishFailure; invalid_refs?: InvalidRefs };

function reviewResults(segments: ReviewSegment[], output: DayOutput, warn: (activity: string) => void, lang: Lang,
  conversations: ReadonlyMap<string, ConversationText>, replacements?: ReadonlyMap<string, ReviewItem[]>) {
  const written = new Map(output.items.map(item => [item.activity, item]));
  const omissions = new Map((output.omissions ?? []).map(item => [item.activity, item]));
  const conflicts = new Set<string>();
  for (const item of output.items) {
    const other = written.get(item.activity)!;
    if (other.title !== item.title || other.description !== item.description ||
        other.content !== item.content) conflicts.add(item.activity);
  }
  for (const item of output.omissions ?? []) {
    const other = omissions.get(item.activity)!;
    if (other.title !== item.title || other.description !== item.description || other.reason !== item.reason) conflicts.add(item.activity);
  }
  const outcomes = new Map<string, SegmentOutcome>();
  const result = segments.flatMap(a => {
    const local = conversations.get(a.id);
    const item = written.get(a.key), reported = omissions.get(a.key);
    // 同一轮的提问和回复有时被分别列为“只有请求”和“结果”。只采信直接引用实质回复的结果。
    const resolved = item?.content === "result" && reported?.reason === "request_only" && !a.verifiedOmission &&
      a.evidence.some(e => !e.secondary && substantiveReply(e) && item.refs.includes(`${a.key}:${e.key}`));
    const omission = resolved ? undefined : reported;
    // The source protocol has already excluded test sessions. A model's
    // mistaken classification cannot hide a cited reply from a real turn.
    const misclassified = omission?.reason === "excluded_session" && a.primary.some(draftResult);
    const reportsOmission = !local && !misclassified && (!item || !!omission || item.content === "request_only" || item.content === "empty");
    const reason = reportsOmission ? omission?.reason ?? item?.content : undefined;
    // The source text already proves a request-only segment, and a verified segment the model
    // skipped has nothing left to retry: asking again cannot change either answer.
    if (!local && a.verifiedOmission && (reason === a.verifiedOmission || !a.evidence.length ||
        a.verifiedOmission === "request_only" || !(item ?? omission))) {
      outcomes.set(a.id, { status: "omitted", reason: a.verifiedOmission });
      return [];
    }
    if (reportsOmission) warn(a.key);
    const fail = (reason: PolishFailure, invalidRefs?: InvalidRefs) => {
      outcomes.set(a.id, { status: "retry", reason, ...(invalidRefs ? { invalid_refs: invalidRefs } : {}) });
      if (!reportsOmission) warn(a.key);
      return [];
    };
    const candidate = local ?? item ?? omission;
    if (!candidate) return fail("missing");
    if (!local && (conflicts.has(a.key) || item && omission)) return fail("invalid_text");
    if (reason && !candidate.title.trim() && !candidate.description.trim()) return fail("unverified_omission");

    const limits = daySchema(lang).properties.items.items.properties;
    // Every list shows this as plain text, so a file name the model marked as code would keep its backticks.
    const plain = (text: string) => redactString(text).text.replace(/`([^`]+)`/g, "$1");
    const title = local?.title ?? singleLine(plain(candidate.title), limits.title.maxLength);
    const description = local?.description ?? singleLine(plain(candidate.description), limits.description.maxLength);
    if (!title || description === null || (!local && (!isReadableReviewItem({ title, description }) ||
        (lang === "en" && (hasCjkLeakage(title) || hasCjkLeakage(description)))))) return fail("invalid_text");
    // Keep a valid primary ref even when the response also contains a mistyped ref.
    const references = (item ?? omission)?.refs.flatMap(key => a.evidence.find(entry => `${a.key}:${entry.key}` === key) ?? []) ?? [];
    if (!local && leaksActivityKey(title + "\n" + description, a.evidence.filter(e => !e.secondary).map(e => e.text))) return fail("invalid_text");
    if (!local && (contradictsSession(a.evidence, title, description) ||
        overstatesRecovery(a.evidence, title, description))) return fail("invalid_text");
    if (!local && misclassified && !references.some(e => !e.secondary && substantiveReply(e))) return fail("unverified_omission");
    if (!local && !references.some(entry => !entry.secondary)) return fail("invalid_refs", references.length ? "secondary_only" : "unmatched");
    if (!local && requiresReply(a) && !references.some(e => !e.secondary && substantiveReply(e))) return fail("invalid_refs");
    const citedRecords = local ? a.records.filter(r => local.recordIds.includes(r.id)).map(({ id, source, title, at }) => ({ id, source, title, at }))
      : references.map(entry => entry.reference);
    const audioSources = a.activity.combinedAudio ? a.primary.map(({ id, source, title, at }) => ({ id, source, title, at })) : [];
    // As for a local merge, keep earlier citations only when their entire
    // occurrence has a single verified destination. Never use them to validate
    // a missing or invalid new citation above.
    const earlier = new Set(replacements?.get(a.id)?.flatMap(row => row.evidence.map(ref => ref.id)));
    const priorRefs = a.records.filter(r => earlier.has(r.id)).map(({ id, source, title, at }) => ({ id, source, title, at }));
    const evidence = [...new Map([...priorRefs, ...citedRecords, ...audioSources].map(ref => [ref.id, ref])).values()]
      .sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
    const cited = new Set(evidence.map(r => r.id));
    const apps = timelineApps(a.records.filter(r => cited.has(r.id)));
    const segment: ReviewItem = {
      id: a.id, title, description, t_start: toLocalIso(a.start), t_end: toLocalIso(a.end),
      active_seconds: a.seconds, sources: [...new Set(apps.map(r => r.source))], evidence,
      active_intervals: activeIntervals(a.spans),
      apps, record_ids: [...new Set(a.records.map(r => r.id))], project_id: a.activity.projectId,
      ...(local ? { conversation_summary: true } : {}),
      ...(reportsOmission && !substantiveConversation(a) ? { quiet: true } : {}),
    };
    outcomes.set(a.id, { status: "polished", reported_omission: reportsOmission });
    return [{ a, segment, partIds: [a.id], summaryKeys: !reportsOmission && summaryEligible(a) ? [a.key] : [] }];
  });
  return { result, outcomes };
}

export function composePolish(segments: ReviewSegment[], output: DayOutput, lang: Lang = "zh",
  conversations: ReadonlyMap<string, ConversationText> = new Map(), replacements?: ReadonlyMap<string, ReviewItem[]>) {
  const { result, outcomes } = reviewResults(segments, output, () => {}, lang, conversations, replacements);
  return { items: result.map(({ segment }) => segment), outcomes,
    item_claims: Object.fromEntries(result.map(({ a, segment }) => [itemClaimKey(segment), candidateClaims(a)])) };
}

export function composeReview(segments: ReviewSegment[], output: DayOutput, dayEnd: number, cutoff: string,
  omitted: string[], dependencies: string[], warn: (activity: string) => void = () => {}, lang: Lang = "zh",
  previous?: Pick<ReturnType<typeof closingReview>, "items" | "preserved" | "pending" | "retained" | "replacements" | "edited" | "published" | "continuations">,
  conversations: ReadonlyMap<string, ConversationText> = new Map()) {
  const reviewed = reviewResults(segments, output, warn, lang, conversations, previous?.replacements);
  const { outcomes } = reviewed;
  const parts = new Map<string, Checkpoint[]>();
  for (const entry of previous?.preserved ?? []) {
    const key = entry.snapshot.item_id ?? entry.snapshot.id;
    const group = parts.get(key) ?? [];
    group.push(entry);
    parts.set(key, group);
  }
  let result: { a: Candidate; segment: ReviewItem; partIds: string[]; summaryKeys: string[] }[] = [...reviewed.result];
  for (const item of previous?.items ?? []) {
    const group = parts.get(item.id);
    if (group?.length) {
      result.push({ a: group.map(entry => entry.candidate).reduce(mergedCandidate),
        segment: item, partIds: group.map(entry => entry.snapshot.id), summaryKeys: [] });
    }
  }
  result.sort((a, b) => a.a.start - b.a.start);
  const unfinished = previous?.pending.filter(({ snapshot }) => {
    const outcome = outcomes.get(snapshot.id);
    return !outcome || outcome.status === "retry";
  }) ?? [];
  const dayStart = localDayStartAt(dayEnd, -1);
  const reserved = [...previous?.retained.filter(item => {
    const at = Date.parse(item.t_start);
    return at >= dayStart && at < dayEnd;
  }) ?? [], ...unfinished.flatMap(({ snapshot }) => previous?.replacements.get(snapshot.id) ?? [])];
  const published = previous?.published ?? new Set<string>();
  const space = (quiet: boolean) => MAX_REVIEW_SEGMENTS - reserved.filter(item => !!item.quiet === quiet).length;
  // A rewrite can move between the main and collapsed lists. When either
  // change would cost an existing row its place, keep the original placement.
  if ([true, false].some(quiet =>
    result.filter(row => published.has(row.segment.id) && !!row.segment.quiet === quiet).length > space(quiet))) {
    for (const row of reviewed.result) {
      const prior = previous?.replacements.get(row.segment.id);
      if (!prior) continue;
      if (prior.every(item => item.quiet)) {
        row.segment.quiet = true;
        row.summaryKeys = [];
      } else delete row.segment.quiet;
    }
  }
  // 模型省略中间候选后可能产生新的相邻段；同事项按相同规则兜底，不凭项目猜事项。
  for (let i = 0; i + 1 < result.length;) {
    const x = result[i]!;
    const j = result.findIndex((item, k) => k > i && item.a.activity.key === x.a.activity.key);
    if (j < 0 || !neighbors(result, i, j, r => r.a)) { i++; continue; }
    const y = result[j]!;
    if (x.segment.quiet !== y.segment.quiet || previous?.edited.has(x.segment.id) || previous?.edited.has(y.segment.id) ||
        x.segment.conversation_summary || y.segment.conversation_summary || !canMerge(x.a, y.a, 30 * MINUTE) ||
        unfinished.some(({ candidate }) => candidate.start >= x.a.end && candidate.end <= y.a.start)) { i++; continue; }
    const superseded = conflictsWithRelease([y.segment.title, y.segment.description], x.segment.title + "\n" + x.segment.description);
    const preferred = !superseded && x.a.seconds >= y.a.seconds ? x.segment : y.segment;
    const other = preferred === x.segment ? y.segment : x.segment;
    x.a = { ...x.a, ...mergedCandidate(x.a, y.a) };
    const apps = [...new Map([...x.segment.apps, ...y.segment.apps].map(a => [JSON.stringify(a), a])).values()];
    x.segment = { ...x.segment, title: preferred.title,
      description: superseded ? preferred.description : mergedDescription(preferred.description, other.description, lang),
      t_end: y.segment.t_end, active_seconds: x.a.seconds, apps,
      active_intervals: activeIntervals(x.a.spans),
      sources: [...new Set([...x.segment.sources, ...y.segment.sources])],
      record_ids: [...new Set([...x.segment.record_ids, ...y.segment.record_ids])],
      evidence: [...new Map([...x.segment.evidence, ...y.segment.evidence].map(e => [e.id, e])).values()] };
    x.summaryKeys.push(...y.summaryKeys);
    x.partIds.push(...y.partIds);
    result.splice(j, 1);
    // 合并后的覆盖率可能让前一对也满足条件。
    i = Math.max(0, i - 1);
  }
  // A successful checkpoint outside the display budget has no published row.
  // Only reserve spaces for rows that people could actually read.
  // A rejected answer should not cost a high-ranking activity its slot.
  // Rank it while a retry remains, without publishing any provisional text.
  // Replacements already occupy their previous row in reserved.
  const retrying = unfinished.filter(({ snapshot }) => outcomes.get(snapshot.id)?.status === "retry" &&
    (snapshot.failure?.count ?? 0) + 1 < MAX_POLISH_FAILURES && !previous?.replacements.has(snapshot.id));
  const select = (quiet: boolean) => {
    const room = space(quiet);
    const pool = result.filter(row => !!row.segment.quiet === quiet);
    if (pool.length + (quiet ? 0 : retrying.length) <= room) return pool;
    const rank = (rows: typeof result, limit: number) => {
      if (quiet) return rows.sort((x, y) => byImportance(x.a, y.a)).slice(0, limit);
      const choices = [...rows.map(r => ({ ...r.a, result: r })),
        ...retrying.map(({ candidate }) => ({ ...candidate, result: undefined }))];
      const activitySeconds = new Map<string, number>();
      for (const a of choices) activitySeconds.set(a.activity.key, (activitySeconds.get(a.activity.key) ?? 0) + a.seconds);
      const leading = [...activitySeconds].sort((a, b) => b[1] - a[1])[0]?.[0];
      return limitCandidates(choices, leading, limit).flatMap(r => r.result ?? []);
    };
    const kept = pool.filter(row => row.partIds.some(id => published.has(id)));
    // An older archive may already exceed today's limit. Carry those rows
    // without granting extra slots to any newly arriving records.
    if (kept.length >= room) return kept;
    return [...kept, ...rank(pool.filter(row => !kept.includes(row)), room - kept.length)];
  };
  const selected = new Set([...select(false), ...select(true)]);
  // All slots can already belong to published rows. A bare "continue" and
  // its cited reply can still finish the same turn without replacing another
  // activity, extending presence or erasing the earlier citations.
  const updates = new Map<string, ReviewItem>(), attached = new Map<string, string>();
  const addedClaims: Record<string, RecordClaims> = {};
  for (const row of result) {
    if (selected.has(row) || row.segment.quiet || row.partIds.length !== 1) continue;
    const target = previous?.continuations.get(row.segment.id);
    if (!target) continue;
    const old = updates.get(target.item.id) ?? reserved.find(item => item.id === target.item.id) ??
      [...selected].find(r => r.segment.id === target.item.id)?.segment;
    if (!old || old.quiet || !row.segment.evidence.some(ref =>
      row.a.primary[0]?.related?.some(reply => reply.id === ref.id && reply.evidence.some(substantiveReply)))) continue;
    const latest = row.segment, key = itemClaimKey(old);
    updates.set(old.id, { ...old, title: latest.title, description: latest.description,
      record_ids: [...new Set([...old.record_ids, ...latest.record_ids])],
      evidence: [...new Map([...old.evidence, ...latest.evidence].map(ref => [ref.id, ref])).values()] });
    addedClaims[key] = { ...addedClaims[key] ?? target.claims, ...candidateClaims(row.a) };
    attached.set(latest.id, old.id);
  }
  result = result.filter(r => selected.has(r));
  for (const row of result) row.segment = updates.get(row.segment.id) ?? row.segment;
  const highlight = output.highlight;
  const refs = !highlight ? [] : "activities" in highlight ? highlight.activities : [highlight.activity];
  const referencesQuiet = reviewed.result.some(({ a, segment }) => segment.quiet && refs.includes(a.key));
  const main = !referencesQuiet && result.some(({ summaryKeys }) => summaryKeys.some(key => refs.includes(key)));
  const eligible = result.filter(r => !r.segment.quiet && summaryEligible(r.a)).map(r => r.segment);
  const relevant = eligible.flatMap(item => [item.title, item.description]);
  const heading = main && highlight && summaryLine(highlight.text, lang);
  const rewriteOverview = !!heading && (conflictsWithRelease(relevant, heading) || leaksActivityKey(heading, relevant));
  const summary = overviewOrDetails(eligible, lang, heading && !rewriteOverview ? heading : undefined);
  const timeline = [...result.map(r => r.segment), ...reserved.map(item => updates.get(item.id) ?? item)]
    .sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start)).map(segment => ({
    start: segment.t_start.slice(11, 16), end: Date.parse(segment.t_end) === dayEnd ? "24:00" : segment.t_end.slice(11, 16), text: segment.title,
  })).filter(chapter => chapter.start !== chapter.end);
  const items = result.map(({ segment }) => segment);
  const visible = new Set([...items.flatMap(item => item.record_ids),
    ...unfinished.flatMap(({ snapshot }) => snapshot.record_ids)]);
  const considered = [...segments.flatMap(a => a.records.map(r => r.id)),
    ...(previous?.preserved ?? []).flatMap(({ snapshot }) => snapshot.record_ids)];
  const omitted_record_ids = [...new Set([...omitted, ...considered])].filter(id => !visible.has(id));
  const record_ids = [...new Set([...dependencies, ...omitted_record_ids])];
  const item_claims = { ...Object.fromEntries(result.map(({ a, segment }) => [itemClaimKey(segment), candidateClaims(a)])), ...addedClaims };
  const itemIds = new Map(result.flatMap(({ partIds, segment }) => partIds.map(id => [id, segment.id] as const)));
  for (const [id, owner] of attached) itemIds.set(id, owner);
  return { summary, timeline, items, cutoff, record_ids, omitted_record_ids, item_claims, outcomes, itemIds, updates, rewriteOverview };
}
