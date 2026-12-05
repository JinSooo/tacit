import type { Lang } from "../../../packages/i18n/language.ts";
import { ulid } from "../../../packages/record/index.ts";
import { redactString } from "../redact.ts";
import { DistillStore, type Fact } from "./store.ts";
import { materialBody } from "./material.ts";
import { projectDecisions, type DecisionReplacement } from "./project-decisions.ts";
import { addressesStage, containsReportedResult, decisionCitation, factEvidenceEnd, isReportedResult, publicEvidenceRecord, resultQuoteBounds, sameResolutionScope } from "./decision-evidence.ts";
import * as P from "./prompts.ts";

interface PairRef { open_fact_id: string; by_fact_id: string }
interface Resolution extends PairRef { record_id: string; quote: string; reason: string }
export type ProjectModelOutput = P.ProjectOutput & {
  resolutions?: Resolution[];
  unrelated_pairs?: PairRef[];
  decision_replacements?: DecisionReplacement[];
};

const maxPairs = 12;
const maxAttempts = 3;
type Verdict = "resolved" | "unrelated" | "omitted" | "invalid_citation" | "model_response" | "interrupted";
type Attempt = { count: number; verdict: Verdict };
const conclusive = (attempt?: Attempt) => attempt?.verdict === "resolved" || attempt?.verdict === "unrelated";
const pairKey = (a: string, b: string) => JSON.stringify([a, b]);

function clues(text: string) {
  const words = new Set(text.toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) ?? []);
  for (const word of words) {
    if (/^(?:the|and|for|with|was|has|have|from|this|that|after|before|waiting)$/.test(word)) words.delete(word);
    else words.add(word.replace(/(?:ed|ing|s)$/, ""));
  }
  for (const part of text.match(/\p{Script=Han}+/gu) ?? []) {
    for (let i = 0; i < part.length - 1; i++) words.add(part.slice(i, i + 2));
  }
  return words;
}

export function projectRequest(store: DistillStore, projectId: string, name: string, threads: P.ThreadView[], lang: Lang = "zh",
  decisions: ReturnType<typeof projectDecisions> | null = projectDecisions(store, projectId)) {
  const key = `project_resolution_pairs:${projectId}`;
  const checkpoint = store.getState<Record<string, Attempt>>(key);
  let expected = JSON.stringify(checkpoint);
  const stillCurrent = () => JSON.stringify(store.getState(key)) === expected;
  const attempts = { ...checkpoint };
  const clockKey = `project_evidence_at:${projectId}`;
  const facts = store.facts("project_id", projectId);
  const factsById = new Map(facts.map(f => [f.id, f]));
  const owners = new Map<string, ReturnType<DistillStore["thread"]>>();
  const owner = (id: string) => {
    if (!owners.has(id)) owners.set(id, store.thread(id));
    const thread = owners.get(id);
    return thread?.project_id === projectId && thread.status !== "abandoned" ? thread : null;
  };
  const publicRecords = new Map<string, ReturnType<typeof publicEvidenceRecord>>();
  function read(id: string) {
    if (!publicRecords.has(id)) publicRecords.set(id, publicEvidenceRecord(store.hub, id));
    return publicRecords.get(id);
  }
  const assigned = (threadId: string, id: string) => store.evidenceStillAssigned(threadId, store.hub.rootId(id) ?? id);
  const publiclySupported = (fact: Fact) => fact.evidence.length > 0 && fact.evidence.length <= 4 && fact.evidence.every(id => !!read(id));
  const shareable = (fact: Fact) => !!fact.thread_id && !!owner(fact.thread_id) && publiclySupported(fact)
    && fact.evidence.every(id => assigned(fact.thread_id!, id));
  const open = facts.filter(f => f.kind === "open" || f.kind === "next");
  const targets = open.filter(f => f.origin === "llm" && shareable(f)).map(f => ({
    id: f.id, threadId: f.thread_id!, text: f.text, at: factEvidenceEnd(f, read), summary: false,
  }));
  // Keep the existing summary-only route for older threads without a structured open issue.
  const withOpen = new Set(open.map(f => f.thread_id));
  for (const t of threads) {
    const live = owner(t.id);
    if (live?.brief && /待|尚未|等待|下一步|\b(?:await\w*|waiting|pending|not yet)\b/iu.test(live.brief)
      && !withOpen.has(t.id) && !store.facts("thread_id", t.id).some(f => f.origin === "user")) {
      targets.push({ id: `summary:${t.id}`, threadId: t.id, text: live.brief, at: live.last_ms ?? 0, summary: true });
    }
  }
  const byRef = new Map<string, Fact>();
  const factRefs = new Map<string, string>();
  function factRef(f: Fact) {
    if (!factRefs.has(f.id)) {
      const ref = `f${factRefs.size + 1}`;
      factRefs.set(f.id, ref);
      byRef.set(ref, f);
    }
    return factRefs.get(f.id)!;
  }
  const records = new Map<string, { id: string; source: string; excerpt: string; at: string; end: string }>();
  const recordsById = new Map<string, string>();
  const sourceRefs = new Map<string, Set<string>>();
  const summaries = new Map<string, typeof targets[number]>();
  type Pair = { ref: PairRef; key: string; source: Fact; target: typeof targets[number]; records: Set<string> };
  const selected = new Map<string, Pair>();
  const eligible: { created: number; pairs: string[] }[] = [];
  const resultFacts = facts.filter(f => f.kind !== "open" && f.kind !== "next" && isReportedResult(f.text));
  const indexed = new Map<string, Set<typeof targets[number]>>();
  for (const target of targets) for (const word of clues(target.text)) {
    if (!indexed.has(word)) indexed.set(word, new Set());
    indexed.get(word)!.add(target);
  }
  for (const source of resultFacts) {
    const matches = new Set([...clues(source.text)].flatMap(word => [...indexed.get(word) ?? []]));
    if (!matches.size || !shareable(source)) continue;
    const material = source.evidence.map(id => read(id)!).map(r => ({
      id: r.id, source: r.source, excerpt: P.excerpt(materialBody(r), 1800), at: r.t_start, end: r.t_end ?? r.t_start,
    })).filter(r => containsReportedResult(r.excerpt));
    if (!material.length) continue;
    const sourceProgress = { created: Date.parse(source.created_at), pairs: [] as string[] };
    for (const target of matches) {
      if (source.thread_id === target.threadId || !sameResolutionScope(target.text, source.text)
        || !addressesStage(target.text, source.text)) continue;
      const later = material.filter(r => Date.parse(r.end) > target.at);
      if (!later.length) continue;
      const id = pairKey(target.id, source.id);
      sourceProgress.pairs.push(id);
      if (selected.size >= maxPairs || conclusive(attempts[id]) || (attempts[id]?.count ?? 0) >= maxAttempts) continue;
      if (records.size + later.filter(r => !recordsById.has(r.id)).length > 30) continue;
      let targetRef: string;
      if (target.summary) {
        targetRef = [...summaries].find(([, value]) => value.id === target.id)?.[0] ?? `t${summaries.size + 1}`;
        summaries.set(targetRef, target);
      } else targetRef = factRef(factsById.get(target.id)!);
      const ref = { open_fact_id: targetRef, by_fact_id: factRef(source) };
      const evidence = new Set(later.map(r => {
        if (!recordsById.has(r.id)) {
          const code = `r${records.size + 1}`;
          recordsById.set(r.id, code);
          records.set(code, r);
        }
        return recordsById.get(r.id)!;
      }));
      const forSource = sourceRefs.get(ref.by_fact_id) ?? new Set<string>();
      for (const record of evidence) forSource.add(record);
      sourceRefs.set(ref.by_fact_id, forSource);
      selected.set(pairKey(ref.open_fact_id, ref.by_fact_id), { ref, key: id, source, target, records: evidence });
    }
    if (sourceProgress.pairs.length) eligible.push(sourceProgress);
  }

  const options = [...new Set([...selected.values()].map(p => p.ref.open_fact_id))];
  const sourceOptions = [...sourceRefs.keys()];
  for (const f of facts.filter(f => f.origin === "user").slice(-30)) if (publiclySupported(f)) factRef(f);
  const views = [...byRef].map(([id, f]) => ({ id, kind: f.kind, text: redactString(f.text).text, origin: f.origin, at: f.valid_at,
    scope: { thread_id: f.thread_id ?? null, project_id: f.project_id ?? null }, evidence: [...sourceRefs.get(id) ?? []] }));
  const refSchema = (values: string[]) => ({ type: "string", ...(values.length ? { enum: values } : {}) });
  const pairFields = { open_fact_id: refSchema(options), by_fact_id: refSchema(sourceOptions) };
  const schema = { ...P.PROJECT_SCHEMA,
    required: [...P.PROJECT_SCHEMA.required, "resolutions", ...(selected.size ? ["unrelated_pairs"] : []), ...(decisions?.canCompare ? ["decision_replacements"] : [])],
    properties: { ...P.PROJECT_SCHEMA.properties, ...(decisions?.canCompare ? { decision_replacements: decisions.schema } : {}),
      ...(selected.size ? { unrelated_pairs: { type: "array", maxItems: selected.size, items: {
        type: "object", additionalProperties: false, required: Object.keys(pairFields), properties: pairFields,
      } } } : {}),
      resolutions: { type: "array", maxItems: selected.size ? maxPairs : 0, items: {
        type: "object", additionalProperties: false, required: [...Object.keys(pairFields), "record_id", "quote", "reason"], properties: {
          ...pairFields, record_id: refSchema([...records.keys()]), quote: { type: "string", minLength: 5 },
          reason: { type: "string", minLength: 12 },
        },
      } },
    },
  };
  let reserved = false;
  function reserve() {
    if (!stillCurrent() || reserved) return false;
    reserved = true;
    if (!selected.size) return true;
    // Count each dispatched comparison before awaiting the model. A restart or a
    // concurrent data change can discard its answer without reviving its budget.
    for (const { key } of selected.values()) {
      attempts[key] = { count: (attempts[key]?.count ?? 0) + 1, verdict: "interrupted" };
    }
    store.setState(key, attempts);
    expected = JSON.stringify(attempts);
    if (!checkpoint) store.setState(clockKey, null); // Older Hubs advanced this clock even on empty responses.
    return true;
  }
  function save(verdicts: Map<string, Verdict>, fallback: Verdict) {
    if (!selected.size) return;
    // The evidence clock is a progress marker. Pair state is the resume cursor.
    for (const { key } of selected.values()) attempts[key]!.verdict = verdicts.get(key) ?? fallback;
    store.setState(key, attempts);
    let gap = Infinity, checked = 0;
    for (const entry of eligible) if (entry.pairs.some(id => !conclusive(attempts[id]))) gap = Math.min(gap, entry.created);
    for (const entry of eligible) if (entry.created < gap) checked = Math.max(checked, entry.created);
    if (checked > (store.getState<number>(clockKey) ?? 0)) store.setState(clockKey, checked);
  }
  return {
    canResolve: selected.size > 0, stillCurrent, reserve, schema,
    refs: { ...Object.fromEntries([...byRef].map(([ref, f]) => [ref, f.id]).concat([...records].map(([ref, r]) => [ref, r.id]),
      [...summaries].map(([ref, t]) => [ref, t.threadId]))), ...decisions?.refs },
    prompt: `${lang === "zh" ? `项目：${name}\n\n` : ""}<data>\n${JSON.stringify({ ...(lang === "en" ? { project: name } : {}),
      threads, facts: views, summary_targets: [...summaries].map(([id, t]) => ({ id, brief: t.text, last: t.at })),
      resolution_targets: options, resolution_pairs: [...selected.values()].map(p => p.ref),
      completion_evidence: [...records].map(([ref, { id, ...r }]) => ({ id: ref, ...r })), ...decisions?.input })}\n</data>`,
    failedResponse() { if (reserved && stillCurrent()) save(new Map(), "model_response"); },
    apply(out: ProjectModelOutput, now: number): number {
      if (!stillCurrent() || !reserved && !reserve()) return 0;
      const verdicts = new Map<string, Verdict>();
      const updated = new Set<string>();
      let resolved = 0;
      for (const resolution of (out.resolutions ?? []).slice(0, maxPairs)) {
        const pair = selected.get(pairKey(resolution.open_fact_id, resolution.by_fact_id));
        if (!pair) continue;
        const { source: before, target: old } = pair;
        if (verdicts.get(pair.key) !== "resolved") verdicts.set(pair.key, "invalid_citation");
        const record = records.get(resolution.record_id);
        if (!record || !pair.records.has(resolution.record_id) || resolution.quote.trim().length < 5
          || resolution.reason.trim().length < 12 || !record.excerpt.includes(resolution.quote)) continue;
        const thread = store.thread(old.threadId), source = store.fact(before.id);
        const sourceThread = source?.thread_id ? store.thread(source.thread_id) : null;
        const target = old.summary ? null : store.fact(old.id);
        if (!source || source.invalid_at || source.text !== before.text || source.project_id !== projectId
          || sourceThread?.project_id !== projectId || sourceThread.status === "abandoned" || !thread || thread.project_id !== projectId
          || thread.status === "abandoned" || !source.evidence.includes(record.id) || !assigned(sourceThread.id, record.id)) continue;
        if (old.summary) {
          if ((!updated.has(thread.id) && thread.brief !== old.text)
            || store.facts("thread_id", thread.id).some(f => f.evidence.includes(record.id) && f.text.includes(resolution.quote))) continue;
        } else if (!target || target.invalid_at || target.origin !== "llm" || target.thread_id !== thread.id
          || target.project_id !== projectId || target.text !== old.text || !["open", "next"].includes(target.kind)) continue;
        const raw = publicEvidenceRecord(store.hub, record.id);
        const bounds = raw && resultQuoteBounds(raw, resolution.quote, old.text);
        const citation = bounds && decisionCitation(store, record.id, resolution.quote);
        const targetClues = clues(old.text);
        if (!bounds || !citation || (old.summary ? bounds.end <= old.at : bounds.start <= old.at)
          || target?.evidence.some(id => !publicEvidenceRecord(store.hub, id))
          || !sameResolutionScope(old.text, resolution.quote) || !sameResolutionScope(source.text, resolution.quote)
          || ![...clues(resolution.quote)].some(word => targetClues.has(word))
          || !addressesStage(old.text, resolution.quote)) continue;
        const replacement: Fact = { ...source, id: ulid(), thread_id: thread.id, origin: "llm",
          text: lang === "en" ? `Follow-up (${sourceThread.title}): ${resolution.quote}` : `后续进展（${sourceThread.title}）：${resolution.quote}`,
          evidence: [...new Set([...(target?.evidence ?? []), record.id])], reason: resolution.reason,
          valid_at: new Date(bounds.end).toISOString(), created_at: new Date(now).toISOString() };
        const mark = store.getState<Record<string, unknown>>(`digest:${thread.id}`);
        if (mark) store.setState(`digest:${thread.id}`, { ...mark, fact_ids: store.facts("thread_id", thread.id).map(f => f.id).sort() });
        store.writeFact(replacement, target?.id);
        if (target) store.setDecisionCitations(target.id, replacement.id, { previous: null, current: citation });
        store.upsertThread({ ...thread, brief: null, needs_regen: 1 });
        updated.add(thread.id);
        verdicts.set(pair.key, "resolved");
        resolved++;
      }
      for (const { open_fact_id, by_fact_id } of (out.unrelated_pairs ?? []).slice(0, maxPairs)) {
        const pair = selected.get(pairKey(open_fact_id, by_fact_id));
        if (pair && !verdicts.has(pair.key)) verdicts.set(pair.key, "unrelated");
      }
      save(verdicts, "omitted");
      if (updated.size) store.setState("now", null);
      return resolved;
    },
  };
}
