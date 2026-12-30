import { acceptedSpellingPairs, resolveNameSpellings, spellSummaryText } from "../conversation-name-spelling.ts";
import { createHash } from "node:crypto";
import { contentRevision, appliedCall, discardedCall } from "../runtime-log.ts";
import { eligibleDistillRoot, excludedDistillRoot } from "./segment-exclusion.ts";
// 提炼流程：切片 → 归线程 → 线程详细版 → 简略版 → 项目 → 当前状态 → 日记。契约：docs/contracts.md 第 4 节。
// 模型调用都在事务之外；每一步落库用小事务，失败只影响这一步，下一轮再试。
// 日志只写计数，不写任何记录内容或标题。
import { isDatabaseBusy } from "../db-busy.ts";
import type { HubDB, StoredRecord } from "../db.ts";
import { chatApp, chatKey, recordChat } from "../chat.ts";
import { chatAliases } from "../chat-aliases.ts";
import { ulid, toLocalIso } from "../../../packages/record/index.ts";
import { classifyModelError, modelErrorCategory, ModelError, type ModelErrorCode } from "../llm/error-category.ts";
import { exceptionLocation } from "../diagnostics.ts";
import { inspectModelConfig } from "../llm/config.ts";
import type { HubMode } from "../hub-json.ts";
import { activeCooldown, cachedContentRefusals, ModelCooldown, refusalMarker, rememberContentRefusal, withModelCooldown } from "./cooldown.ts";
import { conversationPausesForError, type LLMRequest, type LLMResult } from "../llm/index.ts";
import { DistillStore, type Thread } from "./store.ts";
import { FRAME_GAP_MS, type Frame } from "./frames.ts";
import { DistillRules, projectByName } from "./rules.ts";
import { DistillRequests } from "./requests.ts";
import { watchFirstModelSuccess } from "./first-model-success.ts";
import { localDateString, localDayBounds, localDayStart, localDayStartAt } from "../local-date.ts";
import * as P from "./prompts.ts";
import { digestPieces, type DigestPiece } from "./digest-input.ts";
import { appendedDayInput, daySummaryInput, projectSummaryInput, threadSummaryInput } from "./summary-input.ts";
import { threadRequest, type ThreadModelOutput } from "./thread-request.ts";
import { assignRequest } from "./assign-request.ts";
import { assignmentWork, completeAssignments, sameAssignmentChoices, stillPending, type AssignmentPage } from "./assignment-plan.ts";
import { sessionProjectCheck } from "./session-project.ts";
import { conflictsWithRelease, interruptedWithoutRecovery, leaksActivityKey, sessionChecks } from "./day-evidence.ts";
import { projectRequest, type DecisionReviewOutput, type ProjectModelOutput } from "./project-request.ts";
import { decisionReviewStatus, projectDecisions } from "./project-decisions.ts";
import { factEvidence, publicEvidenceRecord } from "./decision-evidence.ts";
import { applyFactDelta, threadFactInput, type FactCheckpoint } from "./fact-delta.ts";
import { groundedQuote, quoteVersion } from "./quotes.ts";
import { materialBody, skeletonMaterial } from "./material.ts";
import { conversationReview, type ConversationText } from "./conversation-review.ts";
import { evidenceTime } from "./evidence-time.ts";
import { agentSessionSql, AUDIO_SOURCES, DESKTOP_AUDIO_SOURCES, isPluginAgentSessionRecord, localAudioInstallation, SKELETON_SOURCES, sourceList } from "../record-sources.ts";
import { publicRecord } from "../record-catalog.ts";
import { isApprovalRecord, notApprovalReviewSql, sessionPartsSql } from "./session-purpose.ts";
import type { Lang } from "../../../packages/i18n/language.ts";
import { hasCjkLeakage } from "../i18n/units.ts";
import { readGeneral, readTimelineSettings } from "../general-settings.ts";
import { nowSummary } from "../now-status.ts";
import { closingReview, composePolish, composeReview, copyItemClaims, incrementalReview, keepPublishedOnRetry, MAX_POLISH_FAILURES,
  overviewFromDayItems, overviewOrDetails, reviewMaterial, reviewWindowChanged, unchangedReviewIds, type PolishedSegment, type ReviewDetail } from "./day-review.ts";
import { redactString } from "../redact.ts";
import { CONVERSATION_GAP_MS, conversationsIn, groupSummaryLines, localSummaryInput, matchingSummaryRevisions, saveLocalSummary, storedSummary, summaryChunks, summaryNumberingIntact, summaryState, speakerNamer, type ConversationGroup, type Summary } from "../conversations.ts";
import conversationSummary from "./prompts/conversation-summary.json";
import { matchingAliasRevisions, participantAliasRevisions } from "../conversation-participant-alias.ts";
import { checkConversationOutput, normalizeConversationLines } from "./prompts/conversation-output.ts";
import { knownTerms } from "./known-terms.ts";

export interface LLM {
  complete<T>(req: LLMRequest): Promise<LLMResult<T>>;
  conversationModelKey?(): Promise<string | null>;
  summaryModelKey?(): Promise<string | null>;
}
export interface Deps { db: HubDB; llm: LLM; now?: () => number; log?: (line: string) => void; checkModelConfig?: () => string | null }

/** 事务外等待模型时用户可能删除/修正内容：丢弃旧快照的响应，下一轮重试。 */
async function complete<T>(d: Deps, req: LLMRequest, languageProblem?: (value: T) => string | null): Promise<LLMResult<T>> {
  const revision = contentRevision(d.db);
  const result = await d.llm.complete<T>({ ...req, prompt: redactString(req.prompt).text, system: redactString(req.system).text, contentRevision: revision,
    ...(languageProblem ? { recheck: (value: unknown, first?: unknown) => languageProblem(value as T) ?? req.recheck?.(value, first) ?? null } : {}),
  });
  if (revision !== contentRevision(d.db)) {
    discardedCall(d.db,result.call_id);
    return { ok: false, error: "unknown", discarded: true, ms: result.ms, call_id: result.call_id };
  }
  // The provider may return the original response if the retry also fails.
  if (result.ok && languageProblem?.(result.data)) {
    discardedCall(d.db, result.call_id);
    return { ok: false, error: "schema_mismatch", ms: result.ms, call_id: result.call_id };
  }
  return result;
}

/** 被内容审核拒绝的一批对半拆开，先处理前半，逐步找出被拒的那一段。 */
const halves = <T>(batch: T[]) => [batch.slice(0, Math.ceil(batch.length / 2)), batch.slice(Math.ceil(batch.length / 2))] as const;

/** 内容审核拒绝说明地址、模型和 key 都能用：这一项跳过，不算整理失败（docs/rules/distill.md“内容审核”）。 */
const isContentRefusal = (error: unknown) => modelErrorCategory(classifyModelError(error)) === "content_refused";

function englishDayProblem(output: P.DayOutput): string | null {
  // A single bad segment must reach per-segment validation along with its valid siblings.
  if ((output.items.length > 0 && output.items.every(({ title, description }) => hasCjkLeakage(title) || hasCjkLeakage(description)))
    || (output.highlight && hasCjkLeakage(output.highlight.text))) return P.EN_LANGUAGE_REMINDER;
  return null;
}

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
/** 慢轮失败后最多连着提前重试几次（每次隔 15 分钟），之后回到每小时一次。 */
const SLOW_RETRIES = 3;
export const LIMITS = {
  assignBatch: 20, assignChars: 24_000, assignExcerpt: 800, assignRecords: 10, assignThreads: 40,
  digestChars: 45_000, threadsPerRound: 12,
  candidateTTL: DAY, newSession: 30 * MIN, pauseAfter: 2 * HOUR,
  // 最近确认完成的线程也给模型选：结束后又聊到它的零星跟进归回去，不再只进日记（2026-11-10 实测：竹园线程已完成，后续对话无处可归）。
  // 自动归档（archived）的不放：用户没确认，按规则不再参与。
  assignDoneThreads: 10, assignDoneWindow: 14 * DAY,
  // 门槛（docs/design.md 6.3）：累计 15 分钟或跨两段活动才建线程，不够的只进日记。
  threadMinutes: 15, threadFrames: 2,
  // 合并重复线程：每天看一次最近的线程，模型把握不低于 0.8 才并。
  dedupThreads: 60, dedupConfidence: 0.8, dedupEvery: DAY,
};

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (ms: number) => { const d = new Date(ms); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const hhmm = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** 按条件读片段（避免整表读出后在内存里过滤）。 */
export function loadFrames(store: DistillStore, where: string, ...args: unknown[]): Frame[] {
  return (store.hub.db.prepare(`SELECT * FROM frames ${where}`).all(...args) as (Omit<Frame, "record_ids"> & { record_ids: string })[])
    .map(r => ({ ...r, record_ids: JSON.parse(r.record_ids) as string[] }));
}

interface Candidate { id: string; title: string; frame_ids: string[]; minutes: number; last_ms: number; project_id: string | null }

function markFrameReviewDays(store: DistillStore, frames: Frame[], before: number) {
  if (!frames.length) return;
  const dates = new Set(frames.map(f => localDateString(f.t_start_ms)));
  const audio = store.hub.db.prepare(`SELECT DISTINCT r.t_start_ms,r.t_end FROM frame_records fr JOIN records r ON r.id=fr.record_id
    WHERE fr.frame_id IN (SELECT value FROM json_each(?)) AND r.source IN (${sourceList(AUDIO_SOURCES)}) AND r.sensitivity<>'private' AND r.t_end IS NOT NULL`)
    .all(JSON.stringify(frames.map(f => f.id))) as { t_start_ms: number; t_end: string }[];
  for (const record of audio) {
    // 转写的钟点至多从录音开始向后滚动 24 小时。补整理仍以请求的日期范围为准。
    const last = Math.min(Date.parse(record.t_end), record.t_start_ms + DAY, before - 1);
    for (let day = localDayStartAt(record.t_start_ms, 1); day <= last; day = localDayStartAt(day, 1)) {
      dates.add(localDateString(day));
    }
  }
  for (const date of dates) store.upsertDay({ date, needs_regen: 1 });
}

// ---------------- 1. 切片 + 规则归属（确定性，一个事务） ----------------

/** enabledDefault：首次运行时增量处理的起点。用户 2026-11-08 选定\"今天之后\"，CLI 传当天 0 点；测试传 now。 */
export function sliceStep(db: HubDB, backfill = false, now = Date.now(), enabledDefault = now) {
  const store = new DistillStore(db), rules = new DistillRules(store);
  // Reserve the writer before reading the cursor. A deferred read cannot wait to
  // upgrade its snapshot if the Hub is committing records at the same time.
  return db.db.transaction(() => {
    // 补处理先前版本已入库但未影响整理的修正，也去掉旧的独立修正片段。
    const high = db.db.prepare<[], { seq: number }>("SELECT coalesce(max(seq),0) AS seq FROM record_ingest_seq").get()!.seq;
    const previous = store.getState<number>("correction_ingest_seq");
    const correctionCursor = previous ?? Math.min(high, store.getState<number>("correction_rowid") ?? 0);
    if (high > correctionCursor) {
      const corrections = db.db.prepare<[number,number], { id: string; t_start: string }>(`
        SELECT r.id,r.t_start FROM record_ingest_seq s CROSS JOIN records r ON r.id=s.record_id
        WHERE s.seq>? AND s.seq<=? AND r.source='manual.correction' ORDER BY s.seq`).all(correctionCursor, high);
      for (const r of corrections) {
        store.removeRecord(r.id, r.t_start);
        store.correctRecord(r.id);
      }
    }
    if (previous === null || high > correctionCursor) store.setState("correction_ingest_seq", Math.max(high, correctionCursor));
    let cursor = store.getState<number>("cursor_ms");
    if (cursor === null) { cursor = now; store.setState("cursor_ms", cursor); }
    const enabled = store.getState<number>("enabled_ms") ?? enabledDefault;
    store.setState("enabled_ms", enabled);
    let created = 0, assigned = 0;
    const touched: Frame[] = [];
    if (backfill && !store.getState<boolean>("backfill_done")) {
      const rows = db.db.prepare("SELECT t_start_ms FROM records WHERE t_start_ms<? ORDER BY t_start_ms").all(enabled) as { t_start_ms: number }[];
      for (const start of new Set(rows.map(r => localDayStartAt(r.t_start_ms)))) {
        const end = localDayStartAt(start, 1);
        const r = store.persistFrames(start - 1, Number.MAX_SAFE_INTEGER, Math.min(end, enabled));
        created += r.frames.length; touched.push(...r.frames);
      }
      store.setState("backfill_done", true);
    }
    // 导入的日期可能远早于增量启用点。按中枢本地日处理，今日未闭合的片段下一轮再看。
    const imported = db.db.prepare<[string], { date: string }>("SELECT date FROM history_import_days WHERE date<=? ORDER BY date").all(localDateString(now));
    const dequeue = db.db.prepare("DELETE FROM history_import_days WHERE date=?");
    const queued: { date: string; start: number; next: number }[] = [];
    for (const { date } of imported) {
      const start = localDayStart(date);
      if (start === null) { dequeue.run(date); continue; }
      queued.push({ date, start, next: localDayStartAt(start, 1) });
    }
    if (queued.length) {
      // 从最早的导入日一直切到现在，一个窗口处理：跨午夜的录音和实时会话不会在日界被拆开，
      // 按正常规则闭合（未安静满的下一轮再看）；标记重整沿用新片段及其录音覆盖的日期。
      const r = store.persistFrames(Math.min(...queued.map(q => q.start)) - 1, now, now + 1);
      created += r.frames.length;
      markFrameReviewDays(store, r.frames, now + 1);
      const unframed = db.db.prepare(`SELECT 1 FROM records r WHERE t_start_ms>=? AND t_start_ms<?
          AND source<>'manual.correction' AND ${eligibleDistillRoot} AND ${notApprovalReviewSql}
          AND NOT EXISTS(SELECT 1 FROM frame_records f WHERE f.record_id=r.id) LIMIT 1`);
      for (const q of queued) {
        // 结束时刻异常（晚于现在很多）的记录闭合不了：日终满 48 小时就出队，留在“未入时间线”。
        if (q.next <= now && (!unframed.get(q.start, q.next) || q.next + 48 * 3_600_000 <= now)) dequeue.run(q.date);
      }
    }
    const result = store.persistFrames(cursor, now);
    created += result.frames.length; touched.push(...result.frames);
    store.setState("cursor_ms", result.cursor_ms);
    markFrameReviewDays(store, touched, now + 1);
    const pending = loadFrames(store, "WHERE status='new' ORDER BY t_start_ms,id");
    for (const frame of pending) {
      rules.projectForFrame(frame);
      const r = rules.assign(frame);
      if (r.status === "assigned") { assigned++; touchThread(store, r.thread_id, frame); }
    }
    return { frames: created, assigned, unassigned: pending.length - assigned };
  }).immediate();
}

/** 片段归入线程后更新线程的时间统计，并标记需要重新提炼。 */
export function touchThread(store: DistillStore, threadId: string, frame: Frame) {
  const t = store.thread(threadId);
  if (!t) return;
  if (skeletonOnly(store, frame, true)) {
    const sql = store.hub.db;
    sql.transaction(() => {
      sql.prepare("UPDATE threads SET last_ms=MAX(COALESCE(last_ms,?),?) WHERE id=?").run(frame.t_end_ms, frame.t_end_ms, threadId);
      if (t.needs_regen || !t.brief?.trim()) return;
      const key = `digest:${threadId}`, mark = store.getState<DigestMark>(key);
      if (!mark || mark.parts?.length || mark.frames.includes(frame.id)) return;
      const prior = threadFrames(store, threadId).filter(f => f.id !== frame.id);
      const covered = new Set(mark.frames);
      if (prior.length !== covered.size || prior.some(f => !covered.has(f.id)) ||
          prior.reduce((count, f) => count + f.record_ids.length, 0) !== mark.records) return;
      // Keep the next digest incremental without marking any other frame as published.
      store.setState(key, { ...mark, frames: [...mark.frames, frame.id], records: mark.records + frame.record_ids.length,
        ...(mark.brief_frames ? { brief_frames: [...new Set([...mark.brief_frames, frame.id])] } : {}) } satisfies DigestMark);
    })();
    return;
  }
  const newSession = !t.last_ms || frame.t_start_ms - t.last_ms > LIMITS.newSession;
  let project_hint = t.project_hint ?? null;
  if (!project_hint) project_hint = new DistillRules(store).projectForFrame(frame)?.id ?? null;
  store.upsertThread({
    ...t, project_hint,
    status: t.status === "paused" ? "active" : t.status,
    first_ms: Math.min(t.first_ms ?? frame.t_start_ms, frame.t_start_ms),
    last_ms: Math.max(t.last_ms ?? 0, frame.t_end_ms),
    active_minutes: store.activeMinutes(threadId),
    sessions: (t.sessions ?? 0) + (newSession ? 1 : 0),
    needs_regen: 1,
  });
  if (t.project_id) store.hub.db.prepare("UPDATE projects SET needs_regen=1 WHERE id=?").run(t.project_id);
}

// ---------------- 片段给模型看的样子 ----------------

/** Resolve the name at read time too: a saved frame may still have the old alias in its key. */
function displayFrameKey(store: DistillStore, f: Frame, materialIDs: string[]): string {
  if (!f.key.startsWith("chat:")) return f.key;
  const aliases = chatAliases(store.hub, "distill");
  const named = materialIDs.map(id => store.hub.stored(id)).filter(r => r !== null).filter(r => !!recordChat(r))
    .sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start) || b.id.localeCompare(a.id));
  const publicChats = named.filter(r => {
    if (r.sensitivity === "private") return false;
    const version = store.hub.effective(r.id);
    return version && version.sensitivity !== "private";
  });
  const names = (publicChats.length ? publicChats : named).map(r =>
    `chat:${chatApp(r)}:${aliases.name(chatApp(r), recordChat(r)!)}`);
  return names.find(key => chatKey(key) === chatKey(f.key)) ?? names[0] ?? f.key;
}

type AudioSummaryLookup = (record: { id: string; device: string; t_start: string }) => { group: ConversationGroup; summary: Summary } | null;

/** 批量展开多个片段时按设备一次查出涉及的对话分组和总结，避免逐条音频记录反复扫描 8 小时窗口。 */
function audioSummaryLookup(hub: HubDB, frames: Frame[]): AudioSummaryLookup {
  const groups = new Map<string, ConversationGroup>();
  const summaries = new Map<string, Summary | null>();
  if (frames.length) {
    const spans = hub.db.prepare<[string], { device: string; min_ms: number; max_ms: number }>(`
      SELECT r.device, MIN(r.t_start_ms) AS min_ms, MAX(r.t_start_ms) AS max_ms
      FROM frame_records fr JOIN records r ON r.id=fr.record_id
      WHERE fr.frame_id IN (SELECT value FROM json_each(?)) AND r.source IN (${sourceList(AUDIO_SOURCES)})
      GROUP BY r.device
    `).all(JSON.stringify(frames.map(f => f.id)));
    for (const { device, min_ms, max_ms } of spans) {
      for (const g of conversationsIn(hub, min_ms, max_ms, device)) {
        for (const rid of g.record_ids) groups.set(rid, g);
      }
    }
  }
  return record => {
    const g = groups.get(record.id) ?? (() => {
      const at = Date.parse(record.t_start);
      const found = conversationsIn(hub, at, at, record.device).find(c => c.record_ids.includes(record.id));
      if (found) for (const rid of found.record_ids) groups.set(rid, found);
      return found;
    })();
    if (!g) return null;
    if (!summaries.has(g.id)) summaries.set(g.id, storedSummary(hub, g));
    const summary = summaries.get(g.id);
    return summary ? { group: g, summary } : null;
  };
}

export function frameView(store: DistillStore, frame: Frame, opts: { maxRecords: number; excerpt: (source: string) => number; audioSummary?: AudioSummaryLookup }): P.FrameView {
  const f = frame;
  const loaded = new Map<string, StoredRecord>();
  const load = (id: string) => {
    let r = loaded.get(id);
    if (!r) {
      const found = store.hub.stored(id);
      if (found) { loaded.set(id, found); r = found; }
    }
    return r ?? null;
  };
  // 保留原活动 ID 供后续查 effective；修正记录本身不能误当成独立活动再被过滤掉。
  const materialIDs = f.record_ids.filter(id => {
    const r = load(id);
    return r && !(r.source === "codex.session" && isApprovalRecord(store.hub, id)) && !excludedDistillRoot(store.hub, id);
  });
  const ids = materialIDs.length <= opts.maxRecords ? materialIDs
    : Array.from({ length: opts.maxRecords }, (_, i) => materialIDs[Math.round(i * (materialIDs.length - 1) / (opts.maxRecords - 1))]!);
  let hidden = 0;
  const conversations = new Set<string>();
  const lookupAudio: AudioSummaryLookup = opts.audioSummary ?? (record => {
    const at = Date.parse(record.t_start);
    const g = conversationsIn(store.hub, at, at, record.device).find(c => c.record_ids.includes(record.id));
    const s = g && storedSummary(store.hub, g);
    return g && s ? { group: g, summary: s } : null;
  });
  const repos = new Set<string>();
  const records = ids.flatMap<P.FrameView["records"][number]>(id => {
    const original = load(id);
    if (!original || original.source === "manual.correction") return [];
    const originalEffective = quoteVersion(store.hub, store.hub.effective(id), original);
    if (!originalEffective) return [];
    // private 记录的标题和正文都不发给模型；同一片段里的其他记录照常发送。
    if (originalEffective.sensitivity === "private") { hidden++; return []; }
    if (original.context?.repo) repos.add(original.context.repo);
    if (skeletonMaterial(original.source, originalEffective.source)) {
      // 骨架只提供活动时间和标题，正文留给 History 和主动查询。
      return [{ id, source: original.source, title: originalEffective.title, recorded_at: original.t_start,
        ...(original.t_end ? { recorded_until: original.t_end } : {}), excerpt: "" }];
    }
    const r = { ...originalEffective, body: materialBody(originalEffective) };
    // 对话开头常是寒暄和噪声，总结另附一次，不挤占每条原文的截断预算。
    if (AUDIO_SOURCES.has(original.source)) {
      const found = lookupAudio(original);
      if (found) {
        const { group: g, summary: s } = found;
        const first = !conversations.has(g.id); conversations.add(g.id);
        return [{ id: r.id, source: r.source, title: `对话：${s.title}`, ...evidenceTime(r), conversation_id: g.id,
          ...(first ? { conversation_summary: { summary: s.summary, points: s.points } } : {}),
          excerpt: P.excerpt(r.body, opts.excerpt(r.source)) }];
      }
    }
    return [{ id: r.id, source: r.source, title: r.title, ...evidenceTime(r), excerpt: P.excerpt(r.body, opts.excerpt(r.source)),
      ...(isPluginAgentSessionRecord(r.source, r.context) ? { context: { extra: { ai_session: 1 } } } : {}) }];
  });
  if (hidden) records.push({ id: "", source: "note", title: `（另有 ${hidden} 条私密记录，内容未提供）`, excerpt: "" });
  if (ids.length < materialIDs.length) records.push({ id: "", source: "note", title: `（共 ${materialIDs.length} 条独立材料，只列出 ${ids.length} 条）`, excerpt: "" });
  // 整个片段都是私密记录时才整段隐藏（只给应用和时长）。
  const allPrivate = hidden > 0 && records.every(r => r.source === "note");
  return { id: f.id, start: clock(f.t_start_ms), end: clock(f.t_end_ms), key: displayFrameKey(store, f, materialIDs),
    ...(repos.size ? { repos: [...repos] } : {}), private: allPrivate, records };
}

/** 按字数预算分批，单个片段超预算时自成一批。 */
function batches<T>(items: T[], size: (item: T) => number, budget: number, maxCount: number): T[][] {
  const out: T[][] = []; let cur: T[] = [], used = 0;
  for (const item of items) {
    const n = size(item);
    if (cur.length && (used + n > budget || cur.length >= maxCount)) { out.push(cur); cur = []; used = 0; }
    cur.push(item); used += n;
  }
  if (cur.length) out.push(cur);
  return out;
}

// ---------------- 2. 归线程（minute 档） ----------------

function assignmentCheck(db: HubDB) {
  const { conflicts } = sessionProjectCheck(db);
  return (v: P.FrameView) => {
    if (!v.key.startsWith("session:") || v.repos?.length !== 1) return () => false;
    const repo = v.repos[0];
    const text = v.records.filter(r => r.source !== "note").map(r => r.excerpt).join("\n");
    const requestAlone = text.startsWith("[我] ") && !text.includes("[AI] ");
    return (project?: string | null) => conflicts(project, repo, text, requestAlone);
  };
}

function projectNames(store: DistillStore) {
  const rows = store.hub.db.prepare<[], { id: string; name: string }>("SELECT id,name FROM projects").all();
  return new Map(rows.map(p => [p.id, p.name]));
}

function assignmentChoices(store: DistillStore, candidates: Candidate[], now: number, rejected: string[], batch: AssignmentPage) {
  const excluded = new Set(rejected);
  // 合批后会重新核对候选。每次只读归属需要的字段，不搬运事项和项目的详细版。
  const columns = "id,title,brief,status,last_ms,project_id,project_hint";
  const open = store.hub.db.prepare<[number], Thread>(`SELECT ${columns} FROM threads WHERE status IN ('active','paused') ORDER BY last_ms DESC LIMIT ?`)
    .all(LIMITS.assignThreads + excluded.size)
    .filter(t => !excluded.has(t.id)).slice(0, LIMITS.assignThreads);
  const ended = store.hub.db.prepare<[number, number], Thread>(`SELECT ${columns} FROM threads WHERE status='done' AND last_ms>? ORDER BY last_ms DESC LIMIT ?`)
    .all(now - LIMITS.assignDoneWindow, LIMITS.assignDoneThreads + excluded.size)
    .filter(t => !excluded.has(t.id)).slice(0, LIMITS.assignDoneThreads);
  const threads = [...open, ...ended];
  const names = projectNames(store);
  // 保留整批可选项的并集。只有对每个片段都必然被拒的项目才从请求里省去。
  const check = assignmentCheck(store.hub);
  const conflicts = batch.map(({ v }) => check(v));
  const eligible = new Map<string, boolean>();
  const allowed = (project?: string | null) => {
    if (!project) return true;
    if (!eligible.has(project)) eligible.set(project, conflicts.some(mismatch => !mismatch(project)));
    return eligible.get(project)!;
  };
  const choices: P.ThreadView[] = [
    ...threads.filter(t => allowed(t.project_id ?? t.project_hint))
      .map(t => ({ id: t.id, title: t.title, brief: t.brief ?? "", project: t.project_id ? names.get(t.project_id) ?? null : null, status: t.status, last: t.last_ms ? clock(t.last_ms) : "" })),
    ...candidates.filter(c => allowed(c.project_id))
      .map(c => ({ id: `cand:${c.id}`, title: c.title, brief: "", project: c.project_id ? names.get(c.project_id) ?? null : null, status: "candidate", last: clock(c.last_ms) })),
  ];
  return { threads, choices, excluded };
}

export async function assignStep(d: Deps, store: DistillStore, now: number, earlySessions?: string[]) {
  const lang = readGeneral(d.db).language;
  const log = d.log ?? (() => {});
  let assigned = 0, created = 0, ignored = 0, calls = 0, failed = 0;
  const revision = contentRevision(d.db);
  const previous = store.getState<Candidate[]>("candidates") ?? [];
  const isLive = (c: Candidate) => now - c.last_ms < LIMITS.candidateTTL;
  let candidates = previous.filter(isLive);
  const saveCandidates = () => {
    for (const candidate of candidates) {
      if (candidate.project_id && !store.project(candidate.project_id)) candidate.project_id = null;
    }
    store.setState("candidates", candidates);
  };
  const prepared = store.hub.db.transaction(() => {
    if (revision !== contentRevision(d.db)) return false;
    const live = JSON.stringify(candidates.flatMap(c => c.frame_ids));
    const expired = JSON.stringify(previous.filter(c => !isLive(c)).flatMap(c => c.frame_ids));
    // 旧候选从 ignored 恢复时，+status 让 SQLite 按候选 ID 查找，避免每轮扫描全部已忽略片段。
    store.hub.db.prepare(`UPDATE frames SET status='candidate_expired'
      WHERE (status='candidate' AND id NOT IN (SELECT value FROM json_each(?)))
         OR (+status='ignored' AND id IN (SELECT value FROM json_each(?)))`).run(live, expired);
    store.hub.db.prepare("UPDATE frames SET status='candidate' WHERE +status='ignored' AND id IN (SELECT value FROM json_each(?))").run(live);
    saveCandidates();
    return true;
  }).immediate();
  if (!prepared) return { calls, assigned, created_threads: created, ignored, failed, candidates: 0 };
  const pending = earlySessions
    ? loadFrames(store, "WHERE status='new' AND id IN (SELECT value FROM json_each(?)) ORDER BY t_start_ms,id", JSON.stringify(earlySessions))
    : loadFrames(store, "WHERE status='new' ORDER BY t_start_ms,id");
  // 用户说过"不属于"某些线程的片段按拒绝的线程分组单独成批：候选里直接去掉这些线程（只在提示里写不能选，
  // 模型仍会被片段里的字样带回原线程，2026-11-10 实测），片段带上被拒线程的标题，避免另起同名线程。
  const groups = new Map<string, { rejected: string[]; views: AssignmentPage }>();
  const audioSummary = audioSummaryLookup(store.hub, pending);
  for (const f of pending) {
    const v = frameView(store, f, { maxRecords: LIMITS.assignRecords, excerpt: () => LIMITS.assignExcerpt, audioSummary });
    // A legacy review frame may have lost every usable record. Never send its
    // bare session key to the model or create a candidate from an empty view.
    if (!v.records.length) {
      ignored += store.hub.db.prepare("UPDATE frames SET status='ignored' WHERE id=? AND status='new'").run(f.id).changes;
      continue;
    }
    const rejected = store.rejectedThreads(f.id).sort();
    const titles = rejected.map(id => store.thread(id)?.title).filter((t): t is string => !!t);
    const key = rejected.join(",");
    if (!groups.has(key)) groups.set(key, { rejected, views: [] });
    groups.get(key)!.views.push({ f, v: titles.length ? { ...v, not_threads: titles } : v });
  }
  const queue = [...groups.values()].flatMap(group => assignmentWork(
    batches(group.views, x => JSON.stringify(x.v).length, LIMITS.assignChars, LIMITS.assignBatch),
    group.rejected, !!earlySessions, LIMITS.assignChars,
  )).reverse();
  const system = P.getPrompts(lang).ASSIGN_SYSTEM;
  while (queue.length) {
    if (earlySessions && calls) break;
    if (revision !== contentRevision(d.db) || lang !== readGeneral(d.db).language) break;
    const { page, next, rejected } = queue.pop()!;
    const { threads, choices, excluded } = assignmentChoices(store, candidates, now, rejected, page);
    const build = (part: AssignmentPage) => assignRequest(part.map(x => x.v), choices, lang);
    // 已经被内容审核拒绝的原批次，不能因为后面又来了新录音就重新送一次。
    let tail = next;
    if (next) {
      const refused = cachedContentRefusals(store, d.now?.() ?? now);
      const blocked = (part: AssignmentPage) => refused(() => {
        const { prompt, schema } = build(part);
        return { tier: "minute", system: redactString(system).text, prompt: redactString(prompt).text, schema };
      });
      if (!choices.length || blocked(page) || blocked(next)) {
        queue.push({ page: next, rejected });
        tail = undefined;
      }
    }
    const batch = tail ? page.concat(tail) : page;
    if (!stillPending(store, batch, rejected)) continue;
    // 骨架不能发起事项。整批没有正文，也没地方可归时，送给模型仍只能忽略。
    // 不能逐条跳过，混合批里较早的正文可能先创建候选，后面的骨架可以加入。
    if (!choices.length && !rejected.length && batch.every(({ f }) => skeletonOnly(store, f, true))) {
      ignored += store.hub.db.transaction(() => {
        if (revision !== contentRevision(d.db)) return 0;
        return store.hub.db.prepare(`UPDATE frames SET status='ignored' WHERE status='new'
          AND id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(batch.map(({ f }) => f.id))).changes;
      }).immediate();
      continue;
    }
    const request = build(batch);
    const r = await complete<P.AssignOutput>(d, { tier: "minute", task: "assign", system, prompt: request.prompt, schema: request.schema, refs: request.refs });
    if (r.ok || !r.notSent) calls++;
    if (!r.ok) {
      const error = classifyModelError(r.error), category = modelErrorCategory(error);
      // 只有内容或格式相关的失败才拆回原批，网络、配置、额度故障不追加调用。
      if (tail && !r.discarded && (error === "bad_request:413" ||
          ["cli_command_too_long", "invalid_json", "schema_mismatch", "content_refused"].includes(category))) {
        queue.push({ page: tail, rejected }, { page, rejected });
        continue;
      }
      if (!r.discarded && category === "content_refused") continue;
      failed += batch.length;
      log(JSON.stringify({ step: "assign", ok: false, frames: batch.length, category: error }));
      continue;
    }
    const decoded = request.decode(r.data);
    if (tail && (decoded.items.length !== r.data.items.length || !completeAssignments(batch, decoded))) {
      discardedCall(d.db, r.call_id);
      queue.push({ page: tail, rejected }, { page, rejected });
      continue;
    }
    const byFrame = new Map(decoded.items.map(i => [i.frame_id, i]));
    const real = new Map(threads.map(t => [t.id, t.project_id ?? t.project_hint]));
    // 模型返回时重新读取项目关系，不能沿用发送前的目录缓存。
    const liveConflict = assignmentCheck(d.db);
    // 同一批里多个片段提议同一个新标题，或者提议的标题就是已有线程：归到同一条，不重复建。
    const byTitle = new Map(threads.map(t => [t.title, t.id]));
    const promoted = new Map<string, string>();
    const apply = (part: AssignmentPage) => {
      for (const { f, v } of part) {
        const item = byFrame.get(f.id);
        if (!item) continue; // 模型漏掉的片段保持 new，下一轮再给
        const ignore = () => { store.hub.db.prepare("UPDATE frames SET status='ignored' WHERE id=?").run(f.id); ignored++; };
        if (item.ignore) { ignore(); continue; }
        // 被拒线程不在候选里；模型仍填了它的 id 或提议同名新线程时，不归回去，只进日记。
        const rejectedTitles = new Set(rejected.map(id => store.thread(id)?.title));
        if (item.thread_id && excluded.has(item.thread_id) || rejectedTitles.has(item.new_thread_title?.trim())) {
          log(JSON.stringify({ step: "assign", rejected_choice: true, frame: f.id })); ignore(); continue;
        }
        const mismatch = liveConflict(v);
        // 候选在批内转正，后续回答仍引用请求发出时的候选编号。
        const target = item.thread_id && (promoted.get(item.thread_id) ?? item.thread_id);
        if (target && real.has(target)) {
          if (mismatch(real.get(target))) { ignore(); continue; }
          store.assign(f.id, target, "llm", item.confidence); touchThread(store, target, f); assigned++; continue;
        }
        const title = item.new_thread_title?.trim();
        const existing = title ? byTitle.get(title) : undefined;
        if (existing && !mismatch(real.get(existing))) { store.assign(f.id, existing, "llm", item.confidence); touchThread(store, existing, f); assigned++; continue; }
        let cand = item.thread_id?.startsWith("cand:") ? candidates.find(c => `cand:${c.id}` === item.thread_id) : undefined;
        if (cand && mismatch(cand.project_id)) cand = undefined;
        if (!cand && title) cand = candidates.find(c => c.title === title && !mismatch(c.project_id));
        if (!cand && !title) { ignore(); continue; }
        // 屏幕、浏览器、应用只是时间骨架（docs/rules/distill.md）：可以并进已有线程或候选，不能单独发起新线程（2026-11-18）。
        if (!cand && skeletonOnly(store, f)) { ignore(); continue; }
        if (!cand) {
          const project = new DistillRules(store).projectForFrame(f);
          cand = { id: ulid(now), title: title!, frame_ids: [], minutes: 0, last_ms: 0, project_id: project?.id ?? null };
          candidates.push(cand);
        }
        cand.frame_ids.push(f.id); cand.minutes = store.frameMinutes(cand.frame_ids); cand.last_ms = Math.max(cand.last_ms, f.t_end_ms);
        // 候选单独计数，不重复送模型；建事项时正式归属，过期后仍保留原因。
        store.hub.db.prepare("UPDATE frames SET status='candidate' WHERE id=?").run(f.id);
        if (cand.minutes >= LIMITS.threadMinutes || cand.frame_ids.length >= LIMITS.threadFrames) {
          const frames = loadFrames(store, `WHERE id IN (${cand.frame_ids.map(() => "?").join(",")}) ORDER BY t_start_ms,id`, ...cand.frame_ids);
          if (frames.length) {
            const id = ulid(now);
            // last_ms 先留空，第一个片段由 touchThread 计为一段会话。
            const projectHint = cand.project_id && store.project(cand.project_id) ? cand.project_id : null;
            store.upsertThread({ id, project_hint: projectHint, status: "active", title: cand.title, first_ms: frames[0]!.t_start_ms, active_minutes: 0, sessions: 0, needs_regen: 1 });
            for (const fr of frames) { store.assign(fr.id, id, "llm", item.confidence); touchThread(store, id, fr); }
            created++; assigned += frames.length; real.set(id, projectHint); byTitle.set(cand.title, id);
            promoted.set(`cand:${cand.id}`, id);
          }
          candidates = candidates.filter(c => c !== cand);
        }
      }
    };
    store.hub.db.transaction(() => {
      // 等待期间的外部改动不能解释为第一批刚更新的活动时间。
      const current = revision === contentRevision(d.db) && readGeneral(d.db).language === lang &&
        stillPending(store, batch, rejected) && JSON.stringify(store.getState("candidates")) === JSON.stringify(candidates) &&
        (!tail || JSON.stringify(choices) === JSON.stringify(assignmentChoices(store, candidates, now, rejected, page).choices));
      if (!current) {
        discardedCall(d.db, r.call_id);
        failed += batch.length;
        queue.length = 0;
        return;
      }
      apply(page);
      if (tail) {
        const live = assignmentChoices(store, candidates, now, rejected, tail);
        if (sameAssignmentChoices(choices, live.choices)) apply(tail);
        else queue.push({ page: tail, rejected });
      }
      saveCandidates();
      appliedCall(d.db,r.call_id);
    }).immediate();
  }
  return { calls, assigned, created_threads: created, ignored, failed, candidates: candidates.length };
}

function skeletonOnly(store: DistillStore, f: Frame, respectCorrections = false): boolean {
  return f.record_ids.length > 0 && f.record_ids.every(id => {
    const source = store.hub.stored(id)?.source;
    return source !== undefined && SKELETON_SOURCES.has(source) &&
      (!respectCorrections || skeletonMaterial(source, store.hub.effective(id)?.source));
  });
}

// ---------------- 3. 线程详细版 + 简略版 ----------------

function threadFrames(store: DistillStore, threadId: string): Frame[] {
  return loadFrames(store, "WHERE id IN (SELECT frame_id FROM assignments WHERE thread_id=?) ORDER BY t_start_ms,id", threadId);
}

// A stamp can validate the currently published text, never restore withdrawn material.
// 简略版按完整请求核对。项目按稳定输入核对，改口和完成证据由独立检查点处理。
// 旧记录没有校验值、模型身份不明、输出被改过时一律重新生成。
function summaryStamp(model: string | null | undefined, req: object, output: unknown) {
  return model ? createHash("sha256").update(JSON.stringify([model, req, output])).digest("hex") : undefined;
}

function briefRequest(task: "thread_brief" | "project_brief", title: string, detail: unknown, lang: Lang): LLMRequest {
  return { tier: "minute", task, system: P.getPrompts(lang).BRIEF_SYSTEM,
    prompt: P.briefPrompt(title, detail, lang), schema: P.briefSchema(lang), plainTextField: "brief" };
}

async function makeBrief(d: Deps, req: LLMRequest, model: string | null | undefined,
  published: string | null | undefined, stamp?: string) {
  if (published != null && stamp && stamp === summaryStamp(model, req, published))
    return { text: published, stamp, reused: true, call_id: undefined };
  const r = await complete<P.BriefOutput>(d, req);
  if (!r.ok) return null;
  const text = r.data.brief.trim();
  return { text, stamp: summaryStamp(r.summaryModelKey, req, text), reused: false, call_id: r.call_id };
}

const digestPieceRefusal = (piece: DigestPiece) => refusalMarker("hour", "thread_digest_piece", piece.v);

/** 已经提炼进详细版的片段，以及当时这些片段的记录总数（变少说明有记录被删，要整条重建）。 */
interface DigestMark extends FactCheckpoint { frames: string[]; records: number; parts?: string[]; brief_frames?: string[]; brief_stamp?: string }

function projectHint(store: DistillStore, thread: Thread): P.ProjectHint {
  const p = thread.project_hint ? store.project(thread.project_hint) : null;
  return p ? { name: p.name, brief: p.brief ?? null } : null;
}

/** 归属更新集中在此处，未来用户手动指定归属可在这里加入优先级判断。 */
function applyClassification(store: DistillStore, id: string, out: P.Classification) {
  const t = store.thread(id)!;
  const projectId = out.domain === "work" && out.in_project && projectHint(store, t) ? t.project_hint! : null;
  store.upsertThread({ ...t, domain: out.domain, project_id: projectId });
  if ((t.project_id ?? null) !== projectId) {
    store.moveThreadFacts(id, id, projectId);
    for (const pid of new Set([t.project_id, projectId])) if (pid) {
      store.hub.db.prepare("UPDATE projects SET needs_regen=1 WHERE id=?").run(pid);
    }
  }
}

// ---------------- 对话总结（minute 档） ----------------

function conversationRequests(g: ConversationGroup, turns: ReturnType<typeof groupSummaryLines>, lang: Lang) {
  const grouped: Parameters<typeof summaryChunks>[0] = [];
  for (const turn of turns) {
    if (turn.startsTurn) grouped.push({ label: `${hhmm(turn.at_ms)}${turn.speaker.replace(/\r?\n/g, " ")}`, lines: [] });
    grouped.at(-1)!.lines.push({ text: turn.text.replace(/\r?\n/g, " "), source: turn.source });
  }
  const input = summaryChunks(grouped);
  const contract = conversationSummary[lang];
  const meta = { start: clock(g.start_ms), end: clock(g.end_ms), app: g.app };
  const request = (instruction: string, text: string, lines: Iterable<number>, candidateInput = false) => {
    const base: LLMRequest = { tier: "minute", task: "conversation_summary", system: P.getPrompts(lang).CONVERSATION_SYSTEM,
      prompt: instruction + P.conversationPrompt(meta, text, input.pointLimit, lang), schema: contract.schema };
    return { base, forModel(terms: readonly string[]): LLMRequest {
      const spellings = !candidateInput && terms.length > 0;
      const prompt = terms.length ? instruction + P.conversationPrompt(meta, text, input.pointLimit, lang, terms, spellings) : base.prompt;
      // Strict structured-output providers require every declared property in the request schema.
      // Model replies may still omit this field, which normalization treats as an empty list.
      const schema = spellings ? { ...base.schema, required: [...contract.schema.required, "name_spellings"],
        properties: { ...contract.schema.properties, name_spellings: conversationSummary.nameSpellingsSchema } } : base.schema;
      const allowed = new Set(candidateInput || summaryNumberingIntact(prompt, redactString(prompt).text) ? lines : []);
      return { ...base, prompt, schema, normalizeOutput: value => normalizeConversationLines(value, allowed, spellings) };
    } };
  };
  const partial = input.total > 1 || input.omitted;
  const notice = input.omitted ? `\n${contract.omissionNotice}` : "";
  return {
    parts: input.chunks.map(({ index, text, sources }) => {
      const instruction = contract.chunkInstruction.replace("{index}", String(index)).replace("{total}", String(input.total));
      return request(partial ? `${instruction}${notice}\n` : "", text, sources.keys());
    }),
    merge: partial ? (candidates: P.ConversationOutput[]) => {
      const lines = candidates.flatMap(candidate => candidate.points.flatMap(point => point.lines ?? []));
      return request(`${contract.mergeInstruction}${notice}\n`, JSON.stringify(candidates.map(({ title, summary, points }) => ({ title, summary, points }))), lines, true);
    } : null,
    sources: new Map(input.chunks.flatMap(chunk => [...chunk.sources])),
    spellingLines: new Map(input.chunks.flatMap(chunk => [...chunk.spellings].map(([n, line]) =>
      [n, { ...line, promptText: redactString(line.promptText ?? line.text).text }] as const))),
    pointLimit: input.pointLimit,
  };
}

type ConversationFailure = {
  key: string; count: number; at: number; until: number;
  serviceFailure?: boolean; released?: boolean; queueTail?: boolean;
};
const conversationFailures = new WeakMap<HubDB, Map<string, ConversationFailure>>();
const conversationMaterial = (g: ConversationGroup, turns: ReturnType<typeof groupSummaryLines>) =>
  createHash("sha256").update(JSON.stringify([g.record_ids, turns])).digest("hex");

function conversationBackoff(db: HubDB, now: number) {
  let failures = conversationFailures.get(db);
  if (!failures) conversationFailures.set(db, failures = new Map());
  for (const [id, failure] of failures) {
    if (now - failure.at >= conversationSummary.rules.windowMs) failures.delete(id);
  }
  return failures;
}

/** 结束超过 10 分钟、没有有效总结的本机录音才进入单场模型任务。 */
export async function conversationStep(d: Deps, now: number) {
  const revision = contentRevision(d.db);
  const lang = readGeneral(d.db).language;
  const groups = conversationsIn(d.db, now - conversationSummary.rules.windowMs, now);
  let namer: ReturnType<typeof speakerNamer> | undefined;
  const lines = (g: ConversationGroup) => groupSummaryLines(d.db, g, (namer ??= speakerNamer(d.db))());
  const todo = groups.filter(g => !g.private && now - g.end_ms >= CONVERSATION_GAP_MS).flatMap(g => d.db.db.transaction(() => {
    const captured = localSummaryInput(d.db, g);
    // 同一份快照里先核对成员及转写版本，已有有效总结就不用重新解析整场。
    if (!captured || storedSummary(d.db, g)) return [];
    const turns = lines(g);
    if (summaryState(g, turns, null, now) !== "waiting") return [];
    const aliases = participantAliasRevisions(d.db, g.record_ids);
    return [{ g, turns, captured, aliases }];
  })());
  // 新的先写：刚结束的对话最可能马上被打开看。
  todo.sort((a, b) => b.g.start_ms - a.g.start_ms);
  const store = new DistillStore(d.db);
  const clock = d.now ?? (() => now);
  const cached = cachedContentRefusals(store, clock());
  const backoff = conversationBackoff(d.db, now);
  const model = todo.length ? await d.llm.conversationModelKey?.() : undefined;
  // Freeze eligibility for this round so that an early release takes effect on the next one.
  const ready = todo.flatMap(({ g, turns, captured, aliases }) => {
    const material = conversationMaterial(g, turns);
    const key = JSON.stringify([model, lang, material]);
    const entry = backoff.get(g.id);
    const previous = entry?.key === key ? entry : undefined;
    if (entry && !previous) backoff.delete(g.id);
    if (previous && model !== null && previous.until > now) return [];
    return [{ g, turns, captured, aliases, material, key, previous }];
  });
  // 排到队尾的场次里，最久没试的先试：不然排最前的一场一直连不上，后面的永远轮不到。
  const tailAt = (entry: typeof ready[number]) => entry.previous?.queueTail ? entry.previous.at : -1;
  ready.sort((a, b) => tailAt(a) - tailAt(b));
  // Compute once for the first request we will send. An all-cached round need not scan names.
  let terms: string[] | undefined;
  const refusalInput = (req: LLMRequest): LLMRequest => ({ ...req, system: redactString(req.system).text, prompt: redactString(req.prompt).text });
  let consecutiveServiceFailures = 0;
  let pause: ModelCooldown | undefined;
  let calls = 0, done = 0, attempted = 0;
  for (const { g, turns, captured, aliases, material, key, previous } of ready) {
    if (attempted >= conversationSummary.rules.perRound || revision !== contentRevision(d.db)) break;
    const current = localSummaryInput(d.db, g);
    if (!current || !matchingSummaryRevisions(current, captured) ||
        !matchingAliasRevisions(participantAliasRevisions(d.db, g.record_ids), aliases)) continue;
    const { parts, merge, sources, spellingLines, pointLimit } = conversationRequests(g, turns, lang);
    const first = parts[0];
    if (!first) continue; // No whole turn fits in the input budget.
    // A merge can be refused too. Cache that against the whole input so it can be skipped before calling any chunk.
    const sessionRequest = merge ? { ...first.base, prompt: `conversation input ${material}` } : null;
    if ((sessionRequest && cached(sessionRequest)) || parts.some(({ base }) => cached(() => refusalInput(base)))) {
      backoff.set(g.id, { key, count: 0, at: clock(), until: 0 });
      continue;
    }
    attempted++;
    const used: (string | undefined)[] = [];
    let requested = false;
    let applied = false;
    let stopAfterFallback = false;
    let failure: { error: ModelErrorCode; discarded?: boolean } | undefined;
    const summarize = async ({ base, forModel }: typeof first) => {
      const req = forModel(model === null ? [] : terms ??= knownTerms(d.db, now));
      calls++;
      // Scope the generic cooldown to one call. This step counts failures by conversation.
      let fallback: Extract<LLMResult<unknown>, { ok: true }> | undefined;
      const llm = withModelCooldown({
        async complete<T>(input: LLMRequest): Promise<LLMResult<T>> {
          requested = true;
          const result = await d.llm.complete<T>(input);
          if (!result.ok || !result.conversationRetryFailure) return result;
          fallback = result;
          return { ok: false, ms: result.ms, ...result.conversationRetryFailure };
        },
      }, store, clock, refusalInput(base));
      // Also filter injected model implementations that bypass the production schema pipeline.
      const normalize = (value: P.ConversationOutput) => req.normalizeOutput!(value) as P.ConversationOutput;
      const checked = (value: P.ConversationOutput) => checkConversationOutput(normalize(value), lang, pointLimit);
      const r = await complete<P.ConversationOutput>({ ...d, llm }, { ...req, recheck: (value, first) => {
        const check = checked(value as P.ConversationOutput);
        // On the retry, a usable four-sentence prefix is sufficient.
        return first && check.output ? null : check.problem;
      } },
        lang === "en" ? value => {
          const { title, summary, points } = normalize(value);
          return [title, summary, ...points.slice(0, pointLimit).map(point => point.text)].some(text => hasCjkLeakage(text)) ? P.EN_LANGUAGE_REMINDER : null;
        } : undefined)
        .catch((error: unknown): LLMResult<P.ConversationOutput> => {
          if (!(error instanceof ModelCooldown) || !fallback) throw error;
          pause = error;
          return { ok: false, error: error.kind, ms: fallback.ms };
        });
      if (fallback) {
        stopAfterFallback = true;
        used.push(fallback.call_id);
        return revision === contentRevision(d.db) ? checked(fallback.data as P.ConversationOutput).output : null;
      }
      if (!r.ok) {
        failure = { error: classifyModelError(r.error), discarded: r.discarded };
        return null;
      }
      used.push(r.call_id);
      const output = checked(r.data).output;
      if (!output) failure = { error: "schema_mismatch" };
      return output;
    };
    try {
      const candidates: P.ConversationOutput[] = [];
      for (const req of parts) {
        const candidate = await summarize(req);
        if (!candidate) break;
        candidates.push(candidate);
        if (stopAfterFallback) break;
      }
      const out = candidates.length !== parts.length ? null
        : merge ? stopAfterFallback ? null : await summarize(merge(candidates)) : candidates[0]!;
      if (!out) {
        if (stopAfterFallback) break;
        if (!failure || failure.discarded) continue;
        const category = modelErrorCategory(failure.error);
        const serviceFailure = category === "timeout" || category === "server_error";
        consecutiveServiceFailures = serviceFailure ? consecutiveServiceFailures + 1 : 0;
        if (category === "content_refused") {
          backoff.set(g.id, { key, count: 0, at: clock(), until: 0 });
          if (sessionRequest) rememberContentRefusal(store, sessionRequest, clock());
        } else if (conversationPausesForError(failure.error)) {
          break;
        } else if (category === "network" && done === 0) {
          backoff.set(g.id, {
            key, count: previous?.count ?? 0, at: clock(), until: previous?.until ?? 0,
            released: previous?.released, queueTail: true,
          });
          break;
        } else {
          const hours = conversationSummary.rules.failureBackoffHours;
          const count = Math.min((previous?.count ?? 0) + 1, hours.length);
          const at = clock();
          const next: ConversationFailure = { key, count, at, until: at + hours[count - 1]! * HOUR };
          if (serviceFailure) next.serviceFailure = true;
          if (previous?.released) next.released = true;
          backoff.set(g.id, next);
          if (consecutiveServiceFailures >= conversationSummary.rules.consecutiveServiceFailures) break;
        }
        continue;
      }
      consecutiveServiceFailures = 0;
      backoff.delete(g.id);
      const nameSpellings = resolveNameSpellings(candidates.flatMap(candidate => candidate.name_spellings ?? []), terms ?? [], spellingLines);
      const spelled = acceptedSpellingPairs(nameSpellings, spellingLines);
      const spell = (text: string) => spellSummaryText(text, spelled);
      const persisted: Summary = {
        ...(nameSpellings.length ? { name_spellings: nameSpellings } : {}), title: spell(out.title), summary: spell(out.summary),
        points: out.points.map(point => spell(point.text)),
        point_sources: out.points.map(point => (point.lines ?? []).flatMap(line => sources.get(line) ?? [])) };
      // 调用期间记录可能被删或者接上了新的一段：组成变了就不写，下一轮重来。
      applied = d.db.db.transaction(() => {
        if (revision !== contentRevision(d.db) || JSON.stringify(lines(g)) !== JSON.stringify(turns) ||
            !saveLocalSummary(d.db, g, captured, persisted, aliases)) return false;
        for (const id of used) appliedCall(d.db, id);
        return true;
      }).immediate();
      if (applied) {
        done++;
        const savedAt = clock();
        for (const failure of backoff.values()) {
          if (failure.serviceFailure && !failure.released && failure.until > savedAt) {
            failure.until = 0;
            failure.released = true;
          }
        }
      }
    } finally {
      // A different failure record may already have replaced the tail marker.
      if (requested && previous?.queueTail && backoff.get(g.id) === previous) {
        if (previous.count === 0) backoff.delete(g.id);
        else previous.queueTail = false;
      }
      if (!applied) for (const id of used) discardedCall(d.db, id);
    }
    if (stopAfterFallback) break;
  }
  if (pause) throw pause;
  return { calls, done, pending: todo.length - done };
}

function nameNominations(store: DistillStore) {
  const rows = store.hub.db.prepare<[], Pick<Thread, "id" | "title" | "brief">>(
    "SELECT id,title,brief FROM threads WHERE project_hint IS NULL AND project_id IS NULL AND status IN ('active','paused','done')").all();
  if (!rows.length) return [];
  const projects = store.projects();
  if (!projects.length) return [];
  const ignored = store.ignoredProjectKeys(), rules = new DistillRules(store);
  const hasIgnoredKeys = Object.values(ignored).some(keys => keys.length);
  // 别名索引还要检查修正记录。只在有聊天排除项时取一次，版本冲突时随本轮结果一起放弃。
  const aliases = ignored.chats.length ? chatAliases(store.hub, "distill") : null;
  return rows.flatMap(t => {
    const p = projectByName(projects, `${t.title}\n${t.brief ?? ""}`, ignored);
    if (!p || (hasIgnoredKeys && threadFrames(store, t.id).some(frame => rules.hasIgnoredProjectKey(frame, ignored, aliases)))) return [];
    return [{ project: p.id, thread: t.id }];
  });
}

/** 没有项目候选的线程按名字找一个候选，交给下一次 classify / digest 判断（见 projectByName）。 */
export function nominateByName(store: DistillStore): number {
  // 改名不一定改变正文版本。写锁内只核对版本和落库，逐片段的排除检查必须在锁外做。
  const dataVersion = () => store.hub.db.pragma("data_version", { simple: true });
  const revision = contentRevision(store.hub);
  for (let attempt = 0; attempt < 3; attempt++) {
    const version = dataVersion();
    const nominations = nameNominations(store);
    if (!nominations.length && version === dataVersion()) return 0;
    const applied = store.hub.db.transaction(() => {
      if (revision !== contentRevision(store.hub)) return 0;
      if (version !== dataVersion()) return null;
      // domain 清空：已提炼过的线程走一次 classify 重新判断是否属于这个项目。
      const nominate = store.hub.db.prepare(`UPDATE threads SET project_hint=?,domain=NULL WHERE id=?
        AND project_hint IS NULL AND project_id IS NULL AND EXISTS (SELECT 1 FROM projects WHERE id=?)`);
      return nominations.reduce((count, { project, thread }) => count + nominate.run(project, thread, project).changes, 0);
    }).immediate();
    if (applied !== null) return applied;
  }
  return 0; // 其他连接持续写入时留到下一轮。
}

/** 判断规则改过一次：在仓库里做的学习从"生活"改算工作（用户 2026-11-12 确认）。之前判成生活、有候选项目的线程重判一次。 */
const CLASSIFY_RULES_VERSION = 2;
export function reclassifyAfterRuleChange(store: DistillStore): number {
  if ((store.getState<number>("classify_rules") ?? 1) >= CLASSIFY_RULES_VERSION) return 0;
  const n = store.hub.db.prepare("UPDATE threads SET domain=NULL WHERE domain='life' AND project_hint IS NOT NULL").run().changes;
  store.setState("classify_rules", CLASSIFY_RULES_VERSION);
  return n;
}

/** 没有新片段的存量线程走轻量判断；有新片段的留给 digest 一起判断。 */
export async function classifyStep(d: Deps, store: DistillStore) {
  const lang = readGeneral(d.db).language;
  let calls = 0, updated = 0, failed = 0;
  reclassifyAfterRuleChange(store);
  nominateByName(store);
  const rows = store.hub.db.prepare("SELECT id FROM threads WHERE domain IS NULL ORDER BY last_ms DESC,id").all() as { id: string }[];
  const coverage = store.hub.db.prepare<[string], { id: string; records: number }>(`
    SELECT f.id,json_array_length(f.record_ids) AS records
    FROM assignments a JOIN frames f ON f.id=a.frame_id WHERE a.thread_id=?`);
  for (const { id } of rows) {
    if (calls >= LIMITS.threadsPerRound) break;
    const frames = coverage.all(id);
    if (frames.length) {
      const mark = store.getState<DigestMark>(`digest:${id}`);
      if (!mark) continue;
      const covered = new Set(mark.frames);
      if (covered.size !== frames.length || frames.some(f => !covered.has(f.id)) ||
          frames.reduce((n, f) => n + f.records, 0) < mark.records) continue;
    }
    calls++;
    try {
      const revision = contentRevision(d.db);
      const t = store.thread(id)!;
      const r = await complete<P.Classification>(d, { tier: "minute", task: "classify", system: P.getPrompts(lang).CLASSIFY_SYSTEM,
        prompt: P.classifyPrompt(t, projectHint(store, t), lang), schema: P.CLASSIFY_SCHEMA });
      if (!r.ok) { failed++; continue; }
      const applied = store.hub.db.transaction(() => {
        if (revision !== contentRevision(d.db)) { discardedCall(d.db, r.call_id); return false; }
        applyClassification(store, id, r.data);
        appliedCall(d.db, r.call_id);
        return true;
      }).immediate();
      if (applied) updated++; else failed++;
    } catch (error) {
      if (error instanceof ModelCooldown) throw error;
      failed++;
    }
  }
  return { calls, updated, failed };
}

/**
 * 选哪些待更新线程重写详细版。all：每小时那轮写全部待更新的（2026-11-20 起当天仍在进行的也写，
 * 让新会话带入和时间线同步）。wanted：每 15 分钟的快轮只处理被打开或被 Agent 读取的。
 */
export type DigestSelect = "all" | "wanted";
export async function digestStep(d: Deps, store: DistillStore, now: number, select: DigestSelect = "all") {
  const log = d.log ?? (() => {});
  let updated = 0, failed = 0, refused = 0, facts = 0, calls = 0, dropped = 0, invalidInference = 0;
  const wanted = store.wantedDigests();
  const pendingRows = store.hub.db.prepare<[], { id: string }>("SELECT id FROM threads WHERE needs_regen=1 AND status!='abandoned' ORDER BY last_ms DESC").all();
  const pendingIds = new Set(pendingRows.map(r => r.id));
  const stale = [...wanted].filter(id => !pendingIds.has(id));
  if (stale.length) { for (const id of stale) wanted.delete(id); store.setState("digest_wanted", [...wanted]); }
  const threads = pendingRows
    .filter(r => select === "all" || wanted.has(r.id))
    .sort((x, y) => Number(wanted.has(y.id)) - Number(wanted.has(x.id)))
    .slice(0, LIMITS.threadsPerRound);
  for (const { id } of threads) {
    let revision = contentRevision(d.db);
    let input = threadSummaryInput(store, id);
    const thread = store.thread(id);
    if (!thread?.needs_regen || thread.status === "abandoned") continue;
    const lang = readGeneral(d.db).language;
    const stillCurrent = () => revision === contentRevision(d.db) && input === threadSummaryInput(store, id);
    const frames = threadFrames(store, id);
    const countOf = (ids: Set<string>) => frames.filter(f => ids.has(f.id)).reduce((n, f) => n + f.record_ids.length, 0);
    if (!frames.length) {
      store.hub.db.transaction(() => {
        if (!stillCurrent()) return;
        store.upsertThread({ ...thread, detail: null, brief: null, needs_regen: 0, updated_at: toLocalIso(now) });
        store.setState(`digest:${id}`, null);
      }).immediate();
      continue;
    }
    const mark = store.getState<DigestMark>(`digest:${id}`);
    const present = new Set(frames.map(f => f.id));
    // 片段或记录被删过就整条线程从头重建，保证删掉的内容不会留在详细版里。
    let rebuild = !mark || mark.frames.some(f => !present.has(f)) || countOf(new Set(mark.frames)) < mark.records;
    const done = new Set(rebuild ? [] : mark!.frames);
    let fresh = frames.filter(f => !done.has(f.id));
    const toPieces = () => {
      const audioSummary = audioSummaryLookup(store.hub, fresh);
      return digestPieces(fresh.map(f => frameView(store, f, { maxRecords: Infinity, excerpt: () => Infinity, audioSummary })), LIMITS.digestChars);
    };
    let pieces = toPieces();
    // 部分成功后原记录被删除/移走时，旧分段摘要也必须从头重建。
    const doneParts = new Set(rebuild ? [] : mark!.parts);
    if (doneParts.size) {
      const presentParts = new Set(pieces.map(p => p.key));
      if ([...doneParts].some(key => !presentParts.has(key))) {
        rebuild = true; done.clear(); doneParts.clear(); fresh = frames; pieces = toPieces();
      }
    }
    // Late material can contain independent decisions. Keep the original chronology and
    // reconcile only facts whose supporting passages actually describe a replacement.
    let factInput = threadFactInput(store, id);
    let detail: unknown = rebuild ? { goal: "", progress: "", artifacts: { files: [], urls: [], commands: [], people: [] }, quotes: [] } : thread.detail;
    if (detail && typeof detail === "object" && "quotes" in detail && Array.isArray(detail.quotes)) {
      detail = { ...detail, quotes: detail.quotes.filter(q => typeof q?.text === "string" && typeof q.record_id === "string"
        && groundedQuote(quoteVersion(store.hub, publicEvidenceRecord(store.hub, q.record_id)), q.text)) };
    }
    let title = thread.title, ok = true, contentRefused = false;
    // 被内容审核拦过的片段先排除，其余照常写；缓存过期或清空后，有新内容时顺带再试。
    const isRefused = cachedContentRefusals(store, d.now?.() ?? now);
    const left = pieces.filter(p => !doneParts.has(p.key));
    const open = left.filter(p => !isRefused(() => digestPieceRefusal(p)));
    let refusedPieces = left.length - open.length, wrote = false;
    const chunks = batches(open, x => x.chars + 1, LIMITS.digestChars - 1, 50);
    // 用户纠错也使详细版失效；不能在没有新片段时绕过详细版、只改简略版。
    if (!chunks.length && factInput.changedSince(mark)) chunks.push([]);
    while (chunks.length) {
      const chunk = chunks.shift()!;
      if (!stillCurrent()) { ok = false; break; }
      calls++;
      const asOf = factInput.history.length ? { ...(detail as object), decision_history: factInput.history } : detail;
      const views = chunk.map(x => x.v);
      const read = factEvidence(store);
      const readQuote = (record: string) => quoteVersion(store.hub, read(record));
      const request = threadRequest({ title, detail: asOf }, factInput.views, views, projectHint(store, store.thread(id)!), readQuote, lang);
      const req: LLMRequest = { tier: "hour", task: "thread_digest", system: P.getPrompts(lang).THREAD_SYSTEM, prompt: request.prompt, schema: request.schema, refs: request.refs };
      const r = await complete<ThreadModelOutput>(d, req);
      if (!r.ok) {
        const error = classifyModelError(r.error);
        if (r.notSent) calls--;
        else log(JSON.stringify({ step: "digest", ok: false, category: error }));
        if (!r.discarded && isContentRefusal(error)) {
          if (chunk.length > 1) { chunks.unshift(...halves(chunk)); continue; }
          if (chunk.length) {
            rememberContentRefusal(store, digestPieceRefusal(chunk[0]!), d.now?.() ?? now, { thread: id });
            refusedPieces++;
            continue;
          }
          contentRefused = true; // 只为用户纠错重写，没有片段可拆。
        }
        ok = false; break;
      }
      const known = new Set(chunk.flatMap(x => x.v.records.map(rec => rec.id)).filter(Boolean));
      ok = store.hub.db.transaction(() => {
        if (!stillCurrent()) { discardedCall(d.db, r.call_id); return false; }
        const out = request.decode(r.data);
        applyClassification(store, id, out);
        // 改归属可能在本事务内撤下其他事项。下一次模型调用仍要检查之后发生的写入。
        revision = contentRevision(d.db);
        const delta = applyFactDelta(store, id, views, out, now, read);
        facts += delta.inserted;
        dropped += delta.dropped;
        invalidInference += delta.invalidInference;
        factInput = threadFactInput(store, id);
        // 只接受原记录中逐字存在的原话；AI 会话必须来自单段用户发言，不能串到 AI 回复。
        const prevQuotes = ((detail as { quotes?: { record_id: string }[] })?.quotes ?? []).map(q => q.record_id);
        const allowed = new Set([...known, ...prevQuotes]);
        detail = { ...out.detail, quotes: out.detail.quotes.filter(q => allowed.has(q.record_id) && groundedQuote(readQuote(q.record_id), q.text)) };
        title = out.title.trim() || title;
        store.upsertThread({ ...store.thread(id)!, title, detail });
        for (const piece of chunk) doneParts.add(piece.key);
        const incomplete = new Set(pieces.filter(p => !doneParts.has(p.key)).map(p => p.frameId));
        for (const frame of fresh) if (!incomplete.has(frame.id)) done.add(frame.id);
        const partial = pieces.filter(p => !done.has(p.frameId) && doneParts.has(p.key)).map(p => p.key);
        store.setState(`digest:${id}`, { frames: [...done], records: countOf(done), ...factInput.checkpoint,
          ...(partial.length ? { parts: partial } : {}), brief_frames: mark?.brief_frames ?? (thread.brief ? mark?.frames ?? [] : []),
          brief_stamp: rebuild ? undefined : mark?.brief_stamp } satisfies DigestMark);
        input = threadSummaryInput(store, id);
        appliedCall(d.db,r.call_id);
        return true;
      }).immediate();
      if (!ok) break;
      wrote = true;
    }
    // 内容审核拦下的事项按跳过算，同一段 7 天内不再发。记成失败会让慢步骤每 15 分钟整轮重跑。
    if (contentRefused || refusedPieces) refused++;
    // 还没有任何片段写进详细版时，没有内容可供一句话摘要，留着待整理。
    if (contentRefused || ok && refusedPieces && !wrote && !doneParts.size && !done.size) continue;
    const model = ok && !rebuild && mark?.brief_stamp && d.llm.summaryModelKey ? await d.llm.summaryModelKey() : null;
    if (!ok || !stillCurrent()) { failed++; log(JSON.stringify({ step: "digest", ok: false })); continue; }
    const brief = await makeBrief(d, briefRequest("thread_brief", title, detail, lang), model,
      store.thread(id)?.brief, rebuild ? undefined : mark?.brief_stamp);
    if (!brief?.reused) calls++;
    if (brief === null) { failed++; continue; }
    const applied = store.hub.db.transaction(() => {
      if (!stillCurrent()) { discardedCall(d.db, brief.call_id); return false; }
      store.upsertThread({ ...store.thread(id)!, brief: brief.text, needs_regen: 0, updated_at: toLocalIso(now) });
      // Model chunks can update the detailed version before a brief succeeds.
      const digest = store.getState<DigestMark>(`digest:${id}`);
      if (digest) store.setState(`digest:${id}`, { ...digest, brief_frames: [...done], brief_stamp: brief.stamp } satisfies DigestMark);
      const projectId = store.thread(id)!.project_id;
      if (projectId) store.hub.db.prepare("UPDATE projects SET needs_regen=1 WHERE id=?").run(projectId);
      appliedCall(d.db,brief.call_id);
      return true;
    }).immediate();
    if (applied) updated++; else failed++;
  }
  return { calls, updated, failed, ...(refused ? { refused } : {}), facts, dropped_ungrounded: dropped, dropped_invalid_inference: invalidInference };
}

// ---------------- 合并重复线程（每天一次） ----------------

/**
 * 同一件事被拆成几条线程时并成一条（2026-11-12 实测：整理启用前的历史时，同一批里给 Familiar 发版、首期 Weekly
 * 各起了两个标题，之后两条各自长大）。只并同一领域、不分属两个项目的；片段最多的那条留下。
 */
export async function dedupStep(d: Deps, store: DistillStore, now: number) {
  const revision = contentRevision(d.db);
  const lang = readGeneral(d.db).language;
  const rows = store.hub.db.prepare(`SELECT t.id,t.title,t.brief,t.status,t.project_id,t.domain,t.first_ms,t.last_ms,
    (SELECT count(*) FROM assignments a WHERE a.thread_id=t.id) AS frames FROM threads t
    WHERE brief IS NOT NULL AND (status IN ('active','paused') OR (status='done' AND last_ms>?)) ORDER BY last_ms DESC LIMIT ?`).all(now - LIMITS.assignDoneWindow, LIMITS.dedupThreads) as (Thread & { frames: number })[];
  if (rows.length < 2) return { calls: 0, merged: 0, failed: 0 };
  const names = projectNames(store);
  const views = rows.map(t => ({ id: t.id, title: t.title, brief: t.brief ?? "", project: t.project_id ? names.get(t.project_id) ?? null : null, status: t.status, first: t.first_ms ? clock(t.first_ms) : "", last: t.last_ms ? clock(t.last_ms) : "" }));
  const r = await complete<P.DedupOutput>(d, { tier: "hour", task: "dedupe", system: P.getPrompts(lang).DEDUP_SYSTEM, prompt: P.dedupPrompt(views, lang), schema: P.DEDUP_SCHEMA });
  if (!r.ok) return { calls: 1, merged: 0, failed: 1 };
  const byId = new Map(rows.map(t => [t.id, t]));
  let merged = 0;
  const applied = store.hub.db.transaction(() => {
    if (revision !== contentRevision(d.db)) { discardedCall(d.db, r.call_id); return false; }
    for (const g of r.data.groups) {
      if (g.confidence < LIMITS.dedupConfidence) continue;
      const members = [...new Set(g.thread_ids)].map(id => byId.get(id)).filter((t): t is Thread & { frames: number } => !!t && !!store.thread(t.id));
      if (members.length < 2) continue;
      if (new Set(members.map(t => t.domain).filter(Boolean)).size > 1) continue;
      if (new Set(members.map(t => t.project_id).filter(Boolean)).size > 1) continue;
      const [target, ...rest] = members.sort((a, b) => b.frames - a.frames || (b.last_ms ?? 0) - (a.last_ms ?? 0));
      for (const t of rest) { store.mergeThreads(t.id, target!.id, new Date(now).toISOString()); merged++; }
    }
    appliedCall(d.db,r.call_id);
    return true;
  }).immediate();
  return { calls: 1, merged, failed: Number(!applied) };
}

// ---------------- 4. 项目 ----------------

export async function projectStep(d: Deps, store: DistillStore, now: number) {
  let updated = 0, failed = 0, calls = 0, legacy = 2;
  const projects = store.hub.db.prepare<[], { id: string }>("SELECT id FROM projects ORDER BY last_ms DESC,id DESC").all();
  for (const { id } of projects) {
    // needs_regen 只标记详细版输入失效；简略版失败由独立检查点重试。
    const pendingKey = `project_brief:${id}`, outputKey = `project_output:${id}`;
    const snapshot = d.db.db.transaction(() => {
      const p = store.project(id), pending = store.getState<boolean>(pendingKey);
      if (!p) return null;
      if (!p.needs_regen && !pending) {
        const review = decisionReviewStatus(store, id);
        if (review === "complete" || review === "legacy" && !legacy) return null;
        if (review === "legacy") legacy--;
      }
      return { p, pending, revision: contentRevision(d.db), lang: readGeneral(d.db).language, input: projectSummaryInput(store, id) };
    })();
    if (!snapshot) continue;
    const { p, pending, lang } = snapshot;
    let { input, revision } = snapshot;
    const stillCurrent = () => revision === contentRevision(d.db) && input === projectSummaryInput(store, id);
    const decisions = p.needs_regen || !pending ? projectDecisions(store, id) : null;
    if (!p.needs_regen && !pending && !decisions?.canCompare) {
      if (decisions?.changed) d.db.db.transaction(() => { if (stillCurrent()) decisions.save(); }).immediate();
      continue;
    }
    const published = store.getState<{ full?: string; fact_ids?: string[]; brief?: string }>(outputKey);
    let detailMark = pending && published?.full ? { full: published.full, fact_ids: published.fact_ids } : null;
    let detail = p.detail;
    if (p.needs_regen || detail == null || decisions?.canCompare) {
      const threads = store.hub.db.prepare<[string], Thread>(`SELECT id,title,brief,status,last_ms,active_minutes
        FROM threads WHERE project_id=? AND status!='abandoned' ORDER BY last_ms DESC LIMIT 20`).all(p.id);
      const last = Math.max(0, ...threads.map(t => t.last_ms ?? 0));
      const salience = threads.reduce((s, t) => s + (t.active_minutes ?? 0) * Math.exp(-(now - (t.last_ms ?? 0)) / (7 * DAY)), 0);
      const described = threads.filter(t => t.brief);
      // 没有可用线程时清掉旧摘要，避免已移出的生活内容继续从项目摘要注入。
      if (!described.length && !decisions?.canCompare) {
        store.hub.db.transaction(() => {
          if (!stillCurrent() || !store.project(id)) return;
          store.setState(pendingKey, null);
          store.setState(outputKey, null);
          decisions?.save();
          store.upsertProject({ ...store.project(id)!, brief: null, detail: null, last_ms: last || p.last_ms, salience, needs_regen: 0, updated_at: toLocalIso(now) });
        }).immediate();
        continue;
      }
      const views: P.ThreadView[] = described.map(t => ({ id: t.id, title: t.title, brief: t.brief ?? "", project: p.name, status: t.status, last: t.last_ms ? clock(t.last_ms) : "" }));
      const evidenceKey = `project_evidence_at:${id}`;
      const evidenceAt = store.getState<number>(evidenceKey);
      const request = projectRequest(store, p.id, p.name, views, evidenceAt ?? now - 3 * DAY, lang, decisions ?? undefined);
      const saveDecisions = (current: typeof p, replaced: boolean) => {
        decisions?.save(replaced);
        if (replaced) {
          store.upsertProject({ ...current, detail: null, brief: null, needs_regen: 1 });
          store.setState(pendingKey, null);
          store.setState(outputKey, null);
        }
      };
      // 先独立核对两层现有产物。需要检查的新依据、改口不能由摘要的命中替代。
      let sameDetail = false, sameOutput = false;
      if (detail && evidenceAt != null && published?.full && published.fact_ids && !request.hasCompletionEvidence && d.llm.summaryModelKey) {
        const model = await d.llm.summaryModelKey();
        if (!stillCurrent()) { failed++; continue; }
        sameDetail = published.full === summaryStamp(model, request.projection(published.fact_ids), detail);
        sameOutput = sameDetail && !pending && p.brief != null && !!published.brief &&
          published.brief === summaryStamp(model, briefRequest("project_brief", p.name, detail, lang), p.brief);
      }
      if ((!p.needs_regen || sameOutput) && !pending && detail && p.brief != null && evidenceAt != null && views.length && request.review) {
        calls++;
        const review = await complete<DecisionReviewOutput>(d, { tier: "hour", task: "project", ...request.review, refs: request.refs });
        if (!review.ok) { failed++; continue; }
        const result = store.hub.db.transaction(() => {
          const current = store.project(id);
          if (!current || !stillCurrent()) { discardedCall(d.db, review.call_id); return "stale"; }
          appliedCall(d.db, review.call_id);
          // 有未决冲突时仍用同一批证据完整整理，再推进检查点。
          if (review.data.unresolved !== false) return "full";
          const changes = review.data.decision_replacements;
          const replaced = (decisions?.apply(changes) ?? 0) > 0;
          // An ungrounded proposed replacement is not a clean bill of health.
          if (changes.length && !replaced) return "full";
          saveDecisions(current, replaced);
          if (current.needs_regen && !replaced) store.upsertProject({ ...current, last_ms: last, salience, needs_regen: 0 });
          return "done";
        }).immediate();
        if (result === "stale") failed++;
        if (result !== "full") continue;
      }
      if (decisions && !decisions.canCompare && (sameOutput || pending && sameDetail)) {
        const saved = store.hub.db.transaction(() => {
          if (!stillCurrent()) return false;
          decisions.save();
          store.upsertProject({ ...p, last_ms: last, salience, needs_regen: 0 });
          if (pending) input = projectSummaryInput(store, id);
          return true;
        }).immediate();
        if (!saved) { failed++; continue; }
        if (!pending) continue;
      } else {
        calls++;
        const r = await complete<ProjectModelOutput>(d, { tier: "hour", task: "project", system: P.getPrompts(lang).PROJECT_SYSTEM,
          prompt: request.prompt, schema: request.schema, refs: request.refs });
        if (!r.ok) { failed++; continue; }
        detail = { goal: r.data.goal, status: r.data.status, people: r.data.people };
        // 提议消解或替代时，事实集可能发生变化。即使建议因依据不足被拒绝，也不复用这次详细版。
        const full = r.data.resolutions?.length || r.data.decision_replacements?.length
          ? undefined : summaryStamp(r.summaryModelKey, request.projection(request.factIds), detail);
        detailMark = full ? { full, fact_ids: request.factIds } : null;
        const applied = store.hub.db.transaction(() => {
          const current = store.project(id);
          if (!current || !stillCurrent()) { discardedCall(d.db, r.call_id); return false; }
          const replaced = (decisions?.apply(r.data.decision_replacements ?? []) ?? 0) > 0;
          saveDecisions(current, replaced);
          request.apply(r.data, now);
          store.setState(evidenceKey, now);
          if (replaced) {
            appliedCall(d.db,r.call_id);
            return "rewrite";
          }
          store.upsertProject({ ...current, detail, last_ms: last, salience, needs_regen: 0, updated_at: toLocalIso(now) });
          store.setState(pendingKey, true);
          store.setState(outputKey, detailMark);
          input = projectSummaryInput(store, id);
          revision = contentRevision(d.db);
          appliedCall(d.db,r.call_id);
          return true;
        }).immediate();
        if (!applied) { failed++; continue; }
        if (applied === "rewrite") continue;
      }
    }
    const model = !pending && published?.brief && d.llm.summaryModelKey ? await d.llm.summaryModelKey() : null;
    if (!stillCurrent()) { failed++; continue; }
    const brief = await makeBrief(d, briefRequest("project_brief", p.name, detail, lang), model, p.brief, published?.brief);
    if (!brief?.reused) calls++;
    const applied = store.hub.db.transaction(() => {
      const current = store.project(id);
      if (!current || !stillCurrent()) {
        discardedCall(d.db, brief?.call_id);
        // If this detail is still awaiting its brief, retry from the changed inputs.
        if (current && revision === contentRevision(d.db) && store.getState<boolean>(pendingKey)) {
          store.hub.db.prepare("UPDATE projects SET needs_regen=1 WHERE id=? AND needs_regen=0").run(id);
        }
        return false;
      }
      if (!brief) return false;
      store.upsertProject({ ...current, brief: brief.text, updated_at: toLocalIso(now) });
      store.setState(pendingKey, null);
      store.setState(outputKey, brief.stamp ? { ...detailMark, brief: brief.stamp } : null);
      appliedCall(d.db,brief.call_id);
      return true;
    }).immediate();
    if (applied) updated++; else failed++;
  }
  return { calls, updated, failed };
}

// ---------------- 5. 当前状态（确定性，不调模型） ----------------

export function nowStep(store: DistillStore, now: number) {
  return store.hub.db.transaction(() => {
    const summary = nowSummary(store, now);
    store.setState("now", summary);
    return { threads: summary.detail.threads.length };
  }).immediate();
}

// ---------------- 6. 线程生命周期 ----------------

/** 用记录时间索引跳过同一天的其余记录。最后活动所在日不计入等待天数。 */
function usageDayCutoff(store: DistillStore, now: number, days: number): number | null {
  const latest = store.hub.db.prepare("SELECT MAX(t_start_ms) AS last FROM records WHERE t_start_ms<?");
  let before = now + 1;
  for (let day = 0; day < days; day++) {
    const { last } = latest.get(before) as { last: number | null };
    if (last === null) return null;
    before = localDayStartAt(last);
  }
  return before;
}

export function lifecycleStep(store: DistillStore, now: number) {
  const sql = store.hub.db;
  return sql.transaction(() => {
    const cutoff = usageDayCutoff(store, now, readGeneral(store.hub).archive_days);
    const empty = store.archiveEmptyWithdrawnThreads();
    const inactive = cutoff === null ? 0 : sql.prepare(`UPDATE threads SET status='archived'
      WHERE status IN ('active','paused') AND last_ms<?`).run(cutoff).changes;
    const expired = sql.prepare(`UPDATE pending SET resolved_at=?,resolution='expired'
      WHERE kind='thread_done' AND resolved_at IS NULL`).run(new Date(now).toISOString()).changes;
    const paused = sql.prepare("UPDATE threads SET status='paused' WHERE status='active' AND last_ms<?")
      .run(now - LIMITS.pauseAfter).changes;
    return { paused, asked: 0, archived: empty + inactive, expired };
  }).immediate();
}

// ---------------- 7. 日记 ----------------

/** refused：被内容审核拦下、留作草稿的段数。 */
type DayStepResult = { calls: number; ok: boolean; error?: ModelErrorCode; more?: boolean; refused?: number };

type PolishOutcomes = ReturnType<typeof composePolish>["outcomes"];
type ReviewSegments = Parameters<typeof reviewMaterial>[0];
type ReviewCheckpoints = { snapshot: PolishedSegment }[];

function reviewConversations(db: HubDB, start: number, end: number, now: number, lang: Lang) {
  const failures = conversationBackoff(db, now);
  return conversationReview(db, start, end, now, lang, (group, turns) => {
    const failure = failures.get(group.id);
    if (!failure) return false;
    const [, failedLang, failedMaterial] = JSON.parse(failure.key) as [unknown, Lang, string];
    return failedLang === lang && failedMaterial === conversationMaterial(group, turns);
  });
}

function selectedConversations(ready: { snapshot: PolishedSegment; conversation?: ConversationText | "waiting" }[]) {
  const selected = new Map<string, ConversationText>();
  for (const { snapshot, conversation } of ready) {
    if (conversation && conversation !== "waiting") selected.set(snapshot.id, conversation);
  }
  return selected;
}

function reviewSystem(lang: Lang, step: "DAY_SYSTEM" | "DAY_POLISH_SYSTEM", material: ReturnType<typeof reviewMaterial>) {
  const prompts = P.getPrompts(lang);
  const hints = prompts.DAY_CHECKS;
  const system: string[] = [prompts[step]];
  if (material.some(segment => "retry" in segment && segment.retry.reason === "invalid_refs")) system.push(prompts.DAY_RETRY_REFS_HINT);
  const missing = material.filter(segment => "retry" in segment && segment.retry.reason === "missing").map(segment => segment.key);
  if (missing.length) system.push(prompts.DAY_RETRY_MISSING_HINT + missing.join(", "));
  // Only locally generated keys and fixed instructions go in the system
  // message. Text from the records stays in the untrusted data block.
  for (const { key, evidence } of material) {
    const focus = [];
    const checks = sessionChecks(evidence);
    if (interruptedWithoutRecovery(evidence)) focus.push(hints.interruption);
    if (checks.risk) focus.push(hints.risk);
    if (checks.prerelease) focus.push(hints.prerelease);
    if (checks.multipleStops) focus.push(hints.multipleStops);
    if (evidence.some(e => !e.secondary && /模拟器|\bemulator\b/iu.test(e.text) &&
        /未.{0,18}(?:真机|手机)|\bnot (?:yet )?installed\b/iu.test(e.text))) focus.push(hints.coverage);
    if (evidence.some(e => e.secondary && e.key === key + ":r0")) focus.push(hints.receipts);
    if (focus.length) system.push(key + " " + focus.join(" "));
  }
  return system.join("\n");
}

function settleSegments(pending: ReviewCheckpoints, outcomes: PolishOutcomes | undefined, modelDependencies: string[],
  conversations: ReadonlyMap<string, ConversationText>) {
  const exhausted: NonNullable<PolishedSegment["failure"]>["reason"][] = [];
  const snapshots = pending.map(({ snapshot }) => {
    const outcome = outcomes?.get(snapshot.id);
    if (!outcome) return snapshot;
    const { pending: _pending, waiting_for_summary: _waiting, failure, ...entry } = snapshot;
    const local = conversations.get(snapshot.id);
    if (local && outcome.status === "polished") return { ...entry, outcome: outcome.status,
      conversation_summary: { id: local.id, version: local.version },
      model_dependencies: [...new Set([...snapshot.dependencies, ...local.recordIds])] };
    if (outcome.status !== "retry") return { ...entry, outcome: outcome.status, model_dependencies: modelDependencies,
      ...(outcome.status === "omitted" ? { omission_reason: outcome.reason } : {}) };
    const next = { reason: outcome.reason, count: (failure?.count ?? 0) + 1 };
    if (next.count === MAX_POLISH_FAILURES) exhausted.push(next.reason);
    return { ...snapshot, failure: next };
  });
  return { snapshots, exhausted };
}

const segmentRefusal = (segment: ReviewSegments[number]) =>
  refusalMarker("day", "day_segment", reviewMaterial([{ ...segment, key: "a" }]));

function refusedSegments(store: DistillStore, segments: ReviewSegments, now: number) {
  const isRefused = cachedContentRefusals(store, now);
  return new Set(segments.filter(segment => segment.evidence.length && isRefused(() => segmentRefusal(segment))).map(segment => segment.id));
}

type AcceptedCall = { callId?: string; ids: string[] };
type PolishRun = {
  /** 写成的段合成一份输出；一段都没写成时为 null。 */
  output: P.DayOutput | null; accepted: AcceptedCall[]; calls: number;
  /** 这一轮没处理成的段（超时、格式不合等），不算逐段重试次数。 */
  skipped: Set<string>;
  split: boolean; error?: ModelErrorCode; discarded?: true;
};

/**
 * 发一批时间线段。整批被内容审核拒绝时对半拆开再发，直到找出被拒的单段，记进缓存并加进 refused。
 * 拆开后的请求不带 context（已写好的前文）：单段仍被拒才能确定问题出在这一段自己的材料里。
 */
async function polishSegments(d: Deps, store: DistillStore, date: string, segments: ReviewSegments, refused: Set<string>, now: number,
  revision: number, request: (batch: ReviewSegments, withContext: boolean) => LLMRequest,
  ready: ReviewCheckpoints, { context = false, keepLocal = false } = {}): Promise<PolishRun> {
  const run: PolishRun = { output: null, accepted: [], calls: 0, skipped: new Set(), split: false };
  const outputs: P.DayOutput[] = [];
  const discard = () => { for (const { callId } of run.accepted.splice(0)) discardedCall(d.db, callId); };
  // 漏答沿用原有轮次和次数上限，单独一批补问，不让新输入或已写好的前文挤掉它。
  const missed = new Set(ready.filter(r => r.snapshot.failure?.reason === "missing").map(r => r.snapshot.id));
  const queue = [
    { batch: segments.filter(s => missed.has(s.id)), withContext: false },
    { batch: segments.filter(s => !missed.has(s.id)), withContext: context },
  ].filter(part => part.batch.length);
  run.split = queue.length > 1;
  while (queue.length) {
    const { batch, withContext } = queue.shift()!;
    // 等前一半时用户可能删了记录：旧材料不能再发出去。
    if (revision !== contentRevision(d.db)) { discard(); return { ...run, error: "unknown", discarded: true }; }
    let result: LLMResult<P.DayOutput>;
    try { result = await complete<P.DayOutput>(d, request(batch, withContext)); }
    catch (cause) {
      discard();
      if (!keepLocal || !(cause instanceof ModelCooldown)) throw cause;
      return { ...run, calls: run.calls + 1, error: classifyModelError(cause.kind) };
    }
    if (result.ok || !result.notSent) run.calls++;
    if (result.ok) {
      const keys = new Set(batch.map(s => s.key));
      outputs.push(run.split ? { highlight: null, items: result.data.items.filter(i => keys.has(i.activity)),
        omissions: result.data.omissions?.filter(i => keys.has(i.activity)) } : result.data);
      run.accepted.push({ callId: result.call_id, ids: batch.map(segment => segment.id) });
      continue;
    }
    if (result.discarded) { discard(); return { ...run, error: "unknown", discarded: true }; }
    const error = classifyModelError(result.error);
    if (!isContentRefusal(error)) {
      run.error ??= error;
      for (const segment of batch) run.skipped.add(segment.id);
    } else if (batch.length > 1) {
      run.split = true;
      queue.unshift(...halves(batch).map(half => ({ batch: half, withContext: false })));
    } else if (withContext) {
      queue.unshift({ batch, withContext: false });
    } else {
      rememberContentRefusal(store, segmentRefusal(batch[0]!), d.now?.() ?? now, { day: date });
      refused.add(batch[0]!.id);
    }
  }
  if (!outputs.length) return run;
  return { ...run, error: undefined, output: run.split
    ? { highlight: null, items: outputs.flatMap(o => o.items), omissions: outputs.flatMap(o => o.omissions ?? []) } : outputs[0]! };
}

function logPolishResult(d: Deps, step: "day" | "day_polish", accepted: AcceptedCall[],
  segments: ReviewSegments, ready: ReviewCheckpoints, outcomes: PolishOutcomes,
  exhausted: ReturnType<typeof settleSegments>["exhausted"]) {
  for (const call of accepted) {
    if (accepted.length === 1 || call.ids.some(id => outcomes.has(id))) appliedCall(d.db, call.callId);
    else discardedCall(d.db, call.callId);
  }
  const sent = new Set(segments.filter(segment => segment.evidence.length).map(segment => segment.id));
  const retried = ready.filter(({ snapshot }) => snapshot.failure && sent.has(snapshot.id)).length;
  const counts = { missing: 0, unverified_omission: 0, invalid_text: 0, invalid_refs: 0,
    invalid_refs_unmatched: 0, invalid_refs_secondary_only: 0, omission_accepted: 0 };
  const flagged = new Set<string>();
  for (const [id, outcome] of outcomes) {
    if (outcome.status === "retry") {
      counts[outcome.reason]++;
      if (outcome.invalid_refs) counts[`invalid_refs_${outcome.invalid_refs}`]++;
      flagged.add(id);
    } else if (outcome.status === "polished" && outcome.reported_omission) { counts.omission_accepted++; flagged.add(id); }
  }
  const count = counts.missing + counts.unverified_omission + counts.invalid_text + counts.invalid_refs + counts.omission_accepted;
  if (count) for (const { callId, ids } of accepted) {
    if (callId && (accepted.length === 1 || ids.some(id => flagged.has(id))))
      d.db.db.prepare("UPDATE runtime_calls SET error='schema_mismatch' WHERE id=? AND content_state='available'").run(callId);
  }
  const exhaustedCounts: Record<string, number> = {};
  for (const reason of exhausted) {
    const key = `exhausted_${reason}`;
    exhaustedCounts[key] = (exhaustedCounts[key] ?? 0) + 1;
  }
  // Diagnostics treat every step + category line as an error, so clean results stay out of the log.
  if (!count) return;
  d.log?.(JSON.stringify({ step, category: "schema_mismatch", count, ...counts,
    first_pass: sent.size - retried, retried, exhausted: exhausted.length, ...exhaustedCounts }));
}

const noAcceptedSegments = (outcomes: PolishOutcomes) =>
  outcomes.size > 0 && [...outcomes.values()].every(outcome => outcome.status === "retry");
const hasRetryBudget = (segment: PolishedSegment) => (segment.failure?.count ?? 0) < MAX_POLISH_FAILURES;

type DayPlan = ReturnType<typeof closingReview> | ReturnType<typeof incrementalReview>;

// Re-cut only when records arrived inside this window while the model was
// running. This is a read transaction, outside the writer lock. The final
// write still checks the entire snapshot, including all newly arrived rows.
function reconcileDay<T extends DayPlan>(store: DistillStore, date: string, start: number, end: number,
  initial: { revision: number; input: ReturnType<typeof daySummaryInput>; plan: T }, recut: () => T, retryChanged = false) {
  return store.hub.db.transaction(() => {
    if (initial.plan.withdrawn.size || initial.revision !== contentRevision(store.hub)) return;
    const added = appendedDayInput(store, date, start, end, initial.input);
    if (!added) return;
    const plan = recut();
    if (plan.withdrawn.size || JSON.stringify(plan.items) !== JSON.stringify(initial.plan.items)) return;
    // A late evaluation marker can disqualify earlier input even on the
    // first pass, when no published item exists to withdraw. The entire
    // model call saw that input, including otherwise unchanged activities.
    for (const id of plan.excluded) if (!initial.plan.excluded.has(id) && !added.ids.has(id)) return;
    const keep = unchangedReviewIds(initial.plan.ready, plan.ready, added.spans);
    for (const id of keep) {
      if (JSON.stringify(initial.plan.replacements.get(id)) !== JSON.stringify(plan.replacements.get(id)) ||
          "continuations" in initial.plan && "continuations" in plan &&
            initial.plan.continuations.get(id)?.item.id !== plan.continuations.get(id)?.item.id) keep.delete(id);
    }
    if (!keep.size && !retryChanged) return;
    return { plan, input: added.input, keep };
  })();
}

// 读完才知道是否要撤下旧段。若另一连接已在写，SQLite 无法等待读锁升级，
// 必须先回滚释放读锁，再预留写锁重新计算一次。模型请求始终在事务外。
function prepareDay<T>(db: HubDB, prepare: () => T): T {
  const snapshot = db.db.transaction(prepare);
  try { return snapshot(); }
  catch (error) {
    if (!isDatabaseBusy(error)) throw error;
    return snapshot.immediate();
  }
}

export async function dayStep(d: Deps, store: DistillStore, date: string, now: number,
  { retryExhausted = false, allowModel = true } = {}): Promise<DayStepResult> {
  const start = localDayStart(date);
  if (start === null || start > now) return { calls: 0, ok: false, error: "bad_request" };
  const next = localDayStartAt(start, 1);
  const bounds = localDayBounds(start);
  const end = Math.min(next, now + 1), cutoff = toLocalIso(Math.min(next, now));
  const cut = (detail: ReviewDetail | null, lang: Lang, attribution = store.dayAttribution(date, start, end, detail, next)) =>
    closingReview(d.db, start, end, detail, attribution, lang, retryExhausted, reviewConversations(d.db, start, end, now, lang));
  const initial = prepareDay(d.db, () => {
    const previous = (store.day(date)?.detail ?? null) as ReviewDetail | null;
    const attribution = store.dayAttribution(date, start, end, previous, next);
    const lang = readGeneral(d.db).language;
    const plan = cut(previous, lang, attribution);
    if (previous && plan.withdrawn.size) store.withdrawDayItems(date, previous, plan.withdrawn);
    return { revision: contentRevision(d.db), previous, lang, plan,
      input: daySummaryInput(store, date, start, end, plan.withdrawn.size ? undefined : attribution) };
  });
  const { revision, previous, lang } = initial;
  const { segments, ready, refreshed } = initial.plan;
  const conversations = selectedConversations(ready);
  const hasConversationText = conversations.size > 0 || refreshed.length > 0;
  if (!allowModel && !hasConversationText) return { calls: 0, ok: true };
  const modelSegments = segments.filter(segment => !conversations.has(segment.id));
  // 被内容审核拦过的段不再发，保持草稿；其余的照常整理。
  const refused = refusedSegments(store, modelSegments, d.now?.() ?? now);
  const batch = allowModel ? modelSegments.filter(segment => segment.evidence.length && !refused.has(segment.id)) : [];
  const failed = (calls: number, discarded = false, error?: ModelErrorCode) => {
    store.hub.db.transaction(() => {
      store.upsertDay({ date, needs_regen: 1 });
      store.setState(`day_failed:${date}`, discarded || isContentRefusal(error) ? null : true);
    })();
    return { calls, ok: false, ...(error ? { error } : {}) };
  };
  const request = (batch: ReviewSegments): LLMRequest => {
    const material = reviewMaterial(batch, ready);
    return { tier: "day", task: "day", system: reviewSystem(lang, "DAY_SYSTEM", material), timeoutMs: 300_000,
      prompt: P.dayPrompt(date, material, cutoff, lang), schema: P.daySchema(lang),
      normalizeOutput: value => P.normalizeDayOutput(value, lang),
      ...(lang === "en" ? { recheck: (value: unknown) => {
        const output = value as P.DayOutput;
        return englishDayProblem(output) ?? (output.highlight?.text ? P.summaryProblem(output.highlight.text, lang) : null);
      } } : {}),
    };
  };
  const run = batch.length
    ? await polishSegments(d, store, date, batch, refused, now, revision, request, ready, { keepLocal: hasConversationText }) : null;
  const calls = run?.calls ?? 0;
  if (run?.discarded) return failed(calls, true);
  if (run?.error && !hasConversationText) return failed(calls, false, run.error);
  // 这天只有被拒的段时没有内容可收尾，留着待整理。已有别的段时照常写概述。
  if (refused.size && !run?.output && !hasConversationText && !initial.plan.items.length && !initial.plan.retained.length &&
      !initial.plan.replacements.size) return failed(calls, false, "content_refused");
  const reconciled = run?.output ? reconcileDay(store, date, start, end, initial, () => cut(previous, lang)) : undefined;
  const { plan, input } = reconciled ?? initial;
  const unchanged = (id: string) => !reconciled || reconciled.keep.has(id);
  const attempted = modelSegments.filter(segment => !refused.has(segment.id) && !run?.skipped.has(segment.id));
  const attemptedIds = new Set(attempted.map(segment => segment.id));
  const publishable = segments.filter(segment => unchanged(segment.id) &&
    (allowModel && !run?.error && attemptedIds.has(segment.id) || conversations.has(segment.id)));
  // Never reuse a highlight from a batch with an invalidated segment.
  const output = run?.output ?? { highlight: null, items: [] };
  const { outcomes, itemIds, updates, rewriteOverview: conflictingOverview, ...composed } = composeReview(publishable,
    segments.every(segment => unchanged(segment.id)) ? output : { ...output, highlight: null },
    next, cutoff, plan.omittedRecordIds, plan.dependencyRecordIds, undefined, lang, plan, conversations);
  // 拆开发的几份各看不到全天，概述另写。
  const rewriteOverview = conflictingOverview || !!run?.split && !!run.output;
  const rejected = noAcceptedSegments(outcomes);
  const modelDependencies = [...new Set(attempted.flatMap(segment =>
    [...segment.dependencies, ...segment.evidence.map(e => e.reference.id)]))];
  const settled = settleSegments(plan.pending, outcomes, modelDependencies, conversations);
  const waiting = keepPublishedOnRetry(plan, settled.snapshots);
  const snapshots = [...plan.preserved.map(({ snapshot }) => snapshot), ...waiting.snapshots];
  // A merged item depends on every call that contributed text to it.
  const groupDependencies = new Map<string, Set<string>>();
  for (const segment of snapshots) {
    const id = itemIds.get(segment.id);
    if (!id) continue;
    const deps = groupDependencies.get(id) ?? new Set<string>();
    for (const dep of segment.model_dependencies ?? segment.dependencies) deps.add(dep);
    groupDependencies.set(id, deps);
  }
  for (const segment of snapshots) {
    const id = itemIds.get(segment.id);
    if (id) segment.model_dependencies = [...groupDependencies.get(id)!];
    if (id) segment.item_id = id !== segment.id ? id : undefined;
  }
  const pending = settled.snapshots.some(segment => segment.pending && hasRetryBudget(segment) &&
    !(refused.has(segment.id) && unchanged(segment.id)));
  const items = [...composed.items, ...plan.retained.map(item => updates.get(item.id) ?? item), ...waiting.items]
    .sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start));
  const members = new Set(items.flatMap(item => [...(item.record_ids ?? []), ...item.evidence.map(ref => ref.id)]));
  const savedSummary = plan.withdrawn.size || updates.size ? null : previous?.summary;
  const cachedOverview = !plan.withdrawn.size && !updates.size && !reviewWindowChanged(previous, bounds) &&
    (previous?.overview_closed || (previous?.overview_checked_ms ?? 0) >= next)
    ? previous?.overview_input : undefined;
  // A rewritten conversation can refresh its existing segment without another model call.
  const replacingConversations = new Set(previous?.items?.map(item => item.id));
  const refreshOnly = !!cachedOverview && !pending && !attempted.length && hasConversationText &&
    items.length === previous?.items?.length && [...conversations.keys()].every(id => replacingConversations.has(id));
  const reused = plan.items.length + plan.reserved.length + waiting.items.length;
  const overview = dayOverviewInput(store, date, items, plan.pointResults);
  const sameOverview = cachedOverview === overview.input;
  const previousOverview = sameOverview && savedSummary ? overviewOrDetails(overview.activities, lang, savedSummary) : savedSummary;
  // A partial pass may only add folded rows. Keep the cached text (including
  // an intentional null) together with the input it describes. The overview
  // step makes no request when that input is unchanged.
  const keepOverview = sameOverview || !!cachedOverview && !!previousOverview &&
    reused === previous?.items?.length && !conflictsWithRelease(overview.activities.flatMap(a => [a.title, a.description]), previousOverview);
  const fullDayOverview = run?.output && !pending && !reused && !hasConversationText && !rewriteOverview ? overview.input : undefined;
  const detail: ReviewDetail = {
    ...composed, ...bounds, items,
    summary: keepOverview ? previousOverview ?? null
      : rejected || refreshOnly || cachedOverview && reused === items.length ? previousOverview ?? composed.summary
      : !hasConversationText ? composed.summary ?? overviewFromDayItems(store.correctedTimelineItems(date, items), bounds, lang)
      // Keep the shown overview until the overview step rewrites it; with the model stopped that can take a while.
      : previousOverview ?? null,
    item_claims: { ...copyItemClaims(previous, [...plan.retained, ...waiting.items]), ...composed.item_claims },
    omitted_record_ids: composed.omitted_record_ids.filter(id => !members.has(id)),
    record_ids: [...new Set([...composed.record_ids, ...members])],
    polished_segments: [...snapshots, ...plan.carried],
    ...(now >= next && (fullDayOverview || sameOverview || previous?.overview_closed && cachedOverview) ? { overview_closed: true } : {}),
    ...(fullDayOverview ? { overview_input: fullDayOverview, overview_checked_ms: now }
      : refreshOnly ? { overview_input: overview.input, overview_checked_ms: previous?.overview_checked_ms }
      : cachedOverview ? { overview_input: cachedOverview, overview_checked_ms: previous?.overview_checked_ms } : {}),
    ...(!plan.withdrawn.size && previous?.overview_failure ? { overview_failure: previous.overview_failure } : {}),
  };
  const overviewDue = !sameOverview && !refreshOnly && (reused > 0 || hasConversationText || rewriteOverview) &&
    overview.activities.length > 0;
  let expected = input;
  const stillCurrent = () => localDayStart(date) === start && localDayStartAt(start, 1) === next &&
    revision === contentRevision(d.db) && expected.key === daySummaryInput(store, date, start, end).key;
  const saved = store.hub.db.transaction(() => {
    if (!stillCurrent()) {
      for (const { callId } of run?.accepted ?? []) discardedCall(d.db, callId);
      return false;
    }
    store.upsertDay({ date, detail, brief: detail.summary, needs_regen: Number(pending || overviewDue),
      ...(!rejected ? { updated_at: toLocalIso(now) } : {}) });
    store.setState(`day_failed:${date}`, rejected && pending ? true : null);
    if (run?.output) logPolishResult(d, "day", run.accepted, attempted, ready, outcomes, settled.exhausted);
    if (overviewDue) expected = daySummaryInput(store, date, start, end);
    return true;
  }).immediate();
  if (!saved) return failed(calls, true);
  if (overviewDue && allowModel && !run?.error) {
    // The overview covers the whole day. An arrival is harmless only if it
    // stays unlisted and the exact input to the overview still matches.
    const afterOverview = d.db.db.transaction(() => {
      if (revision !== contentRevision(d.db)) return detail;
      const added = appendedDayInput(store, date, start, end, expected);
      if (!added) return detail;
      const fresh = cut(detail, lang);
      if (fresh.withdrawn.size || fresh.pending.length || fresh.refreshed.length ||
          ![...added.ids].every(id => fresh.omittedRecordIds.includes(id)) ||
          dayOverviewInput(store, date, [...fresh.items, ...fresh.retained], fresh.pointResults).input !== overview.input) return detail;
      expected = added.input;
      return { ...detail, record_ids: [...detail.record_ids, ...added.ids],
        omitted_record_ids: [...detail.omitted_record_ids, ...added.ids] };
    });
    const brief = await overviewStep(d, store, date, now, afterOverview, stillCurrent, lang, overview, pending);
    if (brief.ok && rejected && pending) return { calls: calls + brief.calls, ok: false, error: "schema_mismatch" };
    return { ...brief, calls: calls + brief.calls };
  }
  if (run?.error) return { calls, ok: false, error: run.error };
  return rejected && pending ? { calls, ok: false, error: "schema_mismatch" } : { calls, ok: true };
}

/** 今天只逐段润色；概述由跨天收尾写入。 */
async function todayStep(d: Deps, store: DistillStore, now: number, timing: "fast" | "hourly" | "manual", progress: RoundProgress,
  organizeThrough?: number, allowModel = true): Promise<DayStepResult> {
  progress.step = "today";
  const date = localDateString(now), start = localDayStartAt(now);
  const bounds = localDayBounds(start);
  const end = now + 1;
  const cut = (detail: ReviewDetail | null, lang: Lang, attribution = store.dayAttribution(date, start, end, detail, Date.parse(bounds.day_end))) =>
    incrementalReview(d.db, start, now, detail, attribution, false, organizeThrough, reviewConversations(d.db, start, end, now, lang));
  const initial = prepareDay(d.db, () => {
    const previous = (store.day(date)?.detail ?? null) as ReviewDetail | null;
    const attribution = store.dayAttribution(date, start, end, previous, Date.parse(bounds.day_end));
    const lang = readGeneral(d.db).language;
    const plan = cut(previous, lang, attribution);
    if (previous && plan.withdrawn.size) store.withdrawDayItems(date, previous, plan.withdrawn);
    return { revision: contentRevision(d.db), previous, lang, plan,
      input: daySummaryInput(store, date, start, end, plan.withdrawn.size ? undefined : attribution) };
  });
  const { revision, previous, lang, plan: original } = initial;
  const { polish } = readTimelineSettings(d.db);
  if (!previous && !original.pending.length && !original.omittedIds([], []).length) return { calls: 0, ok: true };

  const mayPolish = organizeThrough !== undefined || polish === "after_segment" || (polish === "hourly" && timing !== "fast");
  const conversations = selectedConversations(original.ready);
  if (!mayPolish) {
    // Changing the text of an already-polished segment does not consume the user's model schedule.
    const published = new Set(previous?.items?.map(item => item.id));
    for (const id of conversations.keys()) if (!published.has(id)) conversations.delete(id);
  }
  const segments = mayPolish || conversations.size
    ? original.segments().filter(segment => mayPolish || conversations.has(segment.id)) : [];
  const hasConversationText = conversations.size > 0 || original.refreshed.length > 0;
  const modelSegments = segments.filter(segment => !conversations.has(segment.id));
  // 被内容审核拦过的段不再发，保持草稿；其余的照常润色。
  const refused = refusedSegments(store, modelSegments, d.now?.() ?? now);
  const batch = allowModel ? modelSegments.filter(segment => segment.evidence.length && !refused.has(segment.id)) : [];
  if (!allowModel && !hasConversationText) return { calls: 0, ok: true };
  if (organizeThrough !== undefined && !batch.length && !refused.size && !hasConversationText) return { calls: 0, ok: true };
  const recentItems = store.correctedTimelineItems(date, original.items, original.drafts()).filter(item => localDateString(Date.parse(item.t_start)) === date).slice(-5);
  const recent = recentItems.map(({ title, description }) => ({ title, description }));
  if (batch.length) progress.step = "day_polish";
  const request = (batch: ReviewSegments, withContext: boolean): LLMRequest => {
    const material = reviewMaterial(batch, original.ready);
    return { tier: "day", task: "day_polish", system: reviewSystem(lang, "DAY_POLISH_SYSTEM", material), timeoutMs: 300_000,
      prompt: P.dayPolishPrompt(date, material, withContext ? recent : [], lang),
      schema: P.daySchema(lang), normalizeOutput: value => P.normalizeDayOutput(value, lang),
      ...(lang === "en" ? { recheck: (value: unknown) => englishDayProblem(value as P.DayOutput) } : {}),
    };
  };
  const run = batch.length ? await polishSegments(d, store, date, batch, refused, now, revision, request, original.ready,
    { context: recent.length > 0, keepLocal: hasConversationText }) : null;
  const calls = run?.calls ?? 0;
  let error = run?.error;
  const reconciled = run?.output ? reconcileDay(store, date, start, end, initial, () => cut(previous, lang),
    organizeThrough !== undefined) : undefined;
  const { plan, input } = reconciled ?? initial;
  const stillCurrent = () => localDayStart(date) === start && localDayStartAt(start, 1) === Date.parse(bounds.day_end) &&
    revision === contentRevision(d.db) && input.key === daySummaryInput(store, date, start, end).key;
  const attempted = modelSegments.filter(segment => !refused.has(segment.id) && !run?.skipped.has(segment.id));
  const attemptedIds = new Set(attempted.map(segment => segment.id));
  const publishable = segments.filter(segment => (!reconciled || reconciled.keep.has(segment.id)) &&
    (allowModel && !run?.error && attemptedIds.has(segment.id) || conversations.has(segment.id)));
  const polished = publishable.length
    ? composePolish(publishable, run?.output ?? { highlight: null, items: [] }, lang, conversations, plan.replacements) : null;
  // All segments in this model call share its input, including any earlier polished context.
  const older = new Map(original.preserved.map(segment => [segment.id, segment]));
  const modelDependencies = [...new Set([
    ...attempted.flatMap(segment => [...segment.dependencies, ...segment.evidence.map(e => e.reference.id)]),
    ...recentItems.flatMap(item => older.get(item.id)?.model_dependencies ?? previous?.record_ids ?? item.record_ids ?? []),
  ])];
  const settled = settleSegments(plan.pending, polished?.outcomes, modelDependencies, conversations);
  if (polished && noAcceptedSegments(polished.outcomes) &&
      settled.snapshots.some(segment => polished.outcomes.has(segment.id) && hasRetryBudget(segment))) error = "schema_mismatch";
  const completed = settled.snapshots.filter(segment => !segment.pending);
  const processed = [...plan.preserved, ...completed];
  const waiting = keepPublishedOnRetry(plan, settled.snapshots);
  const snapshots = [...plan.preserved, ...waiting.snapshots].sort((a, b) => a.start - b.start);
  const items = [...plan.items, ...waiting.items, ...(polished?.items ?? [])].sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start));
  // 这一轮只有被拒的段：当天还没有别的段，或用户点了“现在整理”时，照实返回被拒。
  if (allowModel && refused.size && !run?.output && !error && !completed.length && (!items.length || organizeThrough !== undefined)) {
    error = "content_refused";
  }
  const windowChanged = reviewWindowChanged(previous, bounds) || plan.withdrawn.size > 0;
  const detail: ReviewDetail = {
    ...previous, ...bounds, items,
    item_claims: { ...copyItemClaims(previous, [...plan.items, ...waiting.items]), ...polished?.item_claims },
    summary: windowChanged ? null : previous?.summary ?? null,
    timeline: items.map(item => ({ start: item.t_start.slice(11, 16), end: item.t_end.slice(11, 16), text: item.title }))
      .filter(item => item.start !== item.end),
    cutoff: toLocalIso(Math.max(Date.parse(previous?.cutoff ?? "") || start,
      ...completed.map(snapshot => snapshot.end))),
    omitted_record_ids: plan.omittedIds(items, processed),
    polished_segments: snapshots,
    ...(organizeThrough !== undefined && plan.boundaries.length ? { organize_boundaries: plan.boundaries } : {}),
    record_ids: [],
  };
  if (windowChanged) {
    delete detail.overview_input;
    delete detail.overview_checked_ms;
    delete detail.overview_closed;
    delete detail.overview_failure;
  }
  detail.record_ids = [...new Set([...detail.omitted_record_ids, ...snapshots.flatMap(segment => segment.dependencies)])];
  const saved = d.db.db.transaction(() => {
    if (!stillCurrent()) {
      for (const { callId } of run?.accepted ?? []) discardedCall(d.db, callId);
      store.upsertDay({ date, needs_regen: 1 });
      return false;
    }
    if (JSON.stringify(previous) !== JSON.stringify(detail) || polished) {
      store.upsertDay({ date, detail, brief: detail.summary, needs_regen: 1,
        ...(completed.length || plan.refreshed.length ? { updated_at: new Date(d.now?.() ?? now).toISOString() } : {}) });
    }
    if (run || refused.size) store.setState(`day_failed:${date}`, error && !isContentRefusal(error) ? true : null);
    if (run?.output && polished) logPolishResult(d, "day_polish", run.accepted, attempted, original.ready, polished.outcomes, settled.exhausted);
    else for (const { callId } of run?.accepted ?? []) discardedCall(d.db, callId);
    return true;
  }).immediate();
  if (!saved) return { calls, ok: false, error: "unknown" };

  const more = plan.moreReady || reconciled && plan.ready.some(entry => !reconciled.keep.has(entry.snapshot.id));
  return { calls, ok: !error, ...(error ? { error } : {}), ...(refused.size ? { refused: refused.size } : {}),
    ...(organizeThrough !== undefined && !error && more ? { more: true } : {}) };
}

function dayOverviewInput(store: DistillStore, date: string, items: ReviewDetail["items"], pointResults: ReadonlySet<string>) {
  const projects = new Map<string, string | null>();
  // 带上开始时刻并按时间排：同一件事后来解决了，模型才能分清哪句是最新状态。
  const activities = store.correctedTimelineItems(date, items).filter(item =>
    !item.quiet && item.kind !== "focus" && (item.active_seconds > 0 || pointResults.has(item.id)) &&
    localDateString(Date.parse(item.t_start)) === date)
    .sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start))
    .map(({ t_start, title, description, project_id }) => {
      if (project_id && !projects.has(project_id)) projects.set(project_id, store.project(project_id)?.name ?? null);
      return { start: hhmm(Date.parse(t_start)), title, description, project: project_id ? projects.get(project_id) ?? null : null };
    });
  const prompt = P.dayOverviewPrompt(activities);
  const input = createHash("sha256").update(prompt).digest("hex");
  return { activities, prompt, input };
}

async function overviewStep(d: Deps, store: DistillStore, date: string, now: number,
  afterOverview: () => ReviewDetail, stillCurrent: () => boolean, lang: Lang,
  { activities, prompt, input }: ReturnType<typeof dayOverviewInput>, pending: boolean): Promise<DayStepResult> {
  const evidence = activities.flatMap(a => [a.title, a.description]);
  const result = await complete<{ summary: string | null }>(d, {
    tier: "day", task: "day_brief", system: P.getPrompts(lang).DAY_OVERVIEW_SYSTEM, timeoutMs: 300_000,
    prompt, schema: P.dayOverviewSchema(lang),
    recheck: (value, first) => {
      const s = (value as { summary: string | null }).summary;
      // 第一次写了内容、重试却返回空，按没改好处理，留用第一次的。
      if (s === null) return (first as { summary?: string | null } | undefined)?.summary ? (lang === "en" ? "Return a nonempty summary." : "summary 不能为空") : null;
      if (conflictsWithRelease(evidence, s)) return lang === "en"
        ? "Correct the release status. Use separate sentences for different releases. Mention a single-platform update on its own."
        : "核对发布状态。不同批次分句写，只有一端更新的那次只写这一端，不要把另一批的版本配给它。";
      return P.summaryProblem(s, lang);
    },
  });
  const detail = afterOverview();
  // 过往日期的概述反复写不合格时，同一份输入最多试 MAX_POLISH_FAILURES 次，之后留用已有的概述，不再每小时重试。
  // 限流、额度、网络这类错误不是这份输入的问题，不计数。
  const rejectedOverview = (error: ModelErrorCode): DayStepResult => {
    if (error !== "schema_mismatch") return { calls: Number(result.ok || !result.notSent), ok: false, error };
    return d.db.db.transaction((): DayStepResult => {
      if (!stillCurrent()) return { calls: 1, ok: false, error };
      const count = (detail.overview_failure?.input === input ? detail.overview_failure.count : 0) + 1;
      const exhausted = count >= MAX_POLISH_FAILURES;
      const next = { ...detail, overview_failure: { input, count },
        ...(exhausted ? { overview_input: input, overview_checked_ms: now } : {}) };
      store.upsertDay({ date, detail: next, brief: next.summary, ...(exhausted && !pending ? { needs_regen: 0 } : {}) });
      if (exhausted) (d.log ?? console.log)(JSON.stringify({ step: "day_brief", date, reason: "overview_rejected", count }));
      return { calls: 1, ok: false, error };
    }).immediate();
  };
  if (!result.ok) return rejectedOverview(classifyModelError(result.error));
  // 重试后仍超长时保留放得下的整句，句数仍要 2–4 句。
  const raw = result.data.summary === null ? null : redactString(result.data.summary).text.trim();
  const summary = raw === null ? null : P.fitSummary(raw, lang);
  const sentences = summary === null ? 0 : P.summarySentences(summary, lang);
  if (raw !== null && (summary === null || sentences < 2 || sentences > 4 || (lang === "en" && hasCjkLeakage(raw))
    || conflictsWithRelease(evidence, summary) || leaksActivityKey(summary, evidence))) {
    discardedCall(d.db, result.call_id);
    return rejectedOverview("schema_mismatch");
  }
  return d.db.db.transaction((): DayStepResult => {
    if (!stillCurrent()) {
      discardedCall(d.db, result.call_id);
      return { calls: 1, ok: false, error: "unknown" };
    }
    const { overview_failure: _settled, ...rest } = detail;
    const next = { ...rest, summary,
      overview_input: input, overview_checked_ms: now,
      ...(now >= Date.parse(detail.day_end ?? "") ? { overview_closed: true } : {}) };
    store.upsertDay({ date, detail: next, brief: next.summary, needs_regen: Number(pending), updated_at: new Date(d.now?.() ?? now).toISOString() });
    appliedCall(d.db, result.call_id);
    return { calls: 1, ok: true };
  }).immediate();
}

// ---------------- 一轮 ----------------

export interface RoundOptions { backfill?: boolean; slow?: boolean; days?: "all" | "past" | "none"; enabledDefault?: number; wantedDigestsOnFast?: boolean }

type RoundStep = "round" | "slice" | "config" | "conversations" | "assign" | "classify" | "dedup"
  | "digest" | "projects" | "lifecycle" | "now" | "day" | "day_polish" | "today";
interface RoundProgress { step: RoundStep }

/** 模型错误只记类别；其他异常保留能认出的类别，再附上步骤和代码位置，便于排查。 */
function roundFailure(error: unknown, step: RoundStep) {
  const category = classifyModelError(error);
  if (error instanceof ModelError || error instanceof ModelCooldown) return { error: category };
  return { error: category, step, ...exceptionLocation(error) };
}

/** 快步骤每轮都跑；slow=true 时再跑线程、项目和日记。冷却会在下次模型调用前中止这一轮。 */
export function distillRound(deps: Deps, opts: RoundOptions = {}) {
  return runRound(deps, opts, { step: "round" });
}

async function runRound(deps: Deps, opts: RoundOptions, progress: RoundProgress) {
  const clock = deps.now ?? Date.now, now = clock();
  const store = new DistillStore(deps.db);
  const out: Record<string, unknown> = { at: toLocalIso(now) };
  try { await distillRoundInner(deps, opts, out, store, now, clock, progress); }
  catch (error) {
    if (!(error instanceof ModelCooldown)) throw error;
    out.stopped = error.kind;
  }
  return out;
}

async function distillRoundInner(deps: Deps, opts: RoundOptions, out: Record<string, unknown>, store: DistillStore, now: number, clock: () => number, progress: RoundProgress) {
  const d: Deps = { ...deps, llm: withModelCooldown(deps.llm, store, clock) };
  progress.step = "slice";
  out.slice = sliceStep(d.db, opts.backfill ?? false, now, opts.enabledDefault ?? now);
  progress.step = "config";
  const configError = d.checkModelConfig?.() ?? null;
  if (configError) {
    store.setState("llm_config_error", { code: "config_error", reason: configError, at: toLocalIso(now) });
    out.stopped = "config_error";
    out.reason = configError;
  } else {
    if (store.getState("llm_config_error") !== null) store.setState("llm_config_error", null);
    const active = activeCooldown(store, now);
    if (active) out.stopped = active.kind;
    else {
      try {
        // 先写对话总结，归线程时给模型看总结而不是转写开头。
        progress.step = "conversations";
        out.conversations = await conversationStep({ ...deps, now: clock }, now);
        progress.step = "assign";
        out.assign = await assignStep(d, store, now);
        progress.step = "classify";
        out.classify = await classifyStep(d, store);
        if (opts.slow) {
          progress.step = "dedup";
          if (now - (store.getState<number>("dedup_ms") ?? 0) >= LIMITS.dedupEvery) {
            out.dedup = await dedupStep(d, store, now);
            if (!(out.dedup as { failed: number }).failed) store.setState("dedup_ms", now);
          }
          progress.step = "digest";
          out.digest = await digestStep(d, store, now, "all");
          progress.step = "projects";
          out.projects = await projectStep(d, store, now);
        } else if (opts.wantedDigestsOnFast) {
          progress.step = "digest";
          if (store.wantedDigests().size) out.digest = await digestStep(d, store, now, "wanted");
        }
      } catch (error) {
        if (!(error instanceof ModelCooldown)) throw error;
        out.stopped = error.kind;
      }
    }
  }
  progress.step = "lifecycle";
  out.lifecycle = lifecycleStep(store, now);
  progress.step = "now";
  out.now = nowStep(store, now);
  store.setState("last_round_at", toLocalIso(now));
  const reviewPast = opts.slow && opts.days !== "none";
  const reviewToday = opts.days === "all";
  const allowModel = !out.stopped;
  // 有每日上限时，把剩余额度先留给今天到期的时间线整理。
  const todayFirst = reviewPast && reviewToday && readGeneral(d.db).daily_token_limit !== null;
  if (reviewPast && !todayFirst) out.days = await pastDaysStep(d, store, now, progress, allowModel);
  if (reviewToday) {
    const result = await todayStep(d, store, now, opts.slow ? "hourly" : "fast", progress, undefined, allowModel);
    out.today = { ...result, failed: Number(!result.ok && !isContentRefusal(result.error)) };
  }
  if (todayFirst) out.days = await pastDaysStep(d, store, now, progress, allowModel);
}

async function pastDaysStep(d: Deps, store: DistillStore, now: number, progress: RoundProgress, allowModel: boolean) {
  progress.step = "day";
  const today = localDateString(now);
  const days = (d.db.db.prepare("SELECT date FROM days WHERE needs_regen=1 ORDER BY date").all() as { date: string }[])
    .map(r => r.date).filter(date => date < today);
  let calls = 0, done = 0, refused = 0;
  for (const date of days) {
    // 该日仍计入 pending，交给常规慢轮的有限重试，不阻断后续日期和今天。
    try {
      const result = await dayStep(d, store, date, now, { allowModel });
      calls += result.calls;
      if (result.ok && !store.day(date)?.needs_regen) done++;
      else if (!result.ok && isContentRefusal(result.error)) refused++;
    } catch (error) {
      if (!isDatabaseBusy(error)) throw error;
      (d.log ?? console.log)(JSON.stringify(roundFailure(error, "day")));
    }
  }
  // 被内容审核拦下的那天留着待整理，但不算这一轮没做完。
  return { calls, done, pending: days.length - done - refused, ...(refused ? { refused } : {}) };
}

/** 按日期范围整理启用前的历史：[from 当天 0 点, to 次日 0 点) 与启用时刻取交集，按天切片。
 * 不看 backfill_done，可以对同一范围重复执行；已进片段的记录由 frame_records 自动排除。范围外不处理。 */
export function backfillRange(db: HubDB, from: string, to: string, opts: { enabledDefault?: number; onProgress?: (done: number, total: number) => void } = {}) {
  const start = localDayStart(from), last = localDayStart(to);
  if (start === null || last === null || start > last) throw new Error("日期范围无效");
  const store = new DistillStore(db);
  const enabled = store.getState<number>("enabled_ms") ?? opts.enabledDefault ?? localDayStartAt(Date.now());
  store.setState("enabled_ms", enabled);
  const end = localDayStartAt(last, 1);
  const stop = Math.min(end, enabled);
  const rows = db.db.prepare("SELECT t_start_ms FROM records WHERE t_start_ms>=? AND t_start_ms<? ORDER BY t_start_ms").all(start, stop) as { t_start_ms: number }[];
  const days = [...new Set(rows.map(r => localDayStartAt(r.t_start_ms)))];
  let frames = 0;
  opts.onProgress?.(0, days.length);
  days.forEach((day, i) => {
    const next = localDayStartAt(day, 1);
    const r = store.persistFrames(Math.max(day, start) - 1, Number.MAX_SAFE_INTEGER, Math.min(next, stop));
    markFrameReviewDays(store, r.frames, stop);
    frames += r.frames.length;
    opts.onProgress?.(i + 1, days.length);
  });
  return { days: days.length, frames };
}

/** 状态写入遇到库忙时，下一次先补写完成或重新排队。 */
export interface LoopState {
  lastRound: number; enabledDefault: number; unfinished?: { id: string; error?: string; at: number; requeue?: boolean };
  /** 每台设备已经触发过总结的最后一段录音结束时刻，以及上次检查时刻（见 conversationsDue）。 */
  conversationEnds?: Record<string, number>; conversationCheckAt?: number;
  sessionCheckAt?: number; sessionBatchAt?: number;
  /** 冷却中仍按时切段和更新本地回顾。模型任务在冷却结束后补跑一次。 */
  waitingForCooldown?: boolean;
}

/** Move one batch of fresh sessions forward. Never move the regular ingest cursor,
 * consume other pending work, or retry failed calls between regular rounds. */
function freshSessionFrames(store: DistillStore, state: LoopState, now: number): string[] {
  if (now - (state.sessionCheckAt ?? 0) < MIN || now - (state.sessionBatchAt ?? 0) < 5 * MIN) return [];
  state.sessionCheckAt = now;
  const sql = store.hub.db;
  // The regular pass may already have advanced past an open session. Always
  // consider its pending parts together with new arrivals, including after sleep.
  const cursor = store.getState<number>("last_ingest_seq") ?? 0;
  const latest = sql.prepare<[], { n: number }>("SELECT coalesce(max(seq),0) AS n FROM record_ingest_seq");
  const high = latest.get()!.n;
  const outstanding = Math.max(0, high - cursor);
  if (outstanding > 512 || sql.prepare("SELECT 1 FROM pending_frame_records LIMIT 1 OFFSET ?").get(512 - outstanding)) return [];
  if (!outstanding && !sql.prepare("SELECT 1 FROM pending_frame_records LIMIT 1").get()) return [];
  const enabled = store.getState<number>("enabled_ms") ?? state.enabledDefault;
  const since = Math.max(enabled, now - 2 * HOUR);
  const pending = sql.prepare<[number, number, number, number], { id: string; t_end: string; source: string; session: string }>(`
    WITH inputs AS (SELECT record_id FROM record_ingest_seq WHERE seq>?
      UNION SELECT record_id FROM pending_frame_records)
    SELECT r.id,r.t_end,r.source,substr(r.source_ref,1,instr(r.source_ref||'#','#')-1) AS session
    FROM inputs s CROSS JOIN records r ON r.id=s.record_id
    WHERE r.t_start_ms BETWEEN ? AND ?
      AND r.kind='span' AND r.t_end IS NOT NULL AND r.source_ref IS NOT NULL AND ${agentSessionSql("r")}
      AND NOT EXISTS(SELECT 1 FROM frame_records f WHERE f.record_id=r.id)
      AND ${eligibleDistillRoot} AND ${publicRecord} AND ${notApprovalReviewSql}
    LIMIT ?`);
  const args = [cursor, since, now, LIMITS.assignBatch + 1] as const;
  const preview = pending.all(...args);
  if (preview.length > LIMITS.assignBatch || !preview.some(r => Date.parse(r.t_end) <= now - FRAME_GAP_MS)) return [];
  return sql.transaction(() => {
    // Skip a concurrent import. Recheck visibility and use sliceFrames for the
    // normal inactivity and duration rules. No model call holds the lock.
    if (high !== latest.get()!.n) return [];
    const rows = pending.all(...args);
    if (!rows.length || rows.length > LIMITS.assignBatch) return [];
    // A private, older or unfinished part can bridge two public turns. Let
    // the regular pass group the entire session rather than cutting around it.
    const missing = sql.prepare(`SELECT 1 FROM records r WHERE r.source=@source AND ${sessionPartsSql("r", "@session")}
      AND r.t_start_ms>=@enabled AND ${agentSessionSql("r")}
      AND NOT EXISTS(SELECT 1 FROM frame_records f WHERE f.record_id=r.id)
      AND ${eligibleDistillRoot} AND r.id NOT IN (SELECT value FROM json_each(@picked)) LIMIT 1`);
    const picked = JSON.stringify(rows.map(row => row.id)), complete = new Map<string, boolean>();
    const ready = rows.filter(({ source, session }) => {
      if (!session) return false;
      const key = source + ":" + session;
      if (!complete.has(key)) complete.set(key, !missing.get({ source, session, enabled, picked }));
      return complete.get(key);
    });
    if (!ready.length) return [];
    const { frames } = store.frameRecords(ready, 0, now);
    if (!frames.length) return [];
    sql.prepare("DELETE FROM pending_frame_records WHERE record_id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(frames.flatMap(f => f.record_ids)));
    markFrameReviewDays(store, frames, now + 1);
    const rules = new DistillRules(store);
    for (const frame of frames) rules.projectForFrame(frame);
    return frames.map(f => f.id);
  }).immediate();
}

/**
 * 本机最后一段录音刚满 10 分钟就为真，不必等下一个 15 分钟的常规轮次。
 * 每个结束点只触发一次，每分钟最多查一次。
 */
function conversationsDue(db: HubDB, state: LoopState, now: number) {
  if (now - (state.conversationCheckAt ?? 0) < MIN) return false;
  state.conversationCheckAt = now;
  const installation = localAudioInstallation(db);
  if (!installation) return false;
  const rows = db.db.prepare<[Buffer, number], { device: string; start: number; t_end: string | null }>(`SELECT device, MAX(t_start_ms) AS start, t_end
    FROM records JOIN local_audio_capture ON record_id=records.id
    WHERE installation=? AND source IN (${sourceList(DESKTOP_AUDIO_SOURCES)}) AND t_start_ms>? GROUP BY device`).all(installation, now - DAY);
  const ends = state.conversationEnds ??= {};
  let due = false;
  for (const row of rows) {
    const end = Math.max(row.start, Date.parse(row.t_end ?? "") || 0);
    if (now - end >= CONVERSATION_GAP_MS && end > (ends[row.device] ?? 0)) { ends[row.device] = end; due = true; }
  }
  return due;
}
/** 常驻循环的一步：有排队请求就领取执行；否则到时间了跑常规一轮。返回这一步做了什么。 */
export async function distillTick(deps: Deps, state: LoopState, at?: number): Promise<"request" | "round" | "idle"> {
  const clock = deps.now ?? (at === undefined ? Date.now : () => at);
  const now = at ?? clock();
  const llm = watchFirstModelSuccess(deps.db, deps.llm, clock);
  const d = { ...deps, llm, now: clock };
  const store = new DistillStore(d.db), requests = new DistillRequests(d.db);
  const log = d.log ?? console.log;
  const settleRequest = () => {
    const pending = state.unfinished;
    if (!pending) return;
    if (pending.requeue) requests.requeue(pending.id);
    else requests.finish(pending.id, pending.error, pending.at);
    state.unfinished = undefined;
  };
  store.setState("heartbeat_at", toLocalIso(now));
  settleRequest();
  const configError = d.checkModelConfig?.() ?? null;
  if (configError) store.setState("llm_config_error", { code: "config_error", reason: configError, at: toLocalIso(now) });
  else if (store.getState("llm_config_error") !== null) store.setState("llm_config_error", null);
  const blocked = configError || activeCooldown(store, now);
  const req = blocked ? null : requests.claim(now);
  const progress: RoundProgress = { step: req?.kind === "regen_days" ? "day" : req?.kind === "organize_now" ? "today" : "round" };
  if (req) {
    const parent = requests.operation(req.id);
    if (parent) d.llm = {
      conversationModelKey: llm.conversationModelKey?.bind(llm),
      summaryModelKey: llm.summaryModelKey?.bind(llm),
      complete: <T>(input: LLMRequest) => llm.complete<T>({...input, operation:parent}),
    };
    let error: ModelErrorCode | undefined, requeue = false;
    try {
      const today = localDateString(now);
      if (req.kind === "organize_now") {
        const result: DayStepResult = req.from === today
          ? await todayStep({ ...d, llm: withModelCooldown(d.llm, store, clock) }, store, now, "manual", progress,
            Date.parse(req.created_at) + 1)
          : { calls: 0, ok: true }; // Today's drafts now belong to the normal day-closing path.
        if (!result.ok) error = result.error ?? "unknown";
        requeue = result.more === true;
        // 做完时还能重试的草稿（模型漏写、引用不对等）告诉点按钮的人，免得提示一消失就以为都整理好了。
        if (result.ok && !requeue && req.from === today) {
          const at = clock();
          const left = incrementalReview(d.db, localDayStartAt(at), at, (store.day(today)?.detail ?? null) as ReviewDetail | null,
            undefined, false, Date.parse(req.created_at) + 1).eligibleCount;
          // 被内容审核拦下的段下一轮不会再试，不能说成“下一轮自动再试”。
          requests.noteUnfinishedDrafts(req.id, Math.max(0, left - (result.refused ?? 0)));
        }
        log(JSON.stringify({ request: req.id, organize_now: result }));
      // 打开时间线排的补整理，若排队后常规轮次已写过今天就跳过。
      } else if (req.kind === "regen_days" && req.from === today && req.to === today && !requests.regenProgress(req.id)
          && (Date.parse(store.day(today)?.updated_at ?? "") || 0) >= Date.parse(req.created_at)) {
        log(JSON.stringify({ request: req.id, regen_days: { days: 0, calls: 0, skipped: "fresh" } }));
      } else if (req.kind === "regen_days") {
        let checkpoint = requests.regenProgress(req.id);
        if (!checkpoint) {
          const start = localDayStart(req.from!), last = localDayStart(req.to!);
          if (start === null || last === null || start > last) throw new Error("日期范围无效");
          const end = localDayStartAt(last, 1);
          const rows = d.db.db.prepare("SELECT t_start_ms FROM records WHERE t_start_ms>=? AND t_start_ms<? ORDER BY t_start_ms").all(start, end) as { t_start_ms: number }[];
          const dates = [...new Set(rows.map(r => localDateString(r.t_start_ms)))];
          checkpoint = { dates };
          d.db.db.transaction(() => {
            for (const date of dates) store.upsertDay({ date, needs_regen: 1 });
            requests.saveRegenProgress(req.id, 0, { dates });
          })();
        }
        const work = { ...d, llm: withModelCooldown(d.llm, store, clock) };
        const { dates } = checkpoint;
        let calls = 0;
        for (let i = req.progress?.done ?? 0; i < dates.length; i++) {
          const date = dates[i]!;
          try {
            const at = clock();
            const result = date === localDateString(at)
              ? await todayStep(work, store, at, "manual", progress)
              // 请求是在那天过完之后才排的，才算用户要求再来一次；当天排的补整理拖到次日领取不算。
              : await dayStep(work, store, date, at, { retryExhausted: localDateString(Date.parse(req.created_at)) > date });
            calls += result.calls;
            if (!result.ok) checkpoint.error ??= result.error ?? "unknown";
          } catch (cause) {
            if (cause instanceof ModelCooldown) throw cause;
            if (!(cause instanceof ModelError)) log(JSON.stringify({ request: req.id, ...roundFailure(cause, progress.step) }));
            store.upsertDay({ date, needs_regen: 1 });
            checkpoint.error ??= classifyModelError(cause);
          }
          progress.step = "day";
          requests.saveRegenProgress(req.id, i + 1, checkpoint);
        }
        error = checkpoint.error;
        log(JSON.stringify({ request: req.id, regen_days: { days: dates.length, calls, ...(error ? { error } : {}) } }));
      } else if (req.kind === "backfill") {
        progress.step = "slice";
        if (!req.progress || req.progress.done < req.progress.total) {
          const r = backfillRange(d.db, req.from!, req.to!, { enabledDefault: state.enabledDefault, onProgress: (done, total) => requests.progress(req.id, done, total) });
          log(JSON.stringify({ request: req.id, backfill: r }));
        }
        // 切好的片段接着归线程、写线程和日记；一轮处理不完的由后续常规轮次继续。
        const result = await runRound(d, { slow: true, days: "all", enabledDefault: state.enabledDefault }, progress);
        log(JSON.stringify(result));
        requeue = Boolean(result.stopped);
      } else requeue = await regularRound(d, state, progress);
    } catch (cause) {
      if (cause instanceof ModelCooldown) {
        requeue = true;
        log(JSON.stringify({ request: req.id, stopped: cause.kind }));
      } else {
        error = classifyModelError(cause);
        log(JSON.stringify({ request: req.id, ...roundFailure(cause, progress.step) }));
      }
    }
    state.unfinished = { id: req.id, error, at: clock(), ...(requeue ? { requeue } : {}) };
    settleRequest();
    return "request";
  }
  const resume = state.waitingForCooldown && !blocked;
  if (!resume && now - state.lastRound < 15 * MIN) {
    if (blocked) return "idle";
    try {
      if (conversationsDue(d.db, state, now)) {
        progress.step = "conversations";
        log(JSON.stringify({ at: toLocalIso(now), conversations: await conversationStep(d, now) }));
      } else {
        progress.step = "slice";
        const frames = freshSessionFrames(store, state, now);
        if (!frames.length) return "idle";
        state.sessionBatchAt = now;
        progress.step = "assign";
        const assign = await assignStep({ ...d, llm: withModelCooldown(d.llm, store, clock) }, store, now, frames);
        log(JSON.stringify({ at: toLocalIso(now), session_frames: frames.length, assign }));
      }
    } catch (error) { if (!(error instanceof ModelCooldown)) log(JSON.stringify(roundFailure(error, progress.step))); }
    return "round";
  }
  try { await regularRound(d, state, progress); }
  catch (error) { log(JSON.stringify(roundFailure(error, progress.step))); }
  return "round";
}

async function regularRound(d: Deps, state: LoopState, progress: RoundProgress) {
  const store = new DistillStore(d.db), log = d.log ?? console.log;
  const now = d.now?.() ?? Date.now();
  // 失败也算跑过一轮，避免出错时每 5 秒重试一次。
  state.lastRound = now;
  state.waitingForCooldown = false;
  // 快步骤每 15 分钟；慢轮写事项、项目，并为已经结束的日期收尾。
  const slowDue = now - (store.getState<number>("slow_ms") ?? 0) >= HOUR;
  const result = await runRound(d, { slow: slowDue, days: "all", enabledDefault: state.enabledDefault, wantedDigestsOnFast: true }, progress);
  progress.step = "round";
  log(JSON.stringify(result));
  if (result.stopped) {
    state.waitingForCooldown = result.stopped !== "config_error";
    return true;
  }
  const failed = Object.values(result).some(v => v && typeof v === "object" && "failed" in v && Number(v.failed) > 0)
    || Number((result.days as { pending?: number } | undefined)?.pending ?? 0) > 0;
  if (!slowDue) return false;
  // 失败的慢速整理在下一轮（15 分钟）重试；不能把失败当完成再等整整一小时。
  // 连着重试 SLOW_RETRIES 次还不行就回到整点：一处一直好不了的失败，不能让事项、项目和各天时间线
  // 每 15 分钟整轮重跑（2026-12-15 至 12-17：一条被内容审核拦下的事项让慢步骤从每天二三十次变成九十多次）。
  const retries = failed ? (store.getState<number>("slow_retries") ?? 0) + 1 : 0;
  if (retries === 0 || retries > SLOW_RETRIES) store.setState("slow_ms", now);
  store.setState("slow_retries", retries || null);
  return false;
}

export async function runDistill({ db, llm, once, backfill, range, log = console.log, pollMs = 5000, dataDir, mode }: { db: HubDB; llm: LLM; once: boolean; backfill: boolean; range?: { from: string; to: string }; log?: (line: string) => void; pollMs?: number; dataDir?: string; mode?: HubMode }) {
  const store = new DistillStore(db);
  refreshDerivedState(store);
  const checkModelConfig = dataDir ? () => {
    const inspected = inspectModelConfig(dataDir, { mode });
    return inspected.ok ? null : inspected.error;
  } : undefined;
  const d: Deps = { db, llm, log, checkModelConfig };
  const enabledDefault = localDayStartAt(Date.now());
  if (range) log(JSON.stringify(backfillRange(db, range.from, range.to, { enabledDefault })));
  if (once || backfill) { log(JSON.stringify(await distillRound({ ...d, llm: watchFirstModelSuccess(db, llm, Date.now) }, { backfill: backfill && !range, slow: true, days: "all", enabledDefault }))); if (once) return; }
  new DistillRequests(db).recoverInterrupted();
  // 长任务（一轮可能几分钟）期间也写心跳，状态页据此判断提炼进程是否还活着。
  const beat = setInterval(() => { try { store.setState("heartbeat_at", toLocalIso(Date.now())); } catch { /* 库忙时下一次再写 */ } }, 30_000);
  const state: LoopState = { lastRound: 0, enabledDefault };
  try {
    for (;;) {
      // 刚执行完请求时立刻再看一次队列；空闲时每 pollMs 看一次，常规轮次仍按 15 分钟。
      if (await tickSafely(d, state) !== "request") await new Promise(r => setTimeout(r, pollMs));
    }
  } finally { clearInterval(beat); }
}

/** 一次性使旧算法的派生结果失效；保留详细版和增量检查点，由现有有界队列重写。 */
export function refreshDerivedState(store: DistillStore, now = Date.now()) {
  const key = "derived_correctness_v1";
  if (store.getState<boolean>(key)) return false;
  return store.hub.db.transaction(() => {
    if (store.getState<boolean>(key)) return false;
    const rows = store.hub.db.prepare("SELECT id FROM threads").all() as { id: string }[];
    const update = store.hub.db.prepare("UPDATE threads SET active_minutes=?,needs_regen=1 WHERE id=?");
    for (const { id } of rows) update.run(store.activeMinutes(id), id);
    store.hub.db.prepare("UPDATE days SET needs_regen=1").run();
    // 项目详细版没有受计时影响，简略版直接从现有详细版重写，不重放历史记录。
    for (const p of store.projects()) if (p.detail != null) store.setState(`project_brief:${p.id}`, true);
    store.setState("slow_ms", null); store.setState("today_ms", null);
    nowStep(store, now);
    store.setState(key, true);
    return true;
  }).immediate();
}

/**
 * 库被 hub 连续写入（例如导入全部历史）时，心跳和领取请求可能等锁超时；
 * 这只是这一次没轮上，下一次再试，不能让常驻进程退出。其他错误照旧抛出。
 */
export async function tickSafely(d: Deps, state: LoopState, now?: number): Promise<"request" | "round" | "idle" | "busy"> {
  try { return await distillTick(d, state, now); }
  catch (e) {
    if ((e as { code?: unknown })?.code !== "SQLITE_BUSY") throw e;
    (d.log ?? console.log)(JSON.stringify({ step: "storage_busy", error: "unknown" }));
    return "busy";
  }
}
