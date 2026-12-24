import { localDateString } from "../local-date.ts";
import { AUDIO_SOURCES, SKELETON_SOURCES, isWeChatSource } from "../record-sources.ts";
import { FRAME_GAP_MS, type Frame } from "./frames.ts";
import type { AssignOutput, FrameView, ThreadView } from "./prompts.ts";
import type { DistillStore } from "./store.ts";

export type AssignmentFrame = { f: Frame; v: FrameView };
export type AssignmentPage = AssignmentFrame[];
export interface AssignmentWork {
  rejected: string[];
  page: AssignmentPage;
  next?: AssignmentPage;
}

// 只合并相邻两批，保留原分界。写完前一批后还要验证后一批的候选范围。
function canShare(page: AssignmentPage, next: AssignmentPage, budget: number) {
  const end = page.at(-1)!.f;
  if (next[0]!.f.t_start_ms - end.t_end_ms > FRAME_GAP_MS) return false;
  const date = localDateString(page[0]!.f.t_start_ms);
  let audio = false;
  for (const { f, v } of [...page, ...next]) {
    if (f.private || v.private || v.repos?.length || v.not_threads?.length || f.key.startsWith("session:") ||
        !v.records.length || f.record_ids.length !== v.records.length ||
        localDateString(f.t_start_ms) !== date || localDateString(f.t_end_ms) !== date) return false;
    for (const [i, r] of v.records.entries()) {
      if (!r.id || r.id !== f.record_ids[i] || r.context?.extra?.ai_session) return false;
      if (AUDIO_SOURCES.has(r.source)) audio = true;
      else if (!SKELETON_SOURCES.has(r.source) && !isWeChatSource(r.source) && r.source !== "android.notification") return false;
    }
    budget -= JSON.stringify(v).length;
    if (budget < 0) return false;
  }
  return audio;
}

export function assignmentWork(pages: AssignmentPage[], rejected: string[], early: boolean, budget: number): AssignmentWork[] {
  const work: AssignmentWork[] = [];
  for (let i = 0; i < pages.length; i++) {
    const page = pages[i]!, next = pages[i + 1];
    if (next && !early && !rejected.length && canShare(page, next, budget)) {
      work.push({ page, next, rejected });
      i++;
    } else work.push({ page, rejected });
  }
  return work;
}

// 检查解码后的真实编号，不能按模型的返回顺序配对。漏答、重答和矛盾答案都不能当成忽略。
export function completeAssignments(frames: AssignmentPage, output: AssignOutput) {
  const pending = new Set(frames.map(({ f }) => f.id));
  for (const item of output.items) {
    if (!pending.delete(item.frame_id)) return false;
    const actions = Number(item.ignore) + Number(item.thread_id !== null) + Number(!!item.new_thread_title?.trim());
    if (actions !== 1) return false;
  }
  return pending.size === 0;
}

// 只允许第一批自身造成的最近时间和排序变化。新增、转正、移出、改名、归类变化都重算。
export function sameAssignmentChoices(previous: ThreadView[], current: ThreadView[]) {
  if (previous.length !== current.length) return false;
  const byId = new Map(previous.map(t => [t.id, t]));
  return current.every(t => {
    const old = byId.get(t.id);
    return old && t.title === old.title && t.brief === old.brief && t.status === old.status && t.project === old.project;
  });
}

// 等模型时用户可以先分配再移出，片段会重新变成 new，必须同时检查排除记录。
export function stillPending(store: DistillStore, batch: AssignmentPage, rejected: string[]) {
  const current = store.hub.db.prepare<[string, string], { n: number }>(`
    SELECT COUNT(*) AS n FROM frames f WHERE f.status='new'
      AND f.id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM frame_rejections r WHERE r.frame_id=f.id
        AND r.thread_id NOT IN (SELECT value FROM json_each(?)))`)
    .get(JSON.stringify(batch.map(x => x.f.id)), JSON.stringify(rejected));
  return current?.n === batch.length;
}
