import { createHash } from "node:crypto";
import { ulid } from "../../../packages/record/index.ts";
import { decisionEvidenceReader, isDecision, factEvidence } from "./decision-evidence.ts";
import { excerpt, type FactView, type FrameView, type ThreadOutput } from "./prompts.ts";
import type { DistillStore, Fact } from "./store.ts";

// 事实是投影的输入。只保存当前版本的校验值，原话和已经撤下的内容不另存副本。
export interface FactCheckpoint {
  user_facts?: string[];
  fact_ids?: string[];
  fact_version?: string;
}

const fingerprint = (input: unknown) => createHash("sha256").update(JSON.stringify(input)).digest("hex");

// 项目在一次整理里既写进展，又核对本轮的新证据。核对窗口会向前移动，
// 保留上次真的发给模型的事实编号，按当前版本重算。用户事实的可见范围也可能改变。
export function projectFactVersion(facts: Fact[], visibleUserFacts: Set<string>, used: string[]) {
  const ids = new Set(used);
  return fingerprint([facts.filter(f => ids.has(f.id)), [...visibleUserFacts]]);
}

export function threadFactInput(store: DistillStore, threadId: string) {
  const facts = store.facts("thread_id", threadId, "context");
  const read = decisionEvidenceReader(store);
  const links = store.threadSupersessions(threadId).filter(({ was, current }) =>
    read(was).length && read(current).length);
  const views: FactView[] = facts.map(f => ({
    id: f.id, kind: f.kind, text: f.text, origin: f.origin, at: f.valid_at,
    scope: { thread_id: f.thread_id ?? null, project_id: f.project_id ?? null },
  }));
  const history = links.map(({ was, current }) => ({
    historical: excerpt(was.text, 280), current: excerpt(current.text, 280),
  }));
  // evidence 指向不可变的具体记录版本。保留旧编号列表供已有检查点及旧版后台使用。
  const checkpoint = {
    user_facts: facts.filter(f => f.origin === "user").map(f => f.id).sort(),
    fact_ids: [...facts.map(f => f.id), ...links.map(({ was, current }) => `${was.id}:${current.id}`)].sort(),
    fact_version: fingerprint([facts, links]),
  };
  return {
    views, history, checkpoint,
    changedSince(mark?: FactCheckpoint | null) {
      return (mark?.fact_version !== undefined && mark.fact_version !== checkpoint.fact_version)
        || JSON.stringify(mark?.user_facts ?? []) !== JSON.stringify(checkpoint.user_facts)
        || JSON.stringify(mark?.fact_ids ?? checkpoint.fact_ids) !== JSON.stringify(checkpoint.fact_ids);
    },
  };
}

/** 项目核对出改口或已完成的待办。保留明细作下轮依据，立即撤下旧简略版。
 * 无新片段时也要重新读取事实，包括尚无版本指纹的旧检查点。 */
export function invalidateFactSummary(store: DistillStore, id: string) {
  const thread = store.thread(id)!;
  const mark = store.getState<{ frames: string[]; brief_frames?: string[] }>(`digest:${id}`);
  if (mark) store.setState(`digest:${id}`, {
    ...mark, fact_ids: [], fact_version: "", brief_stamp: undefined,
    brief_frames: mark.brief_frames ?? (thread.brief ? mark.frames : []),
  });
  store.upsertThread({ ...thread, brief: null, needs_regen: 1 });
  store.setState("now", null);
}

// 只合并同一事项中、同一版本原文支持的完全相同的自动事实。不同时间或来源的
// 相同一句话可能代表再次确认，不能按文案合并。用户事实不参与自动合并或作废。
function identity(f: Fact) {
  return JSON.stringify([f.thread_id, f.project_id ?? null, f.kind, f.text, f.reason ?? null,
    f.confidence ?? null, f.valid_at, [...f.evidence].sort()]);
}

/** 在详细版的同一写事务内提交。输出下标始终按模型原顺序解析，被过滤项不能造成替代错位。 */
export function applyFactDelta(store: DistillStore, threadId: string, frames: FrameView[],
  out: Pick<ThreadOutput, "new_facts" | "invalidate">, now: number, read = factEvidence(store)) {
  const projectId = store.thread(threadId)!.project_id ?? null;
  const active = store.facts("thread_id", threadId, "context").filter(f => f.origin === "llm");
  const byId = new Map(active.map(f => [f.id, f]));
  const existing = new Map(active.map(f => [identity(f), f]));
  const records = frames.flatMap(f => f.private ? [] : f.records.filter(r => !!r.id));
  const known = new Set(records.map(r => r.id));
  const latest = Math.max(...records.map(r => Date.parse(r.recorded_until ?? r.recorded_at ?? "")));
  const at = new Date(now).toISOString();
  let inserted = 0, dropped = 0, invalidInference = 0;
  const replacements = out.new_facts.map(f => {
    const sources = f.evidence.map(id => known.has(id) && read(id));
    if (!sources.length || sources.some(r => !r)) { dropped++; return null; }
    if (f.kind === "inference" && f.confidence >= 0.8) { invalidInference++; return null; }
    const when = Math.max(...sources.map(r => r ? Date.parse(r.t_start) : NaN));
    if (!Number.isFinite(when)) { dropped++; return null; }
    const fact: Fact = {
      id: ulid(now), thread_id: threadId, project_id: projectId, kind: f.kind, text: f.text,
      reason: f.reason ?? undefined, evidence: f.evidence, confidence: f.confidence, origin: "llm",
      valid_at: new Date(when).toISOString(), created_at: at,
    };
    const key = identity(fact), previous = existing.get(key);
    if (previous) return previous;
    store.writeFact(fact);
    existing.set(key, fact);
    inserted++;
    return fact;
  });
  const targets = new Set(out.invalidate.map(change => change.fact_id));
  for (const change of out.invalidate) {
    const old = byId.get(change.fact_id);
    if (!old || (old.project_id && isDecision(old))) continue;
    const by = change.replaced_by === null ? null : replacements[change.replaced_by];
    // 过滤掉的事实不得撤销旧事实。已存在的相同事实也不能取代自己或造成循环。
    if (change.replaced_by !== null && (!by || targets.has(by.id))) continue;
    if (projectId && by && isDecision(by)) continue;
    if (!by && !records.length) continue;
    const evidenceAt = by ? Date.parse(by.valid_at) : latest;
    if (!Number.isFinite(evidenceAt) || evidenceAt < Date.parse(old.valid_at)) continue;
    store.hub.db.prepare("UPDATE facts SET invalid_at=?,superseded_by=? WHERE id=? AND invalid_at IS NULL")
      .run(at, by?.id ?? null, old.id);
  }
  return { inserted, dropped, invalidInference };
}
