import { createHash } from "node:crypto";
import type { HubDB, StoredRecord } from "../db.ts";
import { parseTranscript } from "../conversations.ts";
import { isAgentSessionRecord, AUDIO_SOURCES } from "../record-sources.ts";
import { redactString } from "../redact.ts";
import { materialBody } from "./material.ts";
import { excerpt } from "./prompts.ts";
import { sessionDialogue } from "./quotes.ts";
import { spokenByUser } from "../../../packages/record/session-text.ts";
import type { DistillStore, Fact } from "./store.ts";
import { isApprovalRecord } from "./session-purpose.ts";
import { excludedDistillRecord } from "./segment-exclusion.ts";

export interface DecisionExcerpt { text: string; start: number; end: number; confirmed_proposal?: string }

export interface DecisionCitation {
  record_id: string;
  offset: number;
  length: number;
  hash: string;
}

export function isDecision(fact: { kind: string }) {
  return fact.kind === "decision" || fact.kind === "rejected";
}

function previousPart(record: StoredRecord, evidence: StoredRecord[]) {
  const part = record.source_ref?.match(/^(.*#\d{4}-\d\d-\d\dT[\d:.]+Z)#(\d+)$/);
  if (!part || Number(part[2]) < 2) return;
  const number = Number(part[2]) - 1;
  const ref = number === 1 ? part[1] : part[1] + "#" + number;
  return evidence.find(r => r.source_ref === ref && r.source === record.source && r.device === record.device
    && isAgentSessionRecord(r.source, r.context)
    && Date.parse(r.t_end ?? r.t_start) <= Date.parse(record.t_start));
}

const agrees = /^(?:(?:可以|同意|好(?:的)?|行)[，,。！!\s]*)?(?:按(?:照)?(?:你说的|这个方案|你的建议)(?:来|做|改|实施|执行)?(?:一下)?(?:吧)?|就这么(?:办|改|做))$|^(?:同意|可以|好的|yes|agreed|go ahead|do that|let['’]s do that)$/iu;

function proposalText(text: string) {
  const proposal = text.split("<oai-mem-citation>")[0]!.trim();
  if (!proposal || proposal.length > 1200 || proposal.includes("…[已截断]") || redactString(proposal).text !== proposal) return;
  if (!/建议|推荐|提议|要不要|我(?:们)?(?:可以|会|打算|准备)|可以(?:先|把|将|改)|^(?:把|将|改用|改成|改为)|\b(?:suggest|recommend|propose|shall we|we (?:can|could|should)|let['’]s|I (?:can|will)|how about)\b/iu.test(proposal)) return;
  // A bare assent cannot choose between alternatives or settle an open question.
  if (/二选一|你选|选哪个|还是.{0,50}[？?]|which (?:one|option)|choose between|\bor\b.{0,80}\?/iu.test(proposal)) return;
  return proposal;
}

function userTurns(record: StoredRecord, evidence: StoredRecord[]): DecisionExcerpt[] {
  const start = Date.parse(record.t_start), end = Date.parse(record.t_end ?? record.t_start);
  if (isAgentSessionRecord(record.source, record.context)) {
    // Parse before cleaning: a stripped machine turn must never join two unrelated messages.
    const turns = sessionDialogue(record.body, record.context);
    return turns.flatMap((turn, i) => {
      if (turn.role !== "我") return [];
      const text = spokenByUser(turn.text);
      if (!text || !record.body.includes(text) || !Number.isFinite(start) || !(end >= start)) return [];
      const result: DecisionExcerpt = { text: redactString(text).text, start, end };
      if (agrees.test(text.replace(/[。.!！\s]+$/u, ""))) {
        const previous = i ? undefined : previousPart(record, evidence);
        const before = i ? turns[i - 1] : previous && sessionDialogue(previous.body, previous.context).at(-1);
        const proposal = before?.role === "AI" && proposalText(before.text);
        if (proposal) result.confirmed_proposal = proposal;
      }
      return [result];
    });
  }
  const body = materialBody(record);
  if (AUDIO_SOURCES.has(record.source)) {
    return parseTranscript(body, record.t_start, record.source).flatMap(turn =>
      turn.label === "我" && Number.isFinite(start) && end >= start
        ? [turn.clock && turn.at_ms >= Math.floor(start / 1000) * 1000 && turn.at_ms <= end
          ? { text: turn.text, start: Math.max(start, turn.at_ms), end: Math.max(start, turn.at_ms) }
          : { text: turn.text, start, end }] : []);
  }
  const texts = record.source === "manual.note" || record.context?.chat && record.context.extra?.from_me === 1 ? [body] : [];
  return texts.map(text => ({ text, start, end })).filter(t => t.text.trim() && Number.isFinite(start) && end >= start);
}

export function publicEvidenceRecord(hub: HubDB, id: string) {
  if (excludedDistillRecord(hub, id)) return null;
  const record = hub.effective(id);
  if (record?.id !== id || record.sensitivity === "private") return null;
  if ((record.source === "codex.session" || record.corrects) && isApprovalRecord(hub, hub.rootId(id) ?? id)) return null;
  return record;
}

/** 每份快照单独读取。写入时另建一份，不能跨模型等待复用已撤回的原文。 */
export function factEvidence(store: DistillStore) {
  const cache = new Map<string, StoredRecord | null>();
  return (id: string) => {
    if (!cache.has(id)) cache.set(id, publicEvidenceRecord(store.hub, id));
    return cache.get(id)!;
  };
}

export function decisionEvidenceReader(store: DistillStore) {
  const read = factEvidence(store);
  return (fact: Fact) => {
    if (!fact.evidence.length || fact.evidence.length > 4) return [];
    const records = fact.evidence.map(read);
    if (!records.every((r): r is StoredRecord => !!r)) return [];
    return records.filter(r => r.source !== "manual.correction").flatMap(r => {
      const turns = userTurns(r, records).filter(t => t.text.trim() && r.body.includes(t.text));
      return turns.length ? [{ id: r.id, turns }] : [];
    });
  };
}

/** 引文出现在多个话轮时，使用最宽的时间界限，避免靠同一句话倒转先后。 */
export function quoteBounds(turns: DecisionExcerpt[], quote: string) {
  if (!quote.trim() || redactString(quote).text !== quote) return null;
  const matches = turns.filter(turn => turn.text.includes(quote));
  return matches.length ? {
    start: Math.min(...matches.map(turn => turn.start)),
    end: Math.max(...matches.map(turn => turn.end)),
  } : null;
}

export function decisionCitation(store: DistillStore, recordId: string, quote: string): DecisionCitation | null {
  const offset = store.hub.stored(recordId)?.body.indexOf(quote) ?? -1;
  return offset >= 0 ? { record_id: recordId, offset, length: quote.length, hash: citationHash(quote) } : null;
}

const citationHash = (text: string) => createHash("sha256").update(text).digest("hex");

export function citedDecision(store: DistillStore, fact: Fact, cite: DecisionCitation | null | undefined) {
  if (!cite || !fact.evidence.includes(cite.record_id)) return null;
  const record = publicEvidenceRecord(store.hub, cite.record_id);
  const quote = record?.body.slice(cite.offset, cite.offset + cite.length);
  if (!quote?.trim() || quote.length !== cite.length || citationHash(quote) !== cite.hash) return null;
  const entry = decisionEvidenceReader(store)(fact).find(r => r.id === cite.record_id);
  const matches = entry?.turns.filter(turn => turn.text.includes(quote)) ?? [];
  if (matches.length !== 1 || !quoteBounds(matches, quote)) return null;
  const turn = matches[0]!;
  const proposal = turn.text === quote ? turn.confirmed_proposal : undefined;
  if (proposal && !fact.evidence.some(id => publicEvidenceRecord(store.hub, id)?.body.includes(proposal))) return null;
  return { quote, proposal, turn: turn.text, at: new Date(turn.start).toISOString() };
}

export function decisionExcerpts(turns: DecisionExcerpt[]) {
  const selected = turns.length <= 6 ? turns : [...turns.slice(0, 3), ...turns.slice(-3)];
  return selected.map(({ text, start, end, confirmed_proposal }) => ({
    text: excerpt(text, 160), from: new Date(start).toISOString(), until: new Date(end).toISOString(),
    ...(confirmed_proposal ? { confirmed_proposal } : {}),
  }));
}
