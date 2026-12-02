import { decisionCitation, decisionEvidenceReader, decisionExcerpts, isDecision, quoteBounds } from "./decision-evidence.ts";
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

function namedVersions(text: string, object: string) {
  const result = new Set<string>();
  for (const match of text.matchAll(/(?<![a-z0-9.])v?\d+(?:\.\d+)*(?:[-_+][a-z0-9]+(?:[._+-][a-z0-9]+)*)?(?![a-z0-9])/gi)) {
    const token = match[0].toLowerCase(), before = text.slice(0, match.index).trimEnd();
    // 日期、金额和章节号也可能含小数点；裸数字只有在版本标记或对象名之后才当版本。
    if (token.startsWith("v") || /[-_+][a-z]/.test(token) || /(?:版本|\bversion)\s*[:：]?$/i.test(before)
      || (token.includes(".") && before.endsWith(object))) result.add(token);
  }
  return result;
}

function matchesScope(turn: string, quote: string, { object, version }: DecisionReplacement["scope"]) {
  if (version === null) return namedVersions(turn, object).size === 0;
  const label = version.trim().toLowerCase();
  if (!label) return false;
  const quotedVersions = namedVersions(quote, object);
  if (quotedVersions.size && (quotedVersions.size > 1 || !quotedVersions.has(label))) return false;
  const words = quote.toLowerCase();
  // 在原话上检查边界，防止引文截在 v1-alpha 的 v1 后面。
  for (let start = turn.indexOf(quote); start >= 0; start = turn.indexOf(quote, start + 1)) {
    let matched = false;
    for (let i = words.indexOf(label); i >= 0; i = words.indexOf(label, i + label.length)) {
      const at = start + i, before = turn.slice(0, at), after = turn.slice(at + label.length);
      if (!/[a-z0-9](?:[._+-])?$/i.test(before) && !/^(?:[._+-])?[a-z0-9]/i.test(after)) matched = true;
    }
    if (!matched) return false;
  }
  return true;
}

/** Literal clues for indirect references, drawn from both facts and both sides of the exchange. */
function sharedPhrases(quote: string, proposal: string, oldFact: string, newFact: string) {
  const phrases = new Set<string>();
  for (const [word] of quote.matchAll(/[\p{L}\p{N}]+/gu)) {
    for (let i = 0; i + 1 < word.length; i++) {
      let phrase = "";
      for (let end = i + 2; end <= Math.min(word.length, i + 24); end++) {
        const candidate = word.slice(i, end);
        if (!oldFact.includes(candidate) || !newFact.includes(candidate) || !proposal.includes(candidate)) break;
        phrase = candidate;
      }
      if (phrase) phrases.add(phrase);
    }
  }
  return [...phrases].filter(p => ![...phrases].some(s => s !== p && s.includes(p))).sort((a,b) => b.length-a.length);
}

export function reviewedDecisions(store: DistillStore, projectId: string) {
  return store.getState<string>("project_decisions:" + projectId)?.startsWith("2:") ?? false;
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
  const checkpoint = "2:" + JSON.stringify([...candidates.keys()].sort());
  const changed = checkpoint !== store.getState<string>(key);
  const read = decisionEvidenceReader(store);
  const options = new Map<string, { fact: typeof recent[number]; refs: string[] }>();
  const refsByRecord = new Map<string, string>();
  const records = new Map<string, { id: string; user_turns: ReturnType<typeof decisionExcerpts> }>();
  if (changed && candidates.size > 1 && [...candidates.values()].some(isDecision)) {
    for (const fact of candidates.values()) {
      const refs: string[] = [];
      for (const evidence of read(fact).slice(0, 2)) {
        const turns = decisionExcerpts(evidence.turns);
        const viewKey = JSON.stringify([evidence.id, turns.map(t => t.confirmed_proposal)]);
        let ref = refsByRecord.get(viewKey);
        if (!ref) {
          if (records.size >= 16) continue;
          ref = `q${records.size + 1}`;
          refsByRecord.set(viewKey, ref);
          records.set(ref, { id: evidence.id, user_turns: turns });
        }
        refs.push(ref);
      }
      if (refs.length) options.set(`d${options.size + 1}`, { fact, refs });
    }
  }
  const targets = [...options].filter(([, { fact }]) => fact.origin === "llm").map(([ref]) => ref);
  const sources = [...options].filter(([, { fact }]) => isDecision(fact)).map(([ref]) => ref);
  const canCompare = sources.some(source => targets.some(target => target !== source));
  const shared = [];
  for (const target of targets) {
    const old = options.get(target)!;
    const confirmations = old.refs.flatMap(ref => records.get(ref)!.user_turns).filter(t => t.confirmed_proposal);
    if (!confirmations.length) continue;
    for (const source of sources) {
      const newer = options.get(source)!;
      if (source === target || old.fact.thread_id !== newer.fact.thread_id) continue;
      const phrases = new Set<string>();
      for (const ref of newer.refs) for (const turn of records.get(ref)!.user_turns) for (const approval of confirmations) {
        if (turn.from <= approval.until) continue;
        for (const phrase of sharedPhrases(turn.text, approval.confirmed_proposal!, old.fact.text, newer.fact.text)) phrases.add(phrase);
      }
      if (phrases.size) shared.push({ old: target, newer: source, phrases: [...phrases].slice(0, 3) });
    }
  }
  const citation = { type: "object", additionalProperties: false, required: ["record_id", "quote"], properties: {
    record_id: { type: "string", ...(records.size ? { enum: [...records.keys()] } : {}) },
    quote: { type: "string", minLength: 1, maxLength: 160 },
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
      ...(shared.length ? { shared_scope_phrases: shared } : {}),
    } : {},
    save() { if (changed) store.setState(key, checkpoint); },
    apply(replacements: DecisionReplacement[]) {
      const liveEvidence = decisionEvidenceReader(store);
      const resolve = (id: string, cite: Citation, scope: DecisionReplacement["scope"]) => {
        const option = options.get(id);
        const record = records.get(cite.record_id);
        const mentionsScope = (turn: { text: string; confirmed_proposal?: string }) => {
          if (!turn.text.includes(cite.quote)) return false;
          if (turn.confirmed_proposal && cite.quote === turn.text)
            return turn.confirmed_proposal.includes(scope.object) && matchesScope(turn.confirmed_proposal, turn.confirmed_proposal, scope);
          return cite.quote.trim().length >= 5 && cite.quote.includes(scope.object) && matchesScope(turn.text, cite.quote, scope);
        };
        if (!option?.refs.includes(cite.record_id) || !record?.user_turns.some(mentionsScope)) return null;
        const fact = store.fact(option.fact.id);
        const thread = fact?.thread_id ? store.thread(fact.thread_id) : null;
        if (!fact || fact.invalid_at || fact.project_id !== projectId || thread?.project_id !== projectId
          || thread.id !== option.fact.thread_id || fact.text !== option.fact.text || fact.kind !== option.fact.kind) return null;
        const entry = liveEvidence(fact).find(r => r.id === record.id);
        const matching = entry?.turns.filter(t => t.text.includes(cite.quote)) ?? [];
        if (!matching.length || !matching.every(mentionsScope)) return null;
        const bounds = quoteBounds(matching, cite.quote);
        if (!bounds) return null;
        return { fact, bounds, cite: decisionCitation(store, record.id, cite.quote) };
      };
      const affected = new Set<string>();
      for (const link of replacements) {
        if (!canCompare || !targets.includes(link.old_fact_id) || !sources.includes(link.new_fact_id)) continue;
        const { object } = link.scope;
        if (object.trim().length < 2) continue;
        const old = resolve(link.old_fact_id, link.old, link.scope), newer = resolve(link.new_fact_id, link.newer, link.scope);
        if (!old || !newer || old.fact.origin !== "llm" || !isDecision(newer.fact) || old.fact.id === newer.fact.id
          || newer.bounds.start <= old.bounds.end) continue;
        store.invalidateFact(old.fact.id, newer.fact.id, "llm", new Date(newer.bounds.end).toISOString());
        store.setDecisionCitations(old.fact.id, newer.fact.id, { previous: old.cite, current: newer.cite });
        for (const row of store.supersessionDependents([old.fact.id])) if (row.thread_id && row.project_id === projectId) affected.add(row.thread_id);
      }
      for (const id of affected) {
        const thread = store.thread(id)!;
        const mark = store.getState<Record<string, unknown>>(`digest:${id}`);
        // 旧的检查点若没有 fact_ids，仍需让空输入轮看到本次替代。
        if (mark) store.setState(`digest:${id}`, { ...mark, fact_ids: [],
          brief_frames: mark.brief_frames ?? (thread.brief ? mark.frames ?? [] : []) });
        store.upsertThread({ ...thread, brief: null, needs_regen: 1 });
      }
      if (affected.size) store.setState("now", null);
      return affected.size;
    },
  };
}
