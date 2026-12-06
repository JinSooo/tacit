import { createHash } from "node:crypto";
import { decisionCitation, decisionEvidenceReader, decisionExcerpts, isDecision, quoteBounds } from "./decision-evidence.ts";
import { redactString } from "../redact.ts";
import { excerpt } from "./prompts.ts";
import type { DistillStore, Fact } from "./store.ts";

interface Citation { record_id: string; quote: string }
export interface DecisionReplacement {
  old_fact_id: string;
  new_fact_id: string;
  old: Citation;
  newer: Citation;
  scope: { object: string; version: string | null };
}

function normalizeVersion(token: string) {
  const version = token.toLowerCase().replace(/^v/, "");
  const [number] = version.split(/[-_+]/, 1);
  return number!.replace(/(?:\.0)+$/, "") + version.slice(number!.length);
}

function* versionMentions(text: string, object?: string) {
  for (const match of text.matchAll(/(?<![a-z0-9.])v?(\d+(?:\.\d+)*)(?:[-_+][a-z0-9]+(?:[._+-][a-z0-9]+)*)?(?![a-z0-9]|[._+-][a-z0-9])/gi)) {
    const [token, number] = match;
    const start = match.index, before = text.slice(0, start).trimEnd();
    // 裸数字只有在版本标记后，或本身带小数点且紧跟在指定对象名后，才算版本。
    if (/^v/i.test(token) || /(?:版本|\bversion)\s*[:：]?$/i.test(before)
      || (object !== undefined && number!.includes(".") && before.endsWith(object))) {
      yield { version: normalizeVersion(token), start, end: start + token.length };
    }
  }
}

function namedVersions(text: string) {
  return new Set([...versionMentions(text)].map(mention => mention.version));
}

function matchesScope(turn: string, quote: string, { object, version }: DecisionReplacement["scope"]) {
  const mentions = [...versionMentions(turn, object)];
  if (version === null) return !mentions.length;
  const token = version.trim().replace(/^(?:版本|version)\s*[:：]?\s*/i, "");
  const label = normalizeVersion(token);
  if (!label) return false;
  // 按整段原话识别版本，避免把 v1-alpha 的截断引文当作 v1。
  for (let start = turn.indexOf(quote); start >= 0; start = turn.indexOf(quote, start + 1)) {
    const end = start + quote.length;
    const quoted = mentions.filter(mention => mention.start < end && mention.end > start);
    if (quoted.some(mention => mention.version !== label)
      || !quoted.some(mention => mention.start >= start && mention.end <= end
        && !/[a-z0-9](?:[._+-])?$/i.test(turn.slice(0, mention.start)))) return false;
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

const checkpointPrefix = "3:";
const recentPerOrder = 12;
const recentRecords = 16;
const extraFacts = 4;
const recordsPerFact = 2;

interface DecisionCheckpoint {
  recent: string;
  seen: Record<string, string>;
  pairs: [newer: string, old: string][];
  compared: string;
}

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const factFingerprint = (fact: Fact) => fingerprint([
  fact.id, fact.thread_id, fact.kind, fact.text, fact.origin, fact.evidence, fact.valid_at, fact.created_at,
]);

function matchKeys(fact: Fact) {
  const versions = namedVersions(fact.text);
  const keys = [`thread:${fact.thread_id}`, ...[...versions].map(version => `version:${version}`)];
  for (const match of fact.text.matchAll(/「([^」\n]{2,64})」|『([^』\n]{2,64})』|“([^”\n]{2,64})”|"([^"\n]{2,64})"|`([^`\n]{2,64})`/gu)) {
    const label = match.slice(1).find(value => value)?.trim();
    if (label && label.length >= 2) keys.push(`name:${label}`);
  }
  return { keys, versions };
}

function* relatedDecisions(facts: Fact[], recent: Map<string, Fact>, seen: DecisionCheckpoint["seen"], previous: DecisionCheckpoint | null): Generator<[Fact, Fact]> {
  const entries = new Map(facts.map(fact => [fact.id, { fact, ...matchKeys(fact) }] as const));
  const byKey = new Map<string, string[]>();
  for (const { fact, keys } of entries.values()) {
    if (fact.origin !== "llm") continue;
    for (const key of new Set(keys)) {
      const ids = byKey.get(key);
      if (ids) ids.push(fact.id);
      else byKey.set(key, [fact.id]);
    }
  }
  const updated = new Set(previous ? facts.filter(fact => seen[fact.id] !== previous.seen[fact.id]).map(fact => fact.id) : []);
  const anchors = new Set([...updated, ...recent.keys()]);
  const visited = new Set<string>();
  function pair(newerId: string, oldId: string): [Fact, Fact] | undefined {
    const newer = entries.get(newerId), old = entries.get(oldId);
    if (!newer || !old || newerId === oldId || old.fact.origin !== "llm"
      || !newer.keys.some(key => old.keys.includes(key))) return;
    if (newer.fact.thread_id !== old.fact.thread_id && newer.versions.size && old.versions.size
      && ![...newer.versions].some(version => old.versions.has(version))) return;
    const key = JSON.stringify([newerId, oldId]);
    if (visited.has(key)) return;
    visited.add(key);
    return [newer.fact, old.fact];
  }
  for (const id of anchors) {
    const source = entries.get(id);
    if (!source) continue;
    for (const key of source.keys) for (const old of byKey.get(key) ?? []) {
      if (previous && !updated.has(id) && !updated.has(old)) continue;
      const match = pair(id, old);
      if (match) yield match;
    }
  }
  // Keep previously offered pairs when unrelated facts change. They may include a
  // source outside both recent windows, which would otherwise disappear on retry.
  for (const [newer, old] of previous?.pairs ?? []) {
    const match = pair(newer, old);
    if (match) yield match;
  }
}

function currentCheckpoint(value: unknown): DecisionCheckpoint | null {
  return typeof value === "string" && value.startsWith(checkpointPrefix)
    ? JSON.parse(value.slice(checkpointPrefix.length)) as DecisionCheckpoint : null;
}

export function reviewedDecisions(store: DistillStore, projectId: string) {
  const value = store.getState<unknown>("project_decisions:" + projectId);
  return typeof value === "string" && value.startsWith(checkpointPrefix);
}

export function projectDecisions(store: DistillStore, projectId: string) {
  const key = `project_decisions:${projectId}`;
  const recent = store.decisionCandidates(projectId, "created_at", recentPerOrder);
  const byEvent = store.decisionCandidates(projectId, "valid_at", recentPerOrder);
  // 至少给迟到条目和按原始时间较新的决定各留一半位置。
  const candidates = new Map<string, Fact>();
  for (let i = 0; i < recentPerOrder; i++) {
    for (const f of [recent[i], byEvent[i]]) if (f) candidates.set(f.id, f);
  }
  const stored = store.getState<unknown>(key);
  const previous = currentCheckpoint(stored);
  const decisions = store.projectDecisionFacts(projectId);
  const seen = Object.fromEntries(decisions.map(fact => [fact.id, factFingerprint(fact)]));
  const recentSignature = fingerprint([...candidates.values()].map(fact => seen[fact.id] ?? factFingerprint(fact)));
  const changed = !previous || recentSignature !== previous.recent
    || JSON.stringify(seen) !== JSON.stringify(previous.seen);
  const pairs: DecisionCheckpoint["pairs"] = [];
  const read = decisionEvidenceReader(store);
  const options = new Map<string, { fact: Fact; refs: string[] }>();
  const added = new Set<string>();
  const refsByRecord = new Map<string, string>();
  const records = new Map<string, { id: string; user_turns: ReturnType<typeof decisionExcerpts> }>();
  function add(fact: Fact, evidence: ReturnType<typeof read>, limit: number) {
    const refs: string[] = [];
    for (const entry of evidence.slice(0, recordsPerFact)) {
      const turns = decisionExcerpts(entry.turns);
      const viewKey = JSON.stringify([entry.id, turns.map(t => t.confirmed_proposal)]);
      let ref = refsByRecord.get(viewKey);
      if (!ref) {
        if (records.size >= limit) continue;
        ref = `q${records.size + 1}`;
        refsByRecord.set(viewKey, ref);
        records.set(ref, { id: entry.id, user_turns: turns });
      }
      refs.push(ref);
    }
    if (!refs.length) return;
    options.set(`d${options.size + 1}`, { fact, refs });
    added.add(fact.id);
  }
  if (changed) {
    if (candidates.size > 1 && [...candidates.values()].some(isDecision)) {
      for (const fact of candidates.values()) add(fact, read(fact), recentRecords);
    }
    const maxFacts = added.size + extraFacts;
    for (const [newer, old] of relatedDecisions(decisions, candidates, seen, previous)) {
      const missing = [newer, old].filter(fact => !added.has(fact.id));
      if (!missing.length || added.size + missing.length > maxFacts) continue;
      const evidence = missing.map(read);
      if (evidence.some(entries => !entries.length)) continue;
      for (const [i, fact] of missing.entries()) add(fact, evidence[i]!, recentRecords + extraFacts * recordsPerFact);
      pairs.push([newer.id, old.id]);
      if (added.size === maxFacts) break;
    }
  }
  const compared = changed ? fingerprint([
    [...options.values()].map(({ fact, refs }) => [seen[fact.id] ?? factFingerprint(fact), refs]),
    [...records.values()],
  ]) : previous.compared;
  const checkpoint = checkpointPrefix + JSON.stringify({ recent: recentSignature, seen, pairs, compared } satisfies DecisionCheckpoint);
  const targets = [...options].filter(([, { fact }]) => fact.origin === "llm").map(([ref]) => ref);
  const sources = [...options].filter(([, { fact }]) => isDecision(fact)).map(([ref]) => ref);
  // An upgraded checkpoint with the same recent candidates needs a new request
  // only when the expanded selection actually adds a pair.
  const alreadyCompared = previous ? compared === previous.compared
    : !pairs.length && stored === "2:" + JSON.stringify([...candidates.keys()].sort());
  const canCompare = changed && !alreadyCompared
    && sources.some(source => targets.some(target => target !== source));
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
