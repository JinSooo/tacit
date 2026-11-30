import { decisionEvidenceReader, decisionExcerpts, isDecision, quoteBounds } from "./decision-evidence.ts";
import { redactString } from "../redact.ts";
import { excerpt } from "./prompts.ts";
import type { DistillStore } from "./store.ts";

interface Citation { record_id: string; quote: string }
export interface DecisionReplacement {
  old_fact_id: string;
  new_fact_id: string;
  old: Citation;
  newer: Citation;
  scope: { object: string; version: string | null };
}

function matchesVersion(quote: string, version: string) {
  // v1 与 v10、1.2 与 1.2.1 不能因共享前缀而通过逐字版本核对。
  if (!version.trim()) return false;
  for (let at = quote.indexOf(version); at >= 0; at = quote.indexOf(version, at + version.length)) {
    const before = quote.slice(0, at), after = quote.slice(at + version.length);
    if (!(/[A-Za-z0-9]$|\d\.$/.test(before) || /^[A-Za-z0-9]|^\.\d/.test(after))) return true;
  }
  return false;
}

export function projectDecisions(store: DistillStore, projectId: string) {
  const key = `project_decisions:${projectId}`;
  const recent = store.decisionCandidates(projectId, "created_at", 12);
  const byEvent = store.decisionCandidates(projectId, "valid_at", 12);
  // 至少给迟到条目和按原始时间较新的决定各留一半位置。
  const candidates = new Map<string, typeof recent[number]>();
  for (let i = 0; i < 12; i++) {
    for (const f of [recent[i], byEvent[i]]) if (f) candidates.set(f.id, f);
  }
  const checkpoint = JSON.stringify([...candidates.keys()].sort());
  const changed = checkpoint !== store.getState<string>(key);
  const read = decisionEvidenceReader(store);
  const options = new Map<string, { fact: typeof recent[number]; refs: string[] }>();
  const refsByRecord = new Map<string, string>();
  const records = new Map<string, { id: string; user_turns: ReturnType<typeof decisionExcerpts> }>();
  if (changed && candidates.size > 1 && [...candidates.values()].some(isDecision)) {
    for (const fact of candidates.values()) {
      const refs: string[] = [];
      for (const evidence of read(fact).slice(0, 2)) {
        let ref = refsByRecord.get(evidence.id);
        if (!ref) {
          if (records.size >= 16) continue;
          ref = `q${records.size + 1}`;
          refsByRecord.set(evidence.id, ref);
          records.set(ref, { id: evidence.id, user_turns: decisionExcerpts(evidence.turns) });
        }
        refs.push(ref);
      }
      if (refs.length) options.set(`d${options.size + 1}`, { fact, refs });
    }
  }
  const targets = [...options].filter(([, { fact }]) => fact.origin === "llm").map(([ref]) => ref);
  const sources = [...options].filter(([, { fact }]) => isDecision(fact)).map(([ref]) => ref);
  const canCompare = sources.some(source => targets.some(target => target !== source));
  const citation = { type: "object", additionalProperties: false, required: ["record_id", "quote"], properties: {
    record_id: { type: "string", ...(records.size ? { enum: [...records.keys()] } : {}) },
    quote: { type: "string", minLength: 5, maxLength: 160 },
  } };
  return {
    changed, canCompare,
    schema: { type: "array", maxItems: canCompare ? 8 : 0, items: {
      type: "object", additionalProperties: false, required: ["old_fact_id", "new_fact_id", "old", "newer", "scope"],
      properties: {
        old_fact_id: { type: "string", ...(targets.length ? { enum: targets } : {}) },
        new_fact_id: { type: "string", ...(sources.length ? { enum: sources } : {}) },
        old: citation, newer: citation, scope: { type: "object", additionalProperties: false, required: ["object", "version"],
          properties: { object: { type: "string", minLength: 2 }, version: { type: ["string", "null"], minLength: 1 } } },
      },
    } },
    refs: canCompare ? Object.fromEntries([...options].map(([ref, { fact }]) => [ref, fact.id] as const)
      .concat([...records].map(([ref, record]) => [ref, record.id]))) : {},
    input: canCompare ? {
      decision_facts: [...options].map(([id, { fact, refs }]) => ({
        id, kind: fact.kind, text: excerpt(redactString(fact.text).text, 280), origin: fact.origin,
        thread_id: fact.thread_id, evidence: refs,
      })),
      decision_evidence: [...records].map(([id, record]) => ({ id, user_turns: record.user_turns })),
    } : {},
    save() { if (changed) store.setState(key, checkpoint); },
    apply(replacements: DecisionReplacement[]) {
      const liveEvidence = decisionEvidenceReader(store);
      const resolve = (id: string, cite: Citation) => {
        const option = options.get(id);
        const record = records.get(cite.record_id);
        if (!option?.refs.includes(cite.record_id) || !record?.user_turns.some(turn => turn.text.includes(cite.quote))) return null;
        const fact = store.fact(option.fact.id);
        const thread = fact?.thread_id ? store.thread(fact.thread_id) : null;
        if (!fact || fact.invalid_at || fact.project_id !== projectId || thread?.project_id !== projectId
          || thread.id !== option.fact.thread_id || fact.text !== option.fact.text || fact.kind !== option.fact.kind) return null;
        const entry = liveEvidence(fact).find(r => r.id === record.id);
        const bounds = entry && quoteBounds(entry.turns, cite.quote);
        if (!entry || !bounds) return null;
        const versions = new Set(entry.turns.filter(turn => turn.text.includes(cite.quote))
          .flatMap(turn => turn.text.match(/(?<![a-z0-9.])(?:v\d+(?:\.\d+)*|\d+(?:\.\d+)+)(?![a-z0-9]|\.\d)/gi) ?? []));
        return { fact, bounds, versions };
      };
      const affected = new Set<string>();
      for (const link of replacements) {
        if (!canCompare || !targets.includes(link.old_fact_id) || !sources.includes(link.new_fact_id)) continue;
        const { object, version } = link.scope;
        if (!object.trim() || !link.old.quote.includes(object) || !link.newer.quote.includes(object)
          || version !== null && (!matchesVersion(link.old.quote, version) || !matchesVersion(link.newer.quote, version))) continue;
        const old = resolve(link.old_fact_id, link.old), newer = resolve(link.new_fact_id, link.newer);
        if (!old || !newer || old.fact.origin !== "llm" || !isDecision(newer.fact) || old.fact.id === newer.fact.id
          || newer.bounds.start <= old.bounds.end) continue;
        if (old.versions.size || newer.versions.size) {
          if (old.versions.size !== 1 || newer.versions.size !== 1
            || [...old.versions][0] !== [...newer.versions][0]) continue;
        }
        store.invalidateFact(old.fact.id, newer.fact.id, "llm", new Date(newer.bounds.end).toISOString());
        for (const row of store.supersessionDependents([old.fact.id])) if (row.thread_id && row.project_id === projectId) affected.add(row.thread_id);
      }
      for (const id of affected) {
        const thread = store.thread(id)!;
        const mark = store.getState<Record<string, unknown>>(`digest:${id}`);
        // 旧的检查点若没有 fact_ids，仍需让空输入轮看到本次替代。
        if (mark) store.setState(`digest:${id}`, { ...mark, fact_ids: [] });
        store.upsertThread({ ...thread, brief: null, needs_regen: 1 });
      }
      if (affected.size) store.setState("now", null);
      return affected.size;
    },
  };
}
