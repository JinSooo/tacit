import type { Lang } from "../../../packages/i18n/language.ts";
import { ulid } from "../../../packages/record/index.ts";
import { redactString } from "../redact.ts";
import { DistillStore, type Fact, type Thread } from "./store.ts";
import { materialBody } from "./material.ts";
import { projectDecisions, type DecisionReplacement } from "./project-decisions.ts";
import { factEvidence, publicEvidenceRecord } from "./decision-evidence.ts";
import { scopeRefs } from "./scope-refs.ts";
import { invalidateFactSummary, projectFactVersion } from "./fact-delta.ts";
import * as P from "./prompts.ts";

interface Resolution { open_fact_id: string; by_fact_id: string; record_id: string; quote: string; reason: string }
export type ProjectModelOutput = P.ProjectOutput & { resolutions?: Resolution[]; decision_replacements?: DecisionReplacement[] };
export type DecisionReviewOutput = { decision_replacements: DecisionReplacement[]; unresolved: boolean };

/**
 * 复用项目汇总识别同一对象的后续证据。替换自动未决事实或补充旧摘要的依据，不修改用户事实或归属。
 * 只有 since 之后新写入的决定才作为完成依据：更早的依据上一次项目整理已经核对过，
 * 每次都重送最近 30 条原文会让单次输入涨到十万 token 以上（2026-11-18）。
 */
export function projectRequest(store: DistillStore, projectId: string, name: string, threads: P.ThreadView[], since = Number.NEGATIVE_INFINITY, lang: Lang = "zh",
  decisions = projectDecisions(store, projectId)) {
  const facts = store.facts("project_id", projectId, "context");
  const byRef = new Map(facts.map((f, i) => [`f${i + 1}`, f]));
  const factRefs = new Map([...byRef].map(([ref, f]) => [f.id, ref]));
  const read = factEvidence(store);
  const shareable = (fact: Fact) => fact.evidence.length <= 4 && fact.evidence.every(id => !!read(id));
  // 只消解本次送去的近期线程里的未决；归档线程的旧未决不再进带入，没必要每次重送（record-anything 曾有 310 条）。
  const shown = new Set(threads.map(t => t.id));
  const targets = facts.filter(f => f.origin === "llm" && (f.kind === "open" || f.kind === "next") && f.thread_id && shown.has(f.thread_id))
    .sort((a, b) => Date.parse(b.valid_at) - Date.parse(a.valid_at)).slice(0, 60);
  const scopes = scopeRefs();
  const threadViews = threads.map(({ id, title, brief, status, last }) => ({ id: scopes.thread(id), title, brief, status, last }));
  const summaries = new Map<string, Thread>(threads.flatMap(t => {
    const thread = store.thread(t.id);
    return thread?.brief && thread.project_id === projectId ? [[scopes.thread(t.id), thread] as const] : [];
  }));
  const records = new Map<string, { id: string; source: string; excerpt: string; at: string; end: string }>();
  const sources = facts.filter(f => f.kind === "decision" && f.thread_id && Date.parse(f.created_at) > since)
    .sort((a, b) => Date.parse(b.valid_at) - Date.parse(a.valid_at)).slice(0, 30).filter(shareable);
  const evidence = new Map<string, string[]>();
  if (targets.length || summaries.size) for (const f of sources) {
    if (records.size >= 30) break;
    const refs: string[] = [];
    for (const id of f.evidence) {
      const r = read(id);
      if (!r) continue;
      let ref = [...records].find(([, value]) => value.id === r.id)?.[0];
      if (!ref && records.size < 30) {
        ref = `r${records.size + 1}`;
        records.set(ref, { id: r.id, source: r.source, excerpt: P.excerpt(materialBody(r), 1800), at: r.t_start, end: r.t_end ?? r.t_start });
      }
      if (ref) refs.push(ref);
    }
    if (refs.length) evidence.set(f.id, refs);
  }
  // 详细版由线程简略版写成；事实只送待消解的未决、本次的新依据和用户写的事实。
  // 没有新依据时模型不能做消解，未决也不必送。
  if (!evidence.size) summaries.clear();
  const targetIds = new Set(evidence.size ? targets.filter(shareable).map(f => f.id) : []);
  const userFacts = new Set(facts.filter(f => f.origin === "user").slice(-30).filter(shareable).map(f => f.id));
  const visible = facts.filter(f => targetIds.has(f.id) || evidence.has(f.id) || userFacts.has(f.id));
  const views = visible.map(f => ({
    id: factRefs.get(f.id)!, kind: f.kind, text: redactString(f.text).text, origin: f.origin, at: f.valid_at,
    scope: scopes.scope(f), evidence: evidence.get(f.id) ?? [],
  }));
  const decisionInput = decisions.input.decision_facts ? {
    ...decisions.input,
    decision_facts: decisions.input.decision_facts.map(f => ({ ...f, thread_id: f.thread_id && scopes.thread(f.thread_id) })),
  } : {};
  const options = [...targetIds].map(id => factRefs.get(id)!).concat([...summaries.keys()]);
  const sourceOptions = sources.filter(f => evidence.has(f.id)).map(f => factRefs.get(f.id)!);
  const schema = { ...P.PROJECT_SCHEMA, required: [...P.PROJECT_SCHEMA.required, "resolutions", ...(decisions.canCompare ? ["decision_replacements"] : [])], properties: { ...P.PROJECT_SCHEMA.properties,
    ...(decisions.canCompare ? { decision_replacements: decisions.schema } : {}),
    resolutions: { type: "array", maxItems: options.length && sourceOptions.length ? 12 : 0, items: {
      type: "object", additionalProperties: false, required: ["open_fact_id", "by_fact_id", "record_id", "quote", "reason"], properties: {
        open_fact_id: { type: "string", ...(options.length ? { enum: options } : {}) },
        by_fact_id: { type: "string", ...(sourceOptions.length ? { enum: sourceOptions } : {}) },
        record_id: { type: "string", ...(records.size ? { enum: [...records.keys()] } : {}) },
        quote: { type: "string", minLength: 12 }, reason: { type: "string", minLength: 12 },
      },
    } },
  } };
  const factIds = [...new Set([...visible.map(f => f.id),
    ...(decisions.input.decision_facts ?? []).map(f => decisions.refs[f.id]!)])];
  return {
    schema,
    // 进展按其实际依赖核对。新一轮的决定和完成依据另外检查，仍由本轮的窗口选择。
    factIds,
    projection: (used: string[]) => ({ projectId, name, threads, lang, facts: projectFactVersion(facts, userFacts, used),
      system: P.getPrompts(lang).PROJECT_SYSTEM, schema: P.PROJECT_SCHEMA }),
    hasCompletionEvidence: evidence.size > 0,
    refs: {
      ...Object.fromEntries(visible.map(f => [factRefs.get(f.id)!, f.id])),
      ...Object.fromEntries([...records].map(([ref, r]) => [ref, r.id])),
      ...scopes.refs, ...decisions.refs,
    },
    prompt: `${lang === "zh" ? `项目：${name}\n\n` : ""}<data>\n${JSON.stringify({
      ...(lang === "en" ? { project: name } : {}), threads: threadViews, facts: views,
      summary_targets: [...summaries].map(([id, t]) => ({ id, last: t.last_ms })),
      resolution_targets: options, completion_evidence: [...records].map(([ref, { id, ...r }]) => ({ id: ref, ...r })),
      ...decisionInput,
    })}\n</data>`,
    // 只剩补选的历史决定时，保留所有原话、适用范围和用户事实，不重复发送项目下的每条摘要。
    review: decisions.supplementOnly && !evidence.size ? {
      system: P.getPrompts(lang).projectDecisionReview(),
      prompt: `<data>\n${JSON.stringify({ project: name, facts: views, ...decisionInput })}\n</data>`,
      schema: { type: "object", additionalProperties: false, required: ["decision_replacements", "unresolved"],
        properties: { decision_replacements: decisions.schema, unresolved: { type: "boolean" } } },
    } : null,
    apply(out: ProjectModelOutput, now: number): number {
      let resolved = 0;
      const updated = new Set<string>();
      for (const resolution of out.resolutions ?? []) {
        const old = byRef.get(resolution.open_fact_id), by = byRef.get(resolution.by_fact_id), record = records.get(resolution.record_id);
        const oldSummary = summaries.get(resolution.open_fact_id);
        if ((!old && !oldSummary) || !by || !record || !options.includes(resolution.open_fact_id) || !sourceOptions.includes(resolution.by_fact_id)) continue;
        const live = store.facts("project_id", projectId, "context"), target = old && live.find(f => f.id === old.id), source = live.find(f => f.id === by.id);
        const threadId = oldSummary?.id ?? target?.thread_id;
        const thread = threadId && store.thread(threadId);
        if (!thread || !source?.thread_id || thread.id === source.thread_id || source.project_id !== projectId
          || thread.project_id !== projectId || store.thread(source.thread_id)?.project_id !== projectId || source.text !== by.text) continue;
        if (oldSummary) {
          // 长会话的开始时间不是完成时间；后半段的运行结果可能晚于旧事项结束。
          if ((!updated.has(thread.id) && thread.brief !== oldSummary.brief) || Date.parse(record.end) <= (thread.last_ms ?? 0)) continue;
          // 同一依据已经带入过，不因措辞不同重复补事实。
          if (store.facts("thread_id", thread.id).some(f => f.evidence.includes(record.id) && f.text.includes(resolution.quote))) continue;
        } else if (!target || target.origin !== "llm" || !["open", "next"].includes(target.kind)
          || target.project_id !== projectId || target.text !== old!.text || Date.parse(source.valid_at) <= Date.parse(target.valid_at)) continue;
        const raw = publicEvidenceRecord(store.hub, record.id);
        if (!raw || !source.evidence.includes(record.id)
          || resolution.quote.trim().length < 12 || resolution.reason.trim().length < 12
          || !record.excerpt.includes(resolution.quote) || !raw.body.includes(resolution.quote)) continue;
        const sourceTitle = store.thread(source.thread_id)!.title;
        const replacement: Fact = { ...source, id: ulid(), thread_id: thread.id, project_id: projectId, origin: "llm",
          text: lang === "en" ? `Follow-up (${sourceTitle}): ${resolution.quote}` : `后续进展（${sourceTitle}）：${resolution.quote}`, evidence: [...new Set([...(target?.evidence ?? []), record.id])],
          reason: resolution.reason, valid_at: record.end, created_at: new Date(now).toISOString() };
        store.writeFact(replacement, target?.id);
        invalidateFactSummary(store, thread.id);
        updated.add(thread.id);
        resolved++;
      }
      return resolved;
    },
  };
}
