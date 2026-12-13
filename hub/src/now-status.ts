import { toLocalIso } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { DistillStore, type Thread } from "./distill/store.ts";
import type { Lang } from "../../packages/i18n/language.ts";
import { eligibleDistillRoot, eligibleDistillVersion } from "./distill/segment-exclusion.ts";
import { localDayStartAt } from "./local-date.ts";
import { notApprovalReviewSql } from "./distill/session-purpose.ts";
import { publicRecord } from "./record-catalog.ts";

const day = 24 * 3600_000;
const hour = 3600_000;
export const emptyNowBrief = "最近 24 小时还没有整理出的活动。";
export const englishEmptyNowBrief = "No activity summaries in the last 24 hours.";
export const pendingBrief = "有新活动待整理。";
// 升级前写下的空摘要仍可能留在缓存里。
const emptyBriefs = new Set([emptyNowBrief, englishEmptyNowBrief,
  "最近 24 小时没有活跃的线程。", "No active tasks in the last 24 hours."]);

function emptyBrief(lang: Lang) { return lang === "zh" ? emptyNowBrief : englishEmptyNowBrief; }

export function nowSummary(store: DistillStore, clock: number, include?: (id: string) => boolean, lang: Lang = "zh") {
  // 暂停的事项只要近 24 小时有活动，也仍属于此刻。
  type Recent = Pick<Thread, "id" | "title" | "updated_at"> & { brief: string; last_ms: number; project: string | null };
  const candidates = store.hub.db.prepare<[number, number], Recent>(`SELECT t.id,t.title,t.brief,t.last_ms,t.updated_at,p.name project
    FROM threads t LEFT JOIN projects p ON p.id=t.project_id
    WHERE t.status IN ('active','paused') AND t.last_ms>? AND t.last_ms<=? AND trim(t.brief)!=''
    ORDER BY t.last_ms DESC`).iterate(clock - day, clock);
  const rows: Recent[] = [];
  for (const row of candidates) {
    if (!include || include(row.id)) rows.push(row);
    if (rows.length === 5) break;
  }
  const threads = rows.map(t => ({ thread_id: t.id, title: t.title, brief: t.brief, project: t.project, last: toLocalIso(t.last_ms) }));
  const top = threads[0];
  const brief = top ? (top.project && !top.brief.includes(top.project) ? `${top.project}${lang === "zh" ? "：" : ": "}${top.brief}` : top.brief)
    : emptyBrief(lang);
  const updated = rows[0]?.updated_at;
  return { brief, detail: { threads }, updated_at: top ? (updated && Number.isFinite(Date.parse(updated)) ? updated : null) : toLocalIso(clock) };
}

function pendingActivity(store: DistillStore, clock: number) {
  const enabled = store.getState<number>("enabled_ms") ?? 0;
  const pending = store.hub.db.prepare<[number, number, number, number], { id: string }>(`SELECT r.id FROM records r
    LEFT JOIN frame_records fr ON fr.record_id=r.id
    LEFT JOIN frames f ON f.id=fr.frame_id
    LEFT JOIN assignments a ON a.frame_id=f.id
    LEFT JOIN threads t ON t.id=a.thread_id
    WHERE r.t_start_ms>? AND r.t_start_ms<=? AND ${publicRecord} AND r.source!='manual.correction' AND ${eligibleDistillRoot} AND ${notApprovalReviewSql}
    AND ((fr.frame_id IS NULL AND (r.t_start_ms>=? OR r.source GLOB 'manual.*')) OR f.status='new'
      OR (t.status IN ('active','paused') AND t.last_ms>? AND t.needs_regen=1 AND COALESCE(trim(t.brief),'')='')) LIMIT 1`)
    .get(clock - day, clock, enabled, clock - day);
  return !!pending;
}

function latestAgentActivity(hub: HubDB, after: number, clock: number) {
  return hub.db.prepare<[number, number], { t_start_ms: number }>(`SELECT r.t_start_ms FROM records r
    LEFT JOIN frame_records fr ON fr.record_id=r.id LEFT JOIN frames f ON f.id=fr.frame_id
    WHERE r.t_start_ms>? AND r.t_start_ms<=? AND r.source<>'manual.correction' AND ${publicRecord}
      AND COALESCE(f.status,'')<>'ignored' AND ${eligibleDistillRoot} AND ${notApprovalReviewSql}
    ORDER BY r.t_start_ms DESC LIMIT 1`).get(after, clock)?.t_start_ms;
}

function recentDrafts(store: DistillStore, after: number, clock: number, lang: Lang) {
  const since = Math.max(after, clock - day), firstDay = localDayStartAt(since);
  const drafts: ReturnType<DistillStore["nowDrafts"]> = [];
  for (let start = localDayStartAt(clock); start >= firstDay; start = localDayStartAt(start, -1)) {
    drafts.push(...store.nowDrafts(start, Math.min(clock, localDayStartAt(start, 1) - 1)));
  }
  return drafts.filter(draft => Date.parse(draft.t_end) > since)
    .sort((a, b) => Date.parse(b.t_end) - Date.parse(a.t_end) || a.id.localeCompare(b.id))
    .slice(0, 3).map(({ id, t_start, t_end, title, title_kind, excerpt, record_ids }) => {
      const anchor = id.split(":", 1)[0]!;
      return { t_start, t_end, title: lang === "en" && title_kind === "conversation" ? "A conversation" : title, excerpt,
        record_ids: record_ids.includes(anchor) ? [anchor, ...record_ids.filter(recordId => recordId !== anchor)] : record_ids };
    });
}

/** 在读取时计算，模型离线时也能看见状态；不把错误正文带到摘要中。 */
export function currentNow(hub: HubDB, clock = Date.now(), lang: Lang = "zh", { agent = false } = {}) {
  const store = new DistillStore(hub);
  const saved = store.getState<{ brief?: string; detail?: unknown; updated_at?: string | null }>("now");
  const hasCachedSummary = !!saved?.brief?.trim() && !emptyBriefs.has(saved.brief);
  const live = hasCachedSummary ? null : nowSummary(store, clock, undefined, lang);
  let summary = live?.detail.threads.length ? live : saved;
  const hasSummary = hasCachedSummary || !!live?.detail.threads.length;
  let updated = Date.parse(summary?.updated_at ?? "") || 0;
  const latest = agent && hasSummary && clock - updated > hour
    ? latestAgentActivity(hub, updated || clock - day, clock) : undefined;
  if (hasCachedSummary && latest !== undefined) {
    const current = nowSummary(store, clock, undefined, lang);
    const at = Date.parse(current.updated_at ?? "");
    if (current.detail.threads.length && at > updated && at <= clock) {
      summary = current;
      updated = at;
    }
  }
  const call = hub.db.prepare("SELECT at,ok FROM llm_usage WHERE task IN ('assign','thread_digest','thread_brief') ORDER BY julianday(at) DESC,id DESC LIMIT 1").get() as { at: string; ok: number } | undefined;
  const failed = call && !call.ok && Date.parse(call.at) >= updated;
  if (!hasSummary && pendingActivity(store, clock)) {
    return { brief: lang === "zh" ? pendingBrief : "New activity is waiting to be summarized.", detail: { threads: [] }, updated_at: null,
      feedback: failed ? (lang === "zh" ? "最近一次整理失败。请到设置检查 AI 模型连接。" : "The last summary failed. Check the AI model connection in Settings.") : null };
  }
  let feedback: string | null = null;
  if (failed) feedback = lang === "zh" ? "最近一次整理失败，显示的摘要可能不是最新内容。请到设置检查 AI 模型连接。"
    : "The last summary failed and the recap may be out of date. Check the AI model connection in Settings.";
  if (latest !== undefined && latest > updated && clock - updated > hour && summary) {
    const drafts = recentDrafts(store, updated, clock, lang);
    const brief = lang === "zh" ? (drafts.length ? "最近活动（草稿）" : pendingBrief)
      : drafts.length ? "Recent activity (drafts)" : "New activity is waiting to be summarized.";
    return { brief, detail: { threads: [] }, updated_at: null, feedback, last_activity_at: toLocalIso(latest),
      drafts, history: { ...summary, updated_at: updated ? summary.updated_at : null } };
  }
  if (!failed && (!agent || !hasSummary) && (hasSummary || !summary) && clock - updated > hour) {
    const latest = hub.db.prepare(`SELECT MAX(t_start_ms) ms FROM records r WHERE ${publicRecord}
      AND ${eligibleDistillVersion}`).get() as { ms: number | null };
    if ((latest.ms ?? 0) > updated) feedback = lang === "zh"
      ? (hasSummary ? "有新活动尚未整理，下面是此前的摘要。" : "已有活动记录，等待整理出摘要。")
      : (hasSummary ? "New activity is waiting to be summarized. Showing the previous recap." : "Activity has been recorded and is waiting for a summary.");
  }
  if (!summary && !feedback) return null;
  if (summary?.brief && emptyBriefs.has(summary.brief)) return { ...summary, brief: emptyBrief(lang), feedback };
  if (lang === "en" && summary?.detail && typeof summary.detail === "object" && "threads" in summary.detail && Array.isArray(summary.detail.threads)) {
    const top = summary.detail.threads[0];
    if (top?.project && typeof top.brief === "string" && summary.brief === `${top.project}：${top.brief}`) {
      return { ...summary, brief: `${top.project}: ${top.brief}`, feedback };
    }
  }
  return { ...summary, feedback };
}
