import type { StoredRecord } from "../db.ts";
import { citedDecision, publicEvidenceRecord, type DecisionCitation } from "./decision-evidence.ts";
import type { DistillStore, Fact } from "./store.ts";

export function decisionHistory(store: DistillStore, threadId: string, visible: (id: string) => boolean, factId?: string) {
  function evidence(fact: Fact, project: string) {
    if (!fact.thread_id || store.thread(fact.thread_id)?.project_id !== project || !fact.evidence.length) return null;
    const records: StoredRecord[] = [];
    for (const id of new Set(fact.evidence)) {
      const record = visible(id) && publicEvidenceRecord(store.hub, id);
      const root = record && store.hub.rootId(id);
      if (!record || !root || !store.evidenceStillAssigned(fact.thread_id, root)) return null;
      if (record.body.trim()) records.push(record);
    }
    return records.length ? records : null;
  }

  const seen = new Set<string>();
  return store.directDecisionPredecessors(threadId, factId).flatMap(link => {
    if (seen.has(link.current)) return [];
    // If the immediate predecessor is hidden, never substitute an earlier arrangement.
    seen.add(link.current);
    const previous = store.fact(link.previous), current = store.fact(link.current);
    if (!previous || !current?.project_id || previous.id === current.id) return [];
    const oldTime = Date.parse(previous.valid_at), newTime = Date.parse(current.valid_at);
    const citations = store.decisionCitations(previous.id, current.id);
    if (!citations && (!(newTime > oldTime)
      || previous.evidence.every(id => current.evidence.includes(id)))) return [];
    const oldRecords = evidence(previous, current.project_id), newRecords = evidence(current, current.project_id);
    if (!oldRecords || !newRecords) return [];
    return [{
      previous, current, previousRecords: oldRecords, currentRecords: newRecords, citations,
    }];
  });
}

function page(record: StoredRecord, offset: number) {
  const chars = Array.from(record.body);
  const end = offset + 2_000;
  return { id: record.id, text: chars.slice(offset, end).join(""), next_offset: end < chars.length ? end : null };
}

function side(store: DistillStore, fact: Fact, records: StoredRecord[], cite?: DecisionCitation | null) {
  const exact = citedDecision(store, fact, cite);
  const evidence = exact?.proposal
    ? [{ kind: "proposal", text: exact.proposal }, { kind: "confirmation", text: exact.quote }]
    : exact ? [{ kind: "quote", text: exact.quote }]
    : records.map(record => ({ kind: "record", ...page(record, 0) }));
  return { at: exact?.at ?? fact.valid_at, evidence, exact };
}

function statedReason(quote: string | undefined, reason: string | undefined) {
  if (!quote || !reason?.trim()) return undefined;
  const value = reason.trim().replace(/[.!?。！？]+$/u, "");
  for (const [, clause] of quote.matchAll(/(?:因为|由于|\b(?:because|due to)\s+)([^.!?。！？；;\n]+)/giu)) {
    if (clause!.trim() === value) return value;
  }
}

export function readDecisionHistory(store: DistillStore, link: ReturnType<typeof decisionHistory>[number], original?: { id: string; offset: number }) {
  const previous = side(store, link.previous, link.previousRecords, link.citations?.previous);
  const current = side(store, link.current, link.currentRecords, link.citations?.current);
  if (original) {
    const records = [...(!previous.exact ? link.previousRecords : []), ...(!current.exact ? link.currentRecords : [])];
    const record = records.find(record => record.id === original.id);
    return record ? { record: page(record, original.offset) } : null;
  }
  return {
    history: {
      previous: { text: link.previous.text, at: previous.at, evidence: previous.evidence },
      current: { at: current.at, evidence: current.evidence },
      reason: statedReason(current.exact?.proposal ?? current.exact?.turn, link.current.reason),
    },
  };
}
