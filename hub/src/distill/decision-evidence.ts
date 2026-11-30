import type { HubDB, StoredRecord } from "../db.ts";
import { parseTranscript } from "../conversations.ts";
import { AGENT_SESSION_SOURCES, AUDIO_SOURCES } from "../record-sources.ts";
import { redactString } from "../redact.ts";
import { materialBody } from "./material.ts";
import { excerpt } from "./prompts.ts";
import { knownUserTexts } from "./quotes.ts";
import type { DistillStore, Fact } from "./store.ts";

export interface DecisionExcerpt { text: string; start: number; end: number }

export function isDecision(fact: { kind: string }) {
  return fact.kind === "decision" || fact.kind === "rejected";
}

function userTurns(record: StoredRecord, body: string): DecisionExcerpt[] {
  const start = Date.parse(record.t_start), end = Date.parse(record.t_end ?? record.t_start);
  if (AUDIO_SOURCES.has(record.source)) {
    return parseTranscript(body, record.t_start, record.source).flatMap(turn =>
      turn.label === "我" && Number.isFinite(start) && end >= start
        ? [turn.clock && turn.at_ms >= Math.floor(start / 1000) * 1000 && turn.at_ms <= end
          ? { text: turn.text, start: Math.max(start, turn.at_ms), end: Math.max(start, turn.at_ms) }
          : { text: turn.text, start, end }] : []);
  }
  const texts = AGENT_SESSION_SOURCES.has(record.source) ? knownUserTexts(record.source, body) ?? []
    : record.source === "manual.note" || record.context?.chat && record.context.extra?.from_me === 1 ? [body] : [];
  return texts.map(text => ({ text, start, end })).filter(t => t.text.trim() && Number.isFinite(start) && end >= start);
}

export function publicEvidenceRecord(hub: HubDB, id: string) {
  const record = hub.get(id);
  const root = record?.corrects ? hub.get(record.corrects) : record;
  const latest = root?.corrections.at(-1);
  return record && root && root.sensitivity !== "private" && record.sensitivity !== "private"
    && (!latest || latest.id === id) ? record : null;
}

export function decisionEvidenceReader(store: DistillStore) {
  const cache = new Map<string, { public: boolean; turns: DecisionExcerpt[] }>();
  function read(id: string) {
    const cached = cache.get(id);
    if (cached) return cached;
    const record = publicEvidenceRecord(store.hub, id);
    // 修正可以撤回旧依据。修正的写入时间不能充当一次新的决定。
    const turns = record && record.source !== "manual.correction" ? userTurns(record, materialBody(record))
      .filter(turn => !!turn.text.trim() && record.body.includes(turn.text)) : [];
    const entry = { public: !!record, turns };
    cache.set(id, entry);
    return entry;
  }
  return (fact: Fact) => {
    if (!fact.evidence.length || fact.evidence.length > 4) return [];
    const records = fact.evidence.map(id => ({ id, ...read(id) }));
    if (records.some(r => !r.public)) return [];
    return records.filter(r => r.turns.length).map(({ id, turns }) => ({ id, turns }));
  };
}

/** 引文出现在多个话轮时，使用最宽的时间界限，避免靠同一句话倒转先后。 */
export function quoteBounds(turns: DecisionExcerpt[], quote: string) {
  if (quote.trim().length < 5 || redactString(quote).text !== quote) return null;
  const matches = turns.filter(turn => turn.text.includes(quote));
  return matches.length ? {
    start: Math.min(...matches.map(turn => turn.start)),
    end: Math.max(...matches.map(turn => turn.end)),
  } : null;
}

export function decisionExcerpts(turns: DecisionExcerpt[]) {
  const selected = turns.length <= 6 ? turns : [...turns.slice(0, 3), ...turns.slice(-3)];
  return selected.map(({ text, start, end }) => ({
    text: excerpt(text, 160), from: new Date(start).toISOString(), until: new Date(end).toISOString(),
  }));
}
