import { createHash } from "node:crypto";
import type { HubDB, StoredRecord } from "../db.ts";
import { parseTranscript } from "../conversations.ts";
import { AGENT_SESSION_SOURCES, AUDIO_SOURCES } from "../record-sources.ts";
import { redactString } from "../redact.ts";
import { materialBody } from "./material.ts";
import { excerpt } from "./prompts.ts";
import { sessionDialogue } from "./quotes.ts";
import { spokenByUser } from "../../../packages/record/session-text.ts";
import type { DistillStore, Fact } from "./store.ts";
import { excludedDistillRecord } from "./segment-exclusion.ts";
import { excludedSession } from "./session-purpose.ts";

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
  if (AGENT_SESSION_SOURCES.has(record.source)) {
    // Parse before cleaning: a stripped machine turn must never join two unrelated messages.
    const turns = sessionDialogue(record.body);
    return turns.flatMap((turn, i) => {
      if (turn.role !== "我") return [];
      const text = spokenByUser(turn.text);
      if (!text || !record.body.includes(text) || !Number.isFinite(start) || !(end >= start)) return [];
      const result: DecisionExcerpt = { text: redactString(text).text, start, end };
      if (agrees.test(text.replace(/[。.!！\s]+$/u, ""))) {
        const before = i ? turns[i - 1] : sessionDialogue(previousPart(record, evidence)?.body ?? "").at(-1);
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
  return AGENT_SESSION_SOURCES.has(record.source) && excludedSession(record.body, record.context) ? null : record;
}

export function decisionEvidenceReader(store: DistillStore) {
  const cache = new Map<string, StoredRecord | null>();
  function read(id: string) {
    if (!cache.has(id)) cache.set(id, publicEvidenceRecord(store.hub, id));
    return cache.get(id)!;
  }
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

export function namedVersions(text: string, object = "") {
  const result = new Set<string>();
  for (const match of text.matchAll(/(?<![a-z0-9.])v?\d+(?:\.\d+)*(?:[-_+][a-z0-9]+(?:[._+-][a-z0-9]+)*)?(?![a-z0-9])/gi)) {
    const token = match[0].toLowerCase(), before = text.slice(0, match.index).trimEnd();
    // 日期、金额和章节号也可能含小数点；裸数字只有在版本标记或对象名之后才当版本。
    if (token.startsWith("v") || /[-_+][a-z]/.test(token) || /(?:版本|\bversion)\s*[:：]?$/i.test(before)
      || (token.includes(".") && object && before.endsWith(object))) result.add(token);
  }
  return result;
}


const platforms = [
  /\b(?:mac|macos|os x)\b|苹果电脑/iu, /\bandroid\b|安卓/iu, /\b(?:windows|win32)\b/iu, /\bios\b|苹果手机/iu,
  /\blinux\b/iu, /\b(?:web|browser)\b|网页端|浏览器端/iu,
];
const environments = [
  /\b(?:production|prod)\b|生产(?:环境)?|正式(?:环境|服|发布|上线|部署)/iu,
  /\b(?:staging|preprod(?:uction)?)\b|预发(?:环境)?/iu,
  /\b(?:sandbox|test environment)\b|(?:测试|沙盒)环境/iu,
  /\b(?:pilot|canary|beta|internal rollout)\b|灰度|试点|内测/iu,
];
const stages = [
  { name: /安装|装上|\binstall\w*\b/iu, achieved: /(?:已(?:经)?|刚刚)(?:成功)?(?:装上|安装)|安装(?:已经?|已)?(?:完成|成功)|\binstalled\b/iu },
  { name: /上线|部署|发布|发版|\b(?:deploy\w*|releas\w*|rollout|went live|live in)\b/iu,
    achieved: /(?:已(?:经)?|刚刚)(?:正式|成功)?(?:上线|部署|发布|发版)|(?:上线|部署|发布|发版)(?:已经?|已)?(?:完成|成功)|\b(?:deployed|released|went live|is live)\b/iu },
  { name: /验收|\baccept(?:ance|ed)\b|\bsign[- ]?off\b/iu, achieved: /已(?:经)?(?:通过)?验收|验收(?:已经?|已)?(?:通过|完成)|通过验收|\b(?:accepted|signed off|passed acceptance)\b/iu },
  { name: /到货|签收|\b(?:arriv\w*|deliver\w*|receiv\w*)\b/iu, achieved: /已(?:经)?(?:到货|签收)|到货并签收|(?:到货|签收)了|\b(?:arrived|delivered|received)\b/iu },
  { name: /测试|构建|\b(?:test\w*|build\w*)\b/iu, achieved: /(?:测试|构建)[^。！？]{0,12}(?:成功|通过|完成)|\b(?:passed (?:the )?(?:test|build)|(?:tests?|builds?) (?:have )?(?:passed|succeeded))\b/iu },
];
const outcome = /(?:已(?:经)?|现已|刚刚)(?!确认要|批准|同意|决定|计划|准备|建议|提议).{0,25}(?:完成|解决|通过|装上|安装|上线|部署|发布|验收|到货|签收|取消|否决|核对|答复)|(?:完成|核对|取消|否决)[了。]|(?:解决|修好|搞定|发出去)了|\b(?:completed|resolved|finished|passed|shipped|fixed|done|merged|delivered)\b/iu;
const tentative = /若|如果|要是|假如|倘若|前提是|条件是|只要|等到|待确认|尚未|仍未|没有|并未|还没|未能|(?:不|未)(?:安装|上线|部署|发布|验收|到货|签收|取消)|将要|快要|准备|预计|计划|提议|建议|可能|可以先|假设|是否|了(?:吗|么|没)|[？?]|\b(?:if|unless|once|would|could|should|might|will|plan(?:s|ned)? to|propos\w*|suggest\w*|not|never|pending|pretend|hypothetical|almost|about to|yet to|wish|hope)\b|\b(?:is|was|are|were|has|have|had|did|do|does|could|would|should)n['’]t\b/iu;
const failedOrReversed = /失败|没成功|未成功|未通过|没通过|回滚|撤回|撤销|中止|又坏了|还是不行|\b(?:failed|unsuccessful|didn['’]t work|did not work|rolled back|reverted|withdrawn|revoked|aborted|broke again|still broken)\b/iu;
const cancellation = /已(?:经)?(?:取消|否决)|(?:取消|否决)了|\b(?:cancelled|canceled|rejected)\b/iu;

function matchingLabels(text: string, labels: RegExp[]) {
  return labels.flatMap((pattern, index) => pattern.test(text) ? [index] : []);
}

/** Explicit scope clues must agree. The model still has to check the actual object. */
export function sameResolutionScope(old: string, newer: string, oldQuote = "", newQuote = "") {
  const same = (a: Array<string | number>, b: Array<string | number>) =>
    !a.length || b.length === a.length && a.every(item => b.includes(item));
  const left = old + "\n" + oldQuote, right = newer + "\n" + newQuote;
  const identifiers = (text: string) => [...new Set(text.toLowerCase().match(/\b[a-z]+[0-9][a-z0-9_-]*\b/g) ?? [])].filter(word => !/^v[0-9]/.test(word));
  return same([...namedVersions(left)], [...namedVersions(right)])
    && same(identifiers(left), identifiers(right))
    && same(matchingLabels(left, platforms), matchingLabels(right, platforms))
    && same(matchingLabels(left, environments), matchingLabels(right, environments));
}

export function addressesStage(target: string, result: string) {
  return cancellation.test(result) || stages.every(({ name, achieved }) => !name.test(target) || achieved.test(result));
}

const resultClauses = /(?<=[。！？!?；;])\s*|(?<=\.)[ \t]+|\n+/u;

export function containsReportedResult(text: string) {
  return text.split(resultClauses).some(isReportedResult);
}

export function isReportedResult(text: string) {
  return !tentative.test(text) && !failedOrReversed.test(text)
    && (outcome.test(text) || cancellation.test(text) || stages.some(({ achieved }) => achieved.test(text)));
}

/** Match the quoted part of one utterance, including any surrounding negation or condition. */
export function resultQuoteBounds(record: StoredRecord, quote: string, target?: string, requirement: "result" | "no_failure" | "any" = "result") {
  const acceptable = (text: string) => requirement === "result" ? isReportedResult(text)
    : requirement === "any" || !failedOrReversed.test(text);
  const start = Date.parse(record.t_start), end = Date.parse(record.t_end ?? record.t_start);
  if (!Number.isFinite(start) || !(end >= start) || !record.body.includes(quote) || !acceptable(quote)) return null;
  const body = materialBody(record);
  const turns: DecisionExcerpt[] = AUDIO_SOURCES.has(record.source)
    ? parseTranscript(body, record.t_start, record.source).map(turn => {
      const at = turn.clock && turn.at_ms >= Math.floor(start / 1000) * 1000 && turn.at_ms <= end ? Math.max(start, turn.at_ms) : null;
      return { text: turn.text, start: at ?? start, end: at ?? end };
    })
    : AGENT_SESSION_SOURCES.has(record.source)
      ? sessionDialogue(body).map(turn => ({ text: turn.text, start, end }))
      : [{ text: body, start, end }];
  const matching = turns.filter(turn => turn.text.includes(quote));
  if (!matching.length || matching.some(({ text }) => {
    const clauses = text.split(resultClauses).filter(clause => clause.includes(quote));
    const context = clauses.length ? clauses : [text];
    return context.some(clause => !acceptable(clause)
      || target !== undefined && !sameResolutionScope(target, quote, "", clause));
  })) return null;
  return quoteBounds(matching, quote);
}

/** Prefer the actual turn timestamp when the fact text appears verbatim. Otherwise
 * require the closing statement to come after the entire supporting record. */
export function factEvidenceEnd(fact: Fact, read: (id: string) => StoredRecord | null | undefined) {
  return Math.max(Date.parse(fact.valid_at), ...fact.evidence.map(id => {
    const record = read(id);
    return record ? resultQuoteBounds(record, fact.text, undefined, "any")?.end ?? Date.parse(record.t_end ?? record.t_start) : NaN;
  }));
}
