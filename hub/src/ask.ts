// 问问：在搜索页直接提问，回答的每句话都挂着原话出处；找不到就说找不到（2026-12-10）。
// 不另做一套查找：改写出的查询交给 MCP search / timeline 背后的同一组函数。只调用模型，不用工具调用，
// 所以 claude-cli、codex-cli、anthropic、openai-compatible 都能用；结构化输出沿用整理层的 JSON 校验和带原因重试。
// 后台不保存问答；送给模型的原始记录记进读取审计，读者是“问问”。
import { ulid, toLocalIso } from "../../packages/record/index.ts";
import { AGENT_SESSION_SOURCES } from "../../packages/record/agent-tools.ts";
import type { Lang } from "../../packages/i18n/language.ts";
import { parseLang } from "../../packages/i18n/language.ts";
import type { HubDB } from "./db.ts";
import { AgentReads } from "./agent.ts";
import { enqueueAgentAudit, insertAgentAudit, type AgentAuditRow } from "./agent-audit.ts";
import { logFailure } from "./diagnostics.ts";
import { versionReferences } from "./record-catalog.ts";
import { localDateString, localDayStart } from "./local-date.ts";
import { readGeneral } from "./general-settings.ts";
import { redactString } from "./redact.ts";
import { InputError } from "./input-error.ts";
import { AUDIO_SOURCES, SKELETON_SOURCES, WECHAT_SOURCES } from "./record-sources.ts";
import { DistillStore } from "./distill/store.ts";
import { activeCooldown, ModelCooldown, withModelCooldown } from "./distill/cooldown.ts";
import { excludedDistillRoot } from "./distill/segment-exclusion.ts";
import type { LLM } from "./distill/run.ts";
import { appliedCall, contentRevision, discardedCall, RuntimeLog } from "./runtime-log.ts";
import { createLLM, type LLMRequest, type ReadKey, type Spawn } from "./llm/index.ts";
import { classifyModelError, modelErrorCategory, type ModelErrorCategory } from "./llm/error-category.ts";
import type { HubMode } from "./hub-json.ts";
import contract from "./ask-contract.json";
import { sceneQuotes } from "./ask-scenes.ts";
import { recordStatistics } from "./ask-statistics.ts";
import { abbreviatedDocument, recordSearchExcerpt } from "./record-search.ts";
import { applyAskScope, markedEvidence, parseAskScope, withdrawnAskMark, type AskScope } from "./ask-scope.ts";

/** 用途单独记为问问：模型用量、运行记录和读取审计都用这个名字。 */
export const ASK_TASK = "ask";
/** 和单场对话总结同一档。 */
const ASK_TIER = "minute" as const;
const {
  maxQuestion: MAX_QUESTION, maxAnswer: MAX_ANSWER, maxHistory: MAX_HISTORY, perQuery: PER_QUERY,
  maxEvidence: MAX_EVIDENCE, quoteChars: QUOTE_CHARS, planTimeoutMs: PLAN_TIMEOUT_MS, answerTimeoutMs: ANSWER_TIMEOUT_MS,
  lineWhitespace,
} = contract.rules;
const MAX_QUERIES = contract.planSchema.properties.queries.maxItems;
const PER_DAY_SEGMENTS = 8, MAX_TIMELINE_DAYS = 3;

/** 模型可以按来源缩小范围；只认这些主体来源（屏幕和网页只当时间骨架，不单独按来源查）。 */
export const ASK_SOURCES = [...new Set([...AGENT_SESSION_SOURCES, ...AUDIO_SOURCES, ...WECHAT_SOURCES,
  "manual.note", "manual.agent"])].sort();

export type AskTurn = { question: string; answer: string };
export type AskInput = { question: string; history: AskTurn[]; language: Lang; scope?: AskScope };
export type AskQuery = { keywords: string; from: string | null; to: string | null; source: string | null };
type Plan = { queries: AskQuery[]; date_range: { from: string; to: string } | null };
type AnswerOutput = { status: "answer" | "need_more"; sentences: { text: string; cites: number[] }[]; queries: AskQuery[] };
export type AskEvidence = {
  n: number; id: string; record_id: string; version_id: string;
  title: string; source: string; t_start: string; quote: string; activity?: string; mark_id?: string;
  shared_utterances?: Pick<AskEvidence, "record_id" | "version_id" | "source" | "t_start" | "quote">[];
};
export type AskResult =
  | { status: "answered"; sentences: { text: string; cites: number[] }[]; evidence: AskEvidence[]; queries: AskQuery[] }
  | { status: "not_found"; queries: AskQuery[] }
  | { status: "error"; error: string; until?: string; queries: AskQuery[] };

export interface AskDeps {
  dataDir: string;
  mode?: HubMode;
  /** 测试里替换成合成进程或合成 key。 */
  llm?: { spawn?: Spawn; readKey?: ReadKey };
  /** 测试直接给一个模型；不给时按 models.json 的配置调用。 */
  model?: LLM;
  now?: () => number;
}

const text = (value: unknown, max: number, name: string, allowEmpty = false) => {
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) || Array.from(value).length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) {
    throw new InputError(`${name} 无效`);
  }
  return value.trim();
};

export function parseAskInput(body: unknown, fallback: Lang): AskInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new InputError("请求体必须是对象");
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some(key => !["question", "history", "language", "scope"].includes(key))) throw new InputError("只接受 question、history、language 和 scope");
  const question = text(input.question, MAX_QUESTION, "question");
  const rawHistory = input.history ?? [];
  if (!Array.isArray(rawHistory) || rawHistory.length > MAX_HISTORY) throw new InputError(`history 最多 ${MAX_HISTORY} 轮`);
  const history = rawHistory.map(turn => {
    if (!turn || typeof turn !== "object" || Array.isArray(turn) || Object.keys(turn).some(key => key !== "question" && key !== "answer")) {
      throw new InputError("history 无效");
    }
    const { question, answer } = turn as Record<string, unknown>;
    return { question: text(question, MAX_QUESTION, "history.question"), answer: text(answer, MAX_ANSWER, "history.answer", true) };
  });
  const language = input.language === undefined ? fallback : parseLang(input.language);
  if (!language) throw new InputError('language 必须是 "zh" 或 "en"');
  return { question, history, language, scope: parseAskScope(input.scope) };
}

// ---------------- 提示词 ----------------

const querySchema = {
  ...contract.querySchema,
  properties: {
    ...contract.querySchema.properties,
    source: { ...contract.querySchema.properties.source, enum: [...ASK_SOURCES, null] },
  },
};
export const PLAN_SCHEMA = {
  ...contract.planSchema,
  properties: { ...contract.planSchema.properties, queries: { ...contract.planSchema.properties.queries, items: querySchema } },
};
export const ANSWER_SCHEMA = {
  ...contract.answerSchema,
  properties: { ...contract.answerSchema.properties, queries: { ...contract.answerSchema.properties.queries, items: querySchema } },
};
const MAX_CITATIONS = ANSWER_SCHEMA.properties.sentences.items.properties.cites.maxItems;
const PROMPTS = contract.prompts;

function todayLine(now: number, lang: Lang, zone?: string) {
  const client = zone && Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone);
  const iso = toLocalIso(now), p = PROMPTS[lang];
  return p.today.replace(/\$\{(date|weekday|offset)\}/g, (_, key: "date" | "weekday" | "offset") => ({
    date: client ? client.toPlainDate().toString() : localDateString(now),
    weekday: p.weekdays[client ? client.dayOfWeek % 7 : new Date(now).getDay()]!, offset: client ? client.offset : iso.slice(-6),
  })[key]);
}

function historyBlock(input: AskInput) {
  if (!input.history.length) return "";
  const p = PROMPTS[input.language];
  return `${p.history}\n${input.history.map(turn => `Q: ${turn.question}\nA: ${turn.answer}`).join("\n")}\n\n`;
}

function planPrompt(input: AskInput, now: number) {
  const p = PROMPTS[input.language];
  return `${todayLine(now, input.language, input.scope?.time_zone)}\n\n${historyBlock(input)}${p.question}${input.question}`;
}

function answerPrompt(hub: HubDB, input: AskInput, now: number, evidence: AskEvidence[], queries: AskQuery[], final: boolean, partial: boolean) {
  const p = PROMPTS[input.language];
  const zone = input.scope?.time_zone;
  const display = (stamp: string) => (zone
    ? Temporal.Instant.fromEpochMilliseconds(Date.parse(stamp)).toZonedDateTimeISO(zone).toString()
    : stamp).slice(0, 16).replace("T", " ");
  const quotes = sceneQuotes(hub, evidence, input.language, oneLine);
  const lines = evidence.map(item => [
    `[${item.n}] ${display(item.t_start)} · ${item.source} · ${item.title}`,
    ...(item.activity ? [`${p.activity}: ${item.activity}`] : []),
    quotes.get(item) ?? item.quote,
  ].join("\n"));
  return [
    todayLine(now, input.language, input.scope?.time_zone), "",
    historyBlock(input) + `${p.question}${input.question}`, "",
    p.queried, JSON.stringify(queries), "",
    p.verify, ...(partial ? [p.partial] : []),
    p.evidence, lines.length ? lines.join("\n\n") : p.noEvidence, "",
    final ? p.finalRound : p.moreAllowed,
  ].join("\n");
}

// ---------------- 查证据 ----------------

const clip = (value: string, limit: number) => {
  const points = Array.from(value);
  return points.length > limit ? points.slice(0, limit).join("") + "…" : value;
};
const whitespace = new RegExp(lineWhitespace, "g");
const oneLine = (value: string) => value.replace(whitespace, " ").trim();

/** 命中片段前后各补一些原文，让模型读得到整句。 */
function quoteAround(body: string, snippet: string | undefined) {
  const flat = oneLine(body);
  const core = snippet ? oneLine(snippet).replace(/^…|…$/g, "") : "";
  const at = core ? flat.indexOf(core) : -1;
  const points = Array.from(flat);
  if (points.length <= QUOTE_CHARS) return flat;
  if (at < 0) return clip(flat, QUOTE_CHARS);
  const startPoint = Array.from(flat.slice(0, at)).length;
  const start = Math.max(0, Math.min(startPoint - 80, points.length - QUOTE_CHARS));
  return (start > 0 ? "…" : "") + points.slice(start, start + QUOTE_CHARS).join("") + (start + QUOTE_CHARS < points.length ? "…" : "");
}

function validDay(value: string | null) {
  return value !== null && localDayStart(value) !== null ? value : null;
}

function normalizeQueries(raw: AskQuery[], scope?: AskScope): AskQuery[] {
  const seen = new Set<string>(), queries: AskQuery[] = [];
  for (const query of raw.slice(0, MAX_QUERIES)) {
    const keywords = oneLine(query.keywords ?? "").slice(0, 120);
    let from = validDay(query.from), to = validDay(query.to);
    if (from && to && from > to) [from, to] = [to, from];
    const source = query.source && ASK_SOURCES.includes(query.source) ? query.source : null;
    if (scope && (query.from && !from || query.to && !to || query.source && !source)) continue;
    if (!keywords && !from && !to && !source && !scope?.from && !scope?.source && !scope?.marked_only) continue;
    const scoped = applyAskScope({ keywords, from, to, source }, scope);
    if (!scoped) continue;
    const key = JSON.stringify([keywords.toLowerCase(), scoped.from, scoped.to, scoped.source]);
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(scoped);
  }
  return queries;
}

class EvidenceSet {
  readonly items: AskEvidence[] = [];
  readonly quoteOnly = new Set<AskEvidence>();
  partial = false;
  private readonly reads: AgentReads;
  private readonly store: DistillStore;
  constructor(private readonly hub: HubDB, private readonly scope?: AskScope, private readonly accepts?: ReturnType<typeof scopedPassage>) {
    this.reads = new AgentReads(hub);
    this.store = new DistillStore(hub);
  }

  /** Different passages in the same version can contain different decisions. */
  private append(item: Omit<AskEvidence, "n">, quoteOnly = false): boolean {
    const existing = this.items.find(old => old.version_id === item.version_id && old.quote === item.quote);
    if (existing) {
      if (!quoteOnly) this.quoteOnly.delete(existing);
      return false;
    }
    const added = { ...item, n: this.items.length + 1 };
    if (quoteOnly) this.quoteOnly.add(added);
    this.items.push(added);
    if (item.quote.startsWith("…") || item.quote.endsWith("…")) this.partial = true;
    return true;
  }

  /** Keep all first-round evidence unless new passages actually need the space. */
  finishRound(more: AskQuery[] = [], strict?: AskQuery, priority?: ReturnType<typeof topicPriority>,
    retry?: ReturnType<typeof retryShortName>) {
    const previous = this.items.length;
    const groups = more.map(query => {
      const start = this.items.length;
      const rank = priority?.name === query.keywords ? priority.score : undefined;
      if (retry?.query === query) {
        this.supplementDay(query, retry.name, retry.matches, retry.approximate);
      } else {
        this.search(query, query === strict, rank ? 2 * PER_QUERY : PER_QUERY);
      }
      if (rank) this.chooseTopicExcerpt(start, rank);
      return this.items.slice(start);
    });
    if (this.items.length <= MAX_EVIDENCE) return;
    this.partial = true;
    const added = this.items.length - previous;
    const keep = Math.min(previous, MAX_EVIDENCE - Math.min(added, PER_QUERY));
    // Interleave follow-ups so the first full query cannot crowd out the other three.
    this.items.length = Math.min(keep, MAX_EVIDENCE);
    for (let i = 0; i < PER_QUERY; i++) for (const group of groups) {
      if (this.items.length === MAX_EVIDENCE) return;
      const item = group[i];
      if (item) {
        // Only newly fetched passages move. Keep their match provenance.
        item.n = this.items.length + 1;
        this.items.push(item);
      }
    }
  }

  // A bare topic can match many newer, unrelated notes. Keep the newest
  // five and let one older, closer match displace only the final slot.
  private chooseTopicExcerpt(start: number, score: (item: AskEvidence) => number) {
    if (this.items.length - start <= PER_QUERY) return;
    this.partial = true;
    const rest = this.items.splice(start + PER_QUERY - 1);
    let selected = rest[0]!, best = score(selected);
    for (const item of rest.slice(1)) {
      const rank = score(item);
      if (rank > best) { selected = item; best = rank; }
    }
    selected.n = this.items.length + 1;
    this.items.push(selected);
    if (selected !== rest[0]) this.quoteOnly.add(selected);
  }

  /** 私密、已退出整理的不进证据；屏幕和网页只给标题（正文不进整理）。 */
  private add(versionId: string, snippet: string | undefined, activity?: string,
    currentExcerpt?: ReturnType<typeof recordSearchExcerpt>, quoteOnly = false) {
    const ref = versionReferences(this.hub.db, [versionId]).get(versionId);
    if (!ref || ref.private || excludedDistillRoot(this.hub, ref.record_id)) return;
    const record = this.hub.effective(ref.record_id);
    if (!record || record.sensitivity === "private") return;
    const root = record.id === ref.record_id ? record : this.hub.stored(ref.record_id);
    if (!root) return;
    const excerpt = record.id === versionId ? snippet : currentExcerpt?.(record.title, record.body);
    const quote = SKELETON_SOURCES.has(root.source) ? "" : quoteAround(record.body, excerpt);
    if (this.accepts && !this.accepts(quote, quoteOnly)) return;
    this.append({
      id: `v:${record.id}`, record_id: root.id, version_id: record.id,
      title: clip(oneLine(record.title), 120), source: root.source, t_start: root.t_start,
      quote, ...(activity ? { activity: clip(oneLine(activity), 120) } : {}),
    }, quoteOnly);
  }

  /** The name alone may also occur in an unrelated note. Only use a
   * matching heading and only as a quotation. Looking it up must not
   * upgrade a preceding approximate match to an exact one. */
  supplementDay(query: AskQuery, name = query.keywords, matches?: (body: string) => boolean, allowApproximate = false) {
    if (!query.keywords) return this.search(query);
    const named = new EvidenceSet(this.hub, this.scope, this.accepts);
    named.search(query, !allowApproximate);
    this.partial ||= named.partial;
    for (const item of named.items) {
      const quote = content(item), title = heading.exec(quote);
      if (title && title[1]?.trim() === name && (!matches || matches(quote.slice(title[0].length).trimStart()))) this.append(item, true);
    }
  }

  search(query: AskQuery, strictOnly = false, limit = PER_QUERY) {
    if (this.scope?.marked_only) {
      const { added, partial } = markedEvidence(this.hub, query, this.items);
      this.items.push(...added);
      this.partial ||= partial;
      return;
    }
    const params = new URLSearchParams({ limit: String(PER_QUERY) });
    if (query.keywords) params.set("q", query.keywords);
    if (query.from) params.set("from", query.from);
    if (query.to) params.set("to", query.to);
    if (query.source) params.set("source", query.source);
    let excerpt: ReturnType<typeof recordSearchExcerpt> | undefined;
    const currentExcerpt: ReturnType<typeof recordSearchExcerpt> = (title, body) =>
      (excerpt ??= recordSearchExcerpt(this.hub, query.keywords.split(/\s+/u).filter(Boolean)))(title, body);
    const before = this.items.length;
    // Private, withdrawn, duplicate and summary results do not spend the evidence budget.
    for (let page = 0; page < contract.rules.maxLookupPages; page++) {
      let value: Record<string, any>;
      try { value = this.reads.askRead("search", params).value; }
      catch (error) { if (error instanceof InputError) { this.partial = true; return; } throw error; }
      const approximate = strictOnly ? [] : value.approximate_records ?? [];
      if (approximate.length) this.partial = true;
      const hits = [...(value.records ?? []), ...approximate] as { id: string; snippet?: string }[];
      for (const hit of hits) {
        if (this.items.length - before >= limit) { this.partial = true; return; }
        const version = /^v:([0-9A-HJKMNP-TV-Z]{26})$/.exec(hit.id)?.[1];
        if (version) this.add(version, hit.snippet, undefined, currentExcerpt, approximate.includes(hit));
      }
      if (!value.next_cursor) return;
      if (this.items.length - before >= limit) break;
      params.set("cursor", value.next_cursor);
    }
    this.partial = true;
  }

  /** 涉及日期时按时间线的活动段取证：每段挑一条主体原文（没有主体原文时取骨架标题）。 */
  timeline(range: { from: string; to: string }) {
    const params = new URLSearchParams({ from: range.from, to: range.to, limit: String(PER_DAY_SEGMENTS * MAX_TIMELINE_DAYS) });
    let value: Record<string, any>;
    try { value = this.reads.askRead("timeline", params).value; }
    catch (error) { if (error instanceof InputError) return; throw error; }
    if (value.next_cursor || value.days?.length) this.partial = true; // One representative per activity is a sample.
    for (const dayItem of (value.days ?? []).slice(0, MAX_TIMELINE_DAYS) as { date: string; segments: { id: string; title: string }[] }[]) {
      const view = this.store.dayView(dayItem.date, { historicalDrafts: true });
      const items = [...(view?.detail?.items ?? []), ...(view?.drafts ?? [])] as { id: string; record_ids?: string[] }[];
      for (const segment of dayItem.segments.slice(0, PER_DAY_SEGMENTS)) {
        const id = /^seg:\d{4}-\d{2}-\d{2}:(.+)$/.exec(segment.id)?.[1];
        const members = items.find(item => item.id === id)?.record_ids ?? [];
        const effective = members.map(member => this.hub.effective(member)).filter(record => record !== null);
        const pick = effective.find(record => !SKELETON_SOURCES.has(record.source) && record.sensitivity !== "private") ?? effective[0];
        if (pick) this.add(pick.id, undefined, segment.title);
      }
    }
  }
}

const guard = (name: keyof typeof contract.rules.guards) => new RegExp(contract.rules.guards[name], "iu");
const speechMarker = new RegExp(contract.rules.guards.speechMarker, "giu");
const calendar = new RegExp(contract.rules.guards.calendar, "giu");
const quantityQuestion = guard("quantityQuestion"), quantity = guard("quantity");
const counts = guard("count"), whole = guard("whole"), change = guard("change"), negative = guard("negative");
const sensitive = guard("sensitive"), intro = guard("intro"), trailing = guard("trailing");
const topic = guard("topic"), compound = guard("compound"), protectedCompound = guard("protectedCompound");

/** Use one spare lookup for a model-expanded compound, never for a user-supplied phrase.
 * Keep the subject and all other terms. Queries here already carry the intersected scope. */
function shorterLookup(question: string, queries: AskQuery[]): AskQuery | undefined {
  const first = queries[0];
  if (!first || queries.some(q => q.source !== first.source || q.from !== first.from || q.to !== first.to)) return;
  for (const query of queries) {
    const words = query.keywords.split(" ");
    if (words.length < 2 || words.length > 3 || !words.some(w => topic.test(w) && question.includes(w))) continue;
    for (const [i, word] of words.entries()) {
      if (!compound.test(word) || question.includes(word) || protectedCompound.test(word)) continue;
      const prefix = word.slice(0, 2), suffix = word.slice(2);
      const short = question.includes(suffix) && !question.includes(prefix) ? suffix : prefix;
      if (words.some((w, j) => j !== i && w.includes(short))) continue;
      const keywords = words.with(i, short).join(" ");
      if (!queries.some(q => q.keywords === keywords)) return { ...query, keywords };
    }
  }
}

const pair = guard("pair"), proposal = guard("proposal"), decision = guard("decision"), heading = guard("heading");
const namedTopic = guard("namedTopic");
const decisions = new RegExp(contract.rules.guards.decision, "giu");
const clause = guard("clause"), all = guard("all"), recordScope = guard("recordScope"), generic = guard("generic");
const valueClause = guard("valueClause"), valuePrefix = guard("valuePrefix");
const direction = new RegExp(contract.rules.guards.direction, "giu");
const wordPattern = new RegExp(contract.rules.guards.contentWord, "gu");
const textWords = (text: string) => Array.from(text.matchAll(wordPattern), hit => hit[1]!);
const shortValue = guard("shortValue"), bareValue = guard("bareValue"), asksReason = guard("asksReason");
const preliminary = (item: AskEvidence) => proposal.test(item.quote) && !decision.test(item.quote);
const content = (item: AskEvidence) => item.quote.replace(speechMarker, "").trim().toLowerCase();

function subjectTerms(keywords: string[]) {
  return keywords.filter(word => word.length >= 2 && !generic.test(word) && !change.test(word) && !proposal.test(word));
}

// A weekday can qualify an existing subject. Keep it in the actual
// search and the evidence checks, but don't let it trigger a topic scan.
const dayQualifier = /^(?:[上下本这]?(?:周|星期|礼拜)[一二三四五六日天末]?|[昨今明后前]天|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|today|yesterday|tomorrow)$/u;

function namedHeading(text: string) {
  const name = heading.exec(text)?.[1]?.trim();
  return name && namedTopic.test(name) && !generic.test(name) ? name : undefined;
}

function selectedHeading(input: AskInput, queries: AskQuery[]) {
  const first = queries[0], scope = input.scope;
  if (!scope?.from || !scope.to || !scope.source || scope.marked_only || !first?.from || !first.to ||
      !queries.every(q => q.source === first.source && q.from === first.from && q.to === first.to)) return;
  const question = input.question.toLowerCase(), name = namedHeading(question);
  if (!name || !topic.test(name)) return;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: scope.time_zone });
  if (day.format(Date.parse(first.from)) !== day.format(Date.parse(first.to))) return;
  return name;
}

const deviceFault = /故障|报错|出错|失灵|异常|卡住|死机|坏了/;
function shortDevice(term: string) {
  if (!/^[\u3400-\u9fff]{4}[机柜灯器]$/u.test(term) || protectedCompound.test(term) ||
      /[新旧版]|升级|降级|替换|维修|备用/.test(term.slice(2))) return;
  return term.slice(0, 2) + term.slice(-1);
}

/** A model can also find a misleading abbreviation through a *strict*
 * query for the heading or an action. Drop only an unambiguous collision
 * at the start of the named passage. A separate mention stays eligible. */
function scopedPassage(input: AskInput, queries: AskQuery[]) {
  const name = selectedHeading(input, queries);
  if (!name) return;
  const detail = input.question.slice(heading.exec(input.question)![0].length).trimStart();
  const device = deviceFault.test(detail) && shortDevice(detail.slice(0, 5));
  const noun = device ? { term: detail.slice(0, 5), short: device } :
    [detail.slice(0, 5), detail.slice(0, 4)].map(term => ({ term, short: abbreviatedDocument(name, term) }))
      .find(item => item.short);
  return (quote: string, approximate: boolean) => {
    const text = quote.replace(speechMarker, "").trim().toLowerCase();
    const title = namedHeading(text);
    if (!title) return true;
    const body = text.slice(heading.exec(text)![0].length).trimStart();
    if (title !== name) return !approximate || namedHeading(body) !== name;
    if (!noun?.short || !body.startsWith(noun.short) || body.includes(noun.term) ||
        device && body.includes(noun.term.slice(2))) return true;
    const short = noun.short;
    return body.split(short).slice(1).some(rest => {
      const longer = /^(?:机房|机票|机场|机器人|器材|证件[袋包夹套]|单价|表演|卡通|码头)/u.exec(short.slice(-1) + rest);
      return !longer || detail.includes(longer[0]);
    });
  };
}

/** A third term prevents a lookup by short name. A failed topic/qualifier
 * pair rules out an exact hit for its stricter expansion. Reuse only that
 * slot, without dropping a word supplied by the user. */
function retryShortName(input: AskInput, prior: AskQuery[], more: AskQuery[]) {
  const name = selectedHeading(input, [...prior, ...more]);
  if (!name) return;
  const seen = new Set(prior.map(q => q.keywords));
  for (const [i, query] of more.entries()) {
    const [topic, term, hint, extra] = query.keywords.split(" ");
    if (topic !== name || !term || !hint || extra || !input.question.slice(name.length).includes(term) ||
        !pair.test(hint) || input.question.includes(hint) || protectedCompound.test(hint) || change.test(hint) ||
        !seen.has(name + " " + hint)) continue;
    const short = abbreviatedDocument(name, term);
    let keywords = name + " " + term;
    let matches: (body: string) => boolean;
    if (short) {
      matches = body => body.startsWith(term) || body.startsWith(short);
    } else {
      // A device may be referred to by its short name. Require a separate
      // failed lookup of its function, and a fault on both sides.
      const key = shortDevice(term);
      if (!key || !deviceFault.test(input.question) || !seen.has(name + " " + term.slice(2))) continue;
      keywords = name + " " + key;
      matches = body => body.startsWith(key) && body.slice(key.length).search(deviceFault) === 0;
    }
    if (seen.has(keywords) || more.some(q => q.keywords === keywords)) continue;
    const retry = { ...query, keywords };
    more[i] = retry;
    return { name, query: retry, matches, approximate: !!short };
  }
}

/** Compare complete words on both sides. Scattered characters in unrelated
 * compounds (接驳 vs 驳船) must not displace a newer quote. Even an exact
 * word match here is only a ranking hint, never proof for an answer. */
function topicPriority(input: AskInput, queries: AskQuery[], more: AskQuery[]) {
  const name = selectedHeading(input, queries);
  if (!name || !more.some(q => q.keywords === name)) return;
  const words = subjectTerms(queries.flatMap(q => q.keywords.split(" ")))
    .filter(word => !name.includes(word) && !dayQualifier.test(word) && !protectedCompound.test(word));
  const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
  const tokens = (s: string) => Array.from(segmenter.segment(s), part => part.segment)
    .filter(word => /^[\u3400-\u9fff]+$/u.test(word));
  const subjects = new Set(words.flatMap(tokens));
  if (!subjects.size) return;
  return { name, score(item: AskEvidence) {
    const text = content(item), title = heading.exec(text);
    if (title?.[1]?.trim() !== name || preliminary(item)) return 0;
    const body = text.slice(title[0].length).replaceAll(name, " ");
    return tokens(body).reduce((best, word) => subjects.has(word) ? Math.max(best, word.length) : best, 0);
  } };
}

/** A compound may have independent wording in the follow-up, e.g. 图书寄存
 * and 图书 保管. Only try the remaining word after both rounds returned
 * nothing. Restrict it to an explicit topic and one selected day and source. */
function scopedTermLookup(input: AskInput, queries: AskQuery[]) {
  const name = selectedHeading(input, queries);
  if (!name) return;
  const first = queries[0]!, question = input.question.toLowerCase();
  const words = queries.map(q => q.keywords.split(" "));
  const terms = new Set(words.flat());
  const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
  for (const [title, word, extra] of words) {
    if (title !== name || !word || extra || !question.slice(name.length).includes(word) || protectedCompound.test(word)) continue;
    const head = word.slice(0, 2), tail = word.slice(2);
    let key: string;
    if (compound.test(word) && terms.has(head) !== terms.has(tail) && segmenter.segment(word).containing(2)?.index === 2) {
      key = terms.has(head) ? tail : head;
    } else if (pair.test(head) && (tail === "室" || tail === "间") && terms.has(head + (tail === "室" ? "间" : "室"))) {
      key = head;
    } else continue;
    if (name.includes(key) || generic.test(key) || dayQualifier.test(key)) continue;
    const keywords = name + " " + key;
    if (queries.some(q => q.keywords === keywords)) continue;
    // A hit in the note title or a longer noun (寄存器, 管理处) is not the
    // requested action. Require a leading clause, or a second independently
    // suggested word next to it. The passage is still only a possible match.
    const matches = (body: string) => {
      if (!body.startsWith(key)) return false;
      const rest = body.slice(key.length);
      if (/^(?:[\s，,：:。]|[由在是要需已请先再可须将应仅只按]|会[在由]|交[给由]|不得|暂不|不再|暂停|改为)/u.test(rest)) return true;
      if ((quantityQuestion.test(question) || question.includes("多少")) && rest.search(quantity) === 0) return true;
      return words.some(group => group.some(term => term !== name && term !== word &&
        compound.test(term) && !protectedCompound.test(term) && rest.startsWith(term.slice(2))));
    };
    return { query: { ...first, keywords }, name, matches };
  }
}

/** Prefer the named topic to the whole day when a specific item is missing.
 * With no exact evidence the user must have supplied the heading explicitly. */
function scopedDayLookup(input: AskInput, scoped: AskQuery, queries: AskQuery[], evidence: EvidenceSet): AskQuery | null {
  if (queries.length < 2 || !scoped.from || !scoped.to ||
      !queries.every(q => q.from === scoped.from && q.to === scoped.to && q.source === scoped.source && q.keywords)) return scoped;
  const question = input.question.replace(calendar, " ").toLowerCase();
  if (whole.test(question) || /其他|其它|另[外有]|还有|\b(?:else|other|overview|recap)\b/u.test(question)) return scoped;
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: input.scope?.time_zone });
  if (day.format(Date.parse(scoped.from)) !== day.format(Date.parse(scoped.to))) return scoped;
  const groups = queries.map(q => q.keywords.toLowerCase().split(" "));
  const exact = evidence.items.filter(item => !evidence.quoteOnly.has(item)).map(content);
  for (const text of exact.length ? exact : [question]) {
    const name = namedHeading(text);
    if (!name || !question.includes(name) || !groups.every(words => words.length >= 2 && words.includes(name))) continue;
    const request = question.replaceAll(name, " ");
    const missing = groups.some(words => words.some(word => word.length >= 2 && request.includes(word) &&
      !generic.test(word) && !dayQualifier.test(word) && !exact.some(quote => quote.includes(name) && quote.includes(word))));
    if (!exact.length && !missing) continue;
    return missing && queries.length < MAX_QUERIES ? { ...scoped, keywords: name } : null;
  }
  return scoped;
}

// A two-character term coined by the planner can be separated in the question
// and final wording. Keep both characters in order and require the same heading.
function separated(word: string, text: string) {
  if (!pair.test(word) || protectedCompound.test(word) || generic.test(word)) return false;
  const i = text.indexOf(word[0]);
  return i >= 0 && text.slice(i + 1, i + 10).includes(word[1]);
}

/** A topic heading can match every item on the same project. Require a term in the
 * passages themselves, tied to the question or the claim, even within one version. */
function sameMatter(old: AskEvidence, other: AskEvidence, keywords: string[], wording: string) {
  const a = content(old), b = content(other);
  const prefix = heading.exec(a);
  if (prefix && keywords.includes(prefix[1]) && !b.includes(prefix[1])) return false;
  const offset = prefix && b.startsWith(prefix[0]) ? prefix[0].length : 0;
  const left = a.slice(offset), right = b.slice(offset);
  return keywords.some(word => {
    if (offset && left.includes(word) && separated(word, wording) && separated(word, right)) return true;
    if (!wording.includes(word) || !left.includes(word) || !right.includes(word)) return false;
    // Even without punctuation a repeated project prefix alone is ambiguous.
    if (!offset && a.startsWith(word) && b.startsWith(word)) {
      const next = a.slice(word.length, word.length + 2);
      return [a, b].some(value => {
        const tail = value.slice(word.length).trim();
        const at = change.exec(tail)?.index;
        return decision.exec(tail)?.index === 0 || at === 0 || (at !== undefined && /^已(?:经)?$/.test(tail.slice(0, at)));
      }) || next.trim().length === 2 && b.slice(word.length).startsWith(next);
    }
    return true;
  });
}

/** A draft often names the matter with a compound whose second half the final wording
 * changes (记录 → 日志). Keep the half the question does not already supply. */
function draftTerm(words: string[], question: string) {
  for (const word of words) {
    if (!compound.test(word) || question.includes(word) || protectedCompound.test(word)) continue;
    const prefix = word.slice(0, 2), suffix = word.slice(2);
    const half = question.includes(prefix) && !question.includes(suffix) ? suffix : prefix;
    if (!generic.test(half)) return half;
  }
}

/** “全部” copied with its neighbours from a cited passage describes that passage, not search coverage. */
function quotedWhole(part: string, refs: AskEvidence[]) {
  const match = whole.exec(part);
  if (!match) return false;
  const end = match.index + match[0].length;
  const before = part.slice(Math.max(0, match.index - 2), end), after = part.slice(match.index, end + 2);
  return refs.some(ref => ref.quote.includes(before) && ref.quote.includes(after));
}

/** A total word such as “合计” copied with a neighbor from the cited quote is the source's
 *  wording, not a count of records. Every such word in the line must be copied. */
function copiedCount(text: string, refs: AskEvidence[]) {
  const found = [...text.matchAll(new RegExp(counts.source, counts.flags.replace("g", "") + "g"))];
  const quotes = refs.map(ref => ref.quote.toLowerCase());
  return found.length > 0 && found.every(match => {
    const end = match.index + match[0].length;
    return [text.slice(Math.max(0, match.index - 2), end), text.slice(match.index, end + 2)]
      .filter(context => context.length > match[0].length)
      .some(context => quotes.some(quote => quote.includes(context.toLowerCase())));
  });
}

/** Spend one spare slot in the second round. Drop draft-specific words, retaining
 * the subject from the question. Never reparse already intersected timestamps. */
function decisionLookup(input: AskInput, queries: AskQuery[], evidence: AskEvidence[], cited: number[]): AskQuery | undefined {
  const refs = cited.length ? evidence.filter(item => cited.includes(item.n)) : evidence;
  if (!refs.length) return;
  // A settled date may have changed. Keep all subject terms and the original
  // filters, even if the model cited an older statement rather than a draft.
  for (const query of queries) {
    const terms = query.keywords.split(" ");
    const keep = terms.filter(term => !/^(日期|date)$/i.test(term));
    if (keep.length === terms.length || !subjectTerms(keep).some(term => input.question.toLowerCase().includes(term.toLowerCase()))) continue;
    if (!refs.some(ref => terms.every(term => content(ref).includes(term.toLowerCase())))) continue;
    const keywords = keep.join(" ");
    if (!queries.some(old => old.keywords.toLowerCase() === keywords.toLowerCase() &&
      old.from === query.from && old.to === query.to && old.source === query.source)) return { ...query, keywords };
  }
  if (!refs.every(preliminary)) return;
  const question = input.question.toLowerCase(), draft = content(refs[0]);
  const title = heading.exec(draft)?.[1];
  const project = title && !proposal.test(title) ? title : "";
  const tried = (words: string) => queries.some(q => q.keywords.toLowerCase() === words.toLowerCase());
  let fallback: AskQuery | undefined;
  for (const query of queries) {
    const words = query.keywords.split(" ").filter(word => word && draft.includes(word.toLowerCase()) && !proposal.test(word));
    if (!words.length) continue;
    const shared = words.filter(word => (question.includes(word.toLowerCase()) || project.includes(word.toLowerCase())) && !generic.test(word));
    const subject = shared.find(word => title?.includes(word.toLowerCase()) && word.length >= 2);
    const split = words.find(word => !question.includes(word) && separated(word, question) && !title?.includes(word));
    if (subject && split) {
      const keywords = [subject, ...split].join(" ");
      if (!tried(keywords) && keywords.length <= contract.querySchema.properties.keywords.maxLength) return { ...query, keywords };
    }
    let keywords = (shared.length ? shared : words).join(" ");
    const headingOnly = project.includes(keywords.toLowerCase());
    const term = headingOnly ? draftTerm(words, question) : undefined;
    if (term && !tried(keywords + " " + term) && (keywords + " " + term).length <= contract.querySchema.properties.keywords.maxLength) {
      return { ...query, keywords: keywords + " " + term };
    }
    if (headingOnly || tried(keywords)) keywords += " " + PROMPTS[input.language].decisionKeyword;
    if (keywords.length > contract.querySchema.properties.keywords.maxLength || tried(keywords)) continue;
    if (!headingOnly) return { ...query, keywords };
    fallback ??= { ...query, keywords };
  }
  return fallback;
}

/** A partial status can name the subject more precisely than the question.
 * Try that exact name in the requested follow-up, keeping the query's filters.
 * With no spare slot only replace a lookup that repeats the known wording. */
function progressLookup(question: string, queries: AskQuery[], evidence: AskEvidence[], more: AskQuery[]) {
  if (!all.test(question) || !whole.test(question) || evidence.length !== 1 || !more.length) return;
  const quote = content(evidence[0]);
  const subjects = subjectTerms(queries.flatMap(query => query.keywords.split(" "))).filter(word => question.includes(word));
  for (const [i, query] of more.entries()) {
    const [name, ...rest] = query.keywords.split(" ");
    if (!rest.length || !topic.test(name) || !quote.startsWith(name) ||
        !subjects.some(word => name.length >= word.length + 2 && name.endsWith(word))) continue;
    if ([...queries, ...more].some(q => q.keywords === name)) continue;
    const exact = { ...query, keywords: name };
    if (more.length < MAX_QUERIES) more.push(exact);
    // A batch number or person's name in that same sentence may still be decisive.
    else if (rest.every(word => change.exec(word)?.[0] === word && quote.includes(word) && !question.includes(word))) more[i] = exact;
    else continue;
    return exact;
  }
}

function states(quote: string, claim: string) {
  const source = quote.replace(trailing, ""), text = claim.replace(trailing, "");
  if (!text || !source.endsWith(text)) return false;
  if (source === text) return true;
  const prefix = source.slice(0, -text.length);
  return intro.test(prefix) && !negative.test(prefix) && !proposal.test(prefix);
}

/** Check short values, not the surrounding paraphrase. Only this line's
 * citations count. A letter choice must be a whole word even next to Han. */
function unsupportedValue(claim: string, quotes: string[], question: string) {
  // A direction can be embedded in a long instruction. If the cited passage
  // names several places, keep the original wording so their roles cannot swap.
  const places = claim.match(direction);
  if (places) {
    const cited = new Set(quotes.flatMap(text => text.match(direction) ?? []));
    if (cited.size !== 1 || places.some(place => !cited.has(place))) return true;
  }
  const split = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[「」『』“”"‘’']/gu, "")
    .split(valueClause).map(part => part.trim()).filter(Boolean);
  const words = (s: string) => s.replace(/[a-z]+/gu, " $& ").replace(/ +/gu, " ");
  const parts = split(claim), sources = quotes.flatMap(split).map(words);
  return parts.some(part => {
    const prefix = valuePrefix.exec(part);
    const value = prefix ? part.slice(prefix[0].length).replace(/的$/u, "") : part;
    const check = prefix ? shortValue.test(value) : parts.length === 1 && !asksReason.test(question) && bareValue.test(value);
    if (!check) return false;
    const key = words(value);
    // If a field was copied, a value attached to another field is not enough.
    const sameField = prefix && prefix[1].trim().length >= 2 ? sources.filter(source => source.includes(words(prefix[0]))) : [];
    return !(sameField.length ? sameField : sources).some(source => {
      if (source.includes(key)) return true;
      // A place and an action can switch order. Don't stitch a name out of
      // individual characters or pieces taken from different passages.
      if (topic.test(value)) for (let i = 2; i <= value.length - 2; i++) {
        if (source.includes(value.slice(0, i)) && source.includes(value.slice(i))) return true;
      }
      return false;
    });
  });
}

/** Bound risky claims to the actual wording. This is a conservative guard, not semantic verification. */
export function checkAskAnswer(
  raw: AnswerOutput["sentences"], evidence: AskEvidence[], queries: AskQuery[],
  input: Pick<AskInput, "question" | "language"> = { question: "", language: "zh" }, partial = false,
  quoteOnlyThrough = 0, quoteOnly?: ReadonlySet<AskEvidence>,
): Exclude<AskResult, { status: "error" }> {
  const known = new Map(evidence.map(item => [item.n, item]));
  const lines = (raw ?? []).flatMap(sentence => {
    const cites = [...new Set((sentence.cites ?? []).filter(n => known.has(n)))].slice(0, MAX_CITATIONS);
    const text = oneLine(sentence.text ?? "");
    return cites.length && text ? [{ text, cites }] : [];
  });
  const p = PROMPTS[input.language];
  const question = input.question.replace(calendar, " ");
  const lowerQuestion = question.toLowerCase();
  const questionWords = textWords(lowerQuestion);
  const sentences: AnswerOutput["sentences"] = [];
  const quoted = new Set<number>();
  const termGroups = queries.map(query => subjectTerms(query.keywords.toLowerCase().split(" ")));
  const keywords = termGroups.flat();
  // Never repair invalid citations. On abstention, quote a sole draft only when
  // a subject in the question occurs outside the common topic heading.
  if (!raw?.length && evidence.length === 1 && preliminary(evidence[0])) {
    const draft = content(evidence[0]);
    const title = heading.exec(draft)?.[1];
    const body = title && keywords.includes(title) ? draft.slice(title.length + 1) : draft;
    if (keywords.some(word => body.includes(word) && input.question.toLowerCase().includes(word))) {
      lines.push({ text: evidence[0].quote, cites: [evidence[0].n] });
    }
  }
  // A topic-only lookup can return the right heading and a different item.
  // Keep possible paraphrases inspectable without vouching for their relevance.
  const names = [...new Set(queries.map(q => q.keywords.toLowerCase()).filter(word =>
    namedTopic.test(word) && keywords.includes(word) && lowerQuestion.includes(word)))];
  const requested = namedHeading(lowerQuestion) ?? (names.length === 1 ? names[0] : undefined);
  function headerOnly(item: AskEvidence, claim: string) {
    const quote = content(item), source = heading.exec(quote);
    if (!source || states(quote, claim)) return false;
    const title = requested ?? namedHeading(quote);
    if (!title || !keywords.includes(title) || !lowerQuestion.includes(title) ||
        !keywords.some(term => !title.includes(term) && lowerQuestion.includes(term))) return false;
    const body = quote.slice(source[0].length).replaceAll(title, " ");
    if (states(body, claim)) return false;
    // A rewrite can name a synonym, but a context word from one rewrite cannot stand in for the whole item.
    if (termGroups.some(group => {
      const detail = group.filter(term => !title.includes(term));
      return detail.length > 0 && detail.every(term => body.includes(term));
    })) return false;
    const words = new Set(textWords(body));
    const details = textWords(claim.replace(decisions, " "));
    return ![...questionWords, ...details].some(word => (word.length >= 4 || !/^[a-z]/.test(word)) &&
      !title.includes(word) && !generic.test(word) && words.has(word));
  }
  const onlyDrafts = lines.every(line => line.cites.every(n => preliminary(known.get(n)!)));
  for (const line of lines) {
    const refs = line.cites.map(n => known.get(n)!);
    const uncertain = refs.filter(item => headerOnly(item, line.text.toLowerCase()));
    const wording = (input.question + " " + line.text).toLowerCase();
    const related = (item: AskEvidence) => refs.some(old => sameMatter(old, item, keywords, wording));
    const newer = evidence.filter(item => !line.cites.includes(item.n) && refs.some(old =>
      (change.test(item.quote) || preliminary(old) && decision.test(item.quote)) &&
      (item.version_id === old.version_id || Date.parse(item.t_start) > Date.parse(old.t_start)) &&
      sameMatter(old, item, keywords, wording)))
      .sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start))[0];

    // A copied instruction such as “辣椒全部去掉” does not quantify the search.
    // Require the whole clause, not just the word “全部”. Extremes still need coverage.
    const text = line.text.replace(calendar, " ");
    const direct = refs.length === 1 && states(refs[0].quote, line.text);
    const aggregate = counts.test(question) || !direct && counts.test(text) && !copiedCount(text, refs);
    const total = aggregate || quantityQuestion.test(question) || !direct && quantityQuestion.test(text);
    const extremes = whole.test(question) || text.split(clause).some(part =>
      whole.test(part) && (recordScope.test(part) || whole.test(part.replace(all, "")) ||
        !quotedWhole(part.trim(), refs)));
    const singleDecision = evidence.length === 1 || decision.test(refs[0].quote) && !preliminary(refs[0]) &&
      evidence.every(item => item === refs[0] || preliminary(item) && Date.parse(item.t_start) < Date.parse(refs[0].t_start) && related(item));
    const amount = direct && ((!aggregate && singleDecision) || counts.test(refs[0].quote)) &&
      quantity.test(line.text.replace(speechMarker, "").replace(calendar, " "));
    // A sample cannot establish an aggregate. Keep an explicit amendment visible
    // for an ordinary quantity question without inferring a total from either row.
    const warnCount = total && (partial || !amount) && (aggregate || !newer && !onlyDrafts);
    function showQuote(item: AskEvidence) {
      if (quoted.has(item.n)) return;
      quoted.add(item.n);
      const quote = item.quote ? p.quoted.replace("{quote}", () => item.quote) : p.uncertain;
      const prefix = uncertain.includes(item) ? p.relevance :
        onlyDrafts && (!newer || preliminary(newer)) && quoted.size === 1 ? p.preliminary : "";
      sentences.push({ text: prefix + quote, cites: [item.n] });
    }
    if (warnCount || partial && extremes) {
      // Each related row counts toward a total; for a single amount list only rows that state one.
      const amountOnly = warnCount && !aggregate;
      const matches = evidence.filter(item => refs.some(old => old.record_id === item.record_id || old.quote === item.quote) ||
        related(item) && (!amountOnly || quantity.test(item.quote.replace(speechMarker, "").replace(calendar, " "))));
      const warning = aggregate ? p.recordCount.replace("{count}", String(new Set(evidence.map(item => item.record_id)).size))
        : partial ? p.incomplete : undefined;
      const addWarning = warning && !sentences.some(s => s.text === warning);
      // Reserve room for the caveat. Quote in evidence order, but cite the affected line first on the caveat.
      const slots = ANSWER_SCHEMA.properties.sentences.maxItems - sentences.length;
      let remaining = Math.min(MAX_CITATIONS, slots - (addWarning ? 1 : 0));
      const shown = new Set([...quoted].map(n => known.get(n)!.quote));
      for (const item of matches) {
        if (remaining <= 0) break;
        if (shown.has(item.quote)) continue;
        shown.add(item.quote);
        showQuote(item);
        remaining--;
      }
      if (addWarning) {
        const cites = [...new Set([...line.cites, ...matches.map(item => item.n)])].slice(0, MAX_CITATIONS);
        sentences.push({ text: warning, cites });
      }
      continue;
    }
    // A planner synonym alone cannot establish what the question referred to.
    const claim = line.text.toLowerCase(), quotes = refs.map(content);
    const rewrittenOnly = question.trim().length > 0 &&
      keywords.some(word => claim.includes(word) && quotes.some(quote => quote.includes(word))) &&
      !questionWords.some(word => claim.includes(word) && quotes.some(quote => quote.includes(word)));
    // Repeating the question or a project name does not ground a longer claim.
    // A short paraphrase may share very little wording, so only check longer additions.
    const details = new Set(textWords(claim).filter(word => (word.length >= 4 || !/^[a-z]/.test(word)) &&
      !lowerQuestion.includes(word)));
    const unrelated = details.size >= 3 && quotes.some(Boolean) &&
      ![...details].some(word => quotes.some(quote => quote.includes(word)));
    // A bare compound copied from the search box may only match in part (录音 vs 录音带).
    const partialTopic = topic.test(question) && claim.includes(question) && !quotes.some(quote => quote.includes(question));
    const risky = partialTopic || rewrittenOnly || unrelated || sensitive.test(input.question) ||
      [line.text, ...refs.map(item => item.quote.replace(speechMarker, ""))]
        .some(value => sensitive.test(value) || negative.test(value) || change.test(value) || proposal.test(value)) ||
      !direct && unsupportedValue(claim, quotes, question);
    if (!newer && !onlyDrafts && !uncertain.length && !refs.some(ref => ref.n <= quoteOnlyThrough || quoteOnly?.has(ref)) && (!risky || direct)) {
      sentences.push(line);
      continue;
    }
    for (const item of newer ? [newer, ...refs] : refs) showQuote(item);
  }
  sentences.splice(ANSWER_SCHEMA.properties.sentences.maxItems);
  if (!sentences.length) return { status: "not_found", queries };
  const cited = new Set(sentences.flatMap(sentence => sentence.cites));
  return { status: "answered", sentences, evidence: evidence.filter(item => cited.has(item.n)), queries };
}

// ---------------- 流程 ----------------

function askLLM(hub: HubDB, deps: AskDeps): LLM {
  if (deps.model) return deps.model;
  const store = new DistillStore(hub);
  return createLLM({
    dataDir: deps.dataDir, mode: deps.mode, journal: new RuntimeLog(hub), ...deps.llm,
    recordUsage: row => store.writeUsage({ ...row, input_tokens: row.input_tokens ?? undefined, output_tokens: row.output_tokens ?? undefined, error: row.error ?? undefined }),
  });
}

/** 只把这次实际交给模型的原始记录记进读取审计，“AI 读过没有”据此回答。 */
function auditEvidence(hub: HubDB, evidence: AskEvidence[], queries: AskQuery[], ok: boolean) {
  if (!evidence.length) return;
  const args = {
    versioned_results: true, record_result_count: evidence.length, query_count: queries.length,
    result_versions: evidence.map(item => {
      const ref = versionReferences(hub.db, [item.version_id]).get(item.version_id);
      return { result_id: item.record_id, version_id: item.version_id, content_hash: ref?.content_hash ?? "" };
    }).filter(item => item.content_hash),
  };
  const ids = [...new Set(evidence.flatMap(item => [item.record_id, item.version_id]))];
  const row: AgentAuditRow = [ulid(), new Date().toISOString(), ASK_TASK, ASK_TASK, JSON.stringify(args), JSON.stringify(ids),
    Buffer.byteLength(JSON.stringify(evidence)), Number(ok)];
  // 数据库忙时交给审计补写队列（和 AI 工具读取同一条路），不让已经给出的回答丢掉。
  try { insertAgentAudit(hub).run(...row); }
  catch (error) {
    try { enqueueAgentAudit(hub, row); }
    catch { logFailure("ask.audit", error); }
  }
}

const READ_BY_SERVICE = new Set<ModelErrorCategory>(["timeout", "server_error", "invalid_json", "schema_mismatch", "content_refused", "unknown"]);
type Call<T> = { ok: true; data: T; call_id?: string } | { ok: false; error: string };

export async function ask(hub: HubDB, body: unknown, deps: AskDeps): Promise<AskResult> {
  const now = deps.now ?? Date.now;
  const input = parseAskInput(body, readGeneral(hub).language);
  // Explicit record statistics do not need a model or a sampled set of quotes.
  const statistics = recordStatistics(hub, input, now());
  if (statistics) return statistics;
  const store = new DistillStore(hub);
  const queries: AskQuery[] = [];
  // 冷却中（含每天用量上限）不调用模型，直接说什么时候能再问。
  const paused = activeCooldown(store, now());
  if (paused) return { status: "error", error: paused.kind, until: paused.until, queries };
  const base = askLLM(hub, deps);
  // 只有真的发给了模型（没被冷却或内容审核缓存挡下）才算读过，审计据此记账。
  const sent: AskEvidence[] = [];
  // 一篇原文只记一次读取，但同一版本的每处重点都能单独撤下。
  const sentMarks = new Set<string>();
  let pending: AskEvidence[] = [], delivered = false;
  const llm = withModelCooldown({ complete: req => {
    delivered = pending.length > 0;
    for (const item of pending) {
      if (item.mark_id) sentMarks.add(item.mark_id);
      if (!sent.some(old => old.version_id === item.version_id)) sent.push(item);
    }
    pending = [];
    return base.complete(req);
  } }, store, now);
  const p = PROMPTS[input.language];
  const used: string[] = [];
  // 服务确实收到了内容（成功，或读过以后才出的错）时审计记为成功；没发出去或被挡在门外的记为失败，不算 AI 读过。
  let reached = false;

  async function call<T>(system: string, prompt: string, schema: object, timeoutMs: number): Promise<Call<T>> {
    const revision = contentRevision(hub);
    const req: LLMRequest = { tier: ASK_TIER, task: ASK_TASK, system: redactString(system).text, prompt: redactString(prompt).text,
      schema, timeoutMs, contentRevision: revision };
    delivered = false;
    const result = await llm.complete<T>(req);
    pending = [];
    if (delivered && (result.ok || READ_BY_SERVICE.has(modelErrorCategory(classifyModelError(result.error))))) reached = true;
    if (revision !== contentRevision(hub) || withdrawnAskMark(hub, sentMarks)) {
      discardedCall(hub, result.call_id);
      return { ok: false, error: "unknown" };
    }
    if (!result.ok) return { ok: false, error: classifyModelError(result.error) };
    if (result.call_id) used.push(result.call_id);
    return { ok: true, data: result.data, call_id: result.call_id };
  }

  try {
    const plan = await call<Plan>(p.planSystem.join("\n"), planPrompt(input, now()), PLAN_SCHEMA, PLAN_TIMEOUT_MS);
    if (!plan.ok) return { status: "error", error: plan.error, queries };
    queries.push(...normalizeQueries(plan.data.queries, input.scope));
    const evidence = new EvidenceSet(hub, input.scope, scopedPassage(input, queries));
    const range = plan.data.date_range && validDay(plan.data.date_range.from) && validDay(plan.data.date_range.to)
      ? { from: plan.data.date_range.from, to: plan.data.date_range.to } : null;
    if (range && range.from > range.to) [range.from, range.to] = [range.to, range.from];
    for (const query of queries) evidence.search(query);
    if (range && !input.scope) evidence.timeline(range);
    else if (range && input.scope && (queries.length || (!input.scope.source && !input.scope.marked_only && !input.scope.from))) {
      // A segment can span several sources or days. Read records in the intersection, never a mixed title.
      const scoped = applyAskScope({ keywords: "", ...range, source: null }, input.scope);
      if (scoped && !queries.some(old => JSON.stringify(old) === JSON.stringify(scoped))) {
        const supplement = scopedDayLookup(input, scoped, queries, evidence);
        if (supplement) {
          queries.push(supplement);
          evidence.supplementDay(supplement);
        }
      }
    }

    evidence.finishRound();
    let recovered = false, quoteOnlyThrough = 0;
    function recoverIfEmpty(usedSlots: number, last = false) {
      if (usedSlots >= MAX_QUERIES || range || evidence.items.length || evidence.partial) return;
      const scoped = last && scopedTermLookup(input, queries);
      if (scoped) {
        queries.push(scoped.query);
        evidence.supplementDay(scoped.query, scoped.name, scoped.matches);
        return;
      }
      if (recovered) return;
      const retry = shorterLookup(input.question, queries);
      if (!retry) return;
      recovered = true;
      queries.push(retry);
      evidence.search(retry, true);
      // Recovery starts with an empty set. Any later exact hits are appended after these rows.
      quoteOnlyThrough = evidence.items.length;
    }
    recoverIfEmpty(queries.length);
    let final = false, answer: Call<AnswerOutput>;
    for (;;) {
      if (!evidence.items.length && final) return { status: "not_found", queries };
      const current = [...evidence.items];
      pending = current;
      answer = await call<AnswerOutput>(p.answerSystem.join("\n"), answerPrompt(hub, input, now(), evidence.items, queries, final, evidence.partial), ANSWER_SCHEMA, ANSWER_TIMEOUT_MS);
      if (!answer.ok) return { status: "error", error: answer.error, queries };
      // 最多补查一轮，然后必须作答。
      if (final) break;
      const more = answer.data.status === "need_more"
        ? normalizeQueries(answer.data.queries ?? [], input.scope).filter(query => !queries.some(old => JSON.stringify(old) === JSON.stringify(query)))
        : [];
      const shortened = !range && !current.length && !evidence.partial ? retryShortName(input, queries, more) : undefined;
      const requested = more.length;
      const retry = more.length < MAX_QUERIES
        ? decisionLookup(input, queries, evidence.items, (answer.data.sentences ?? []).flatMap(line => line.cites)) : undefined;
      if (retry && !more.some(q => JSON.stringify(q) === JSON.stringify(retry))) more.push(retry);
      const strict = retry ?? progressLookup(input.question, queries, evidence.items, more);
      if (!more.length) break;
      final = true;
      queries.push(...more);
      const priority = !range && !current.length && !evidence.partial ? topicPriority(input, queries, more) : undefined;
      evidence.finishRound(more, strict, priority, shortened);
      // A local check that finds nothing new need not send the same prompt twice.
      if (!requested && evidence.items.every(item => current.includes(item))) break;
      recoverIfEmpty(more.length, true);
    }

    const checked = checkAskAnswer(answer.data.sentences, evidence.items, queries, input, evidence.partial,
      quoteOnlyThrough, evidence.quoteOnly);
    if (checked.status !== "answered") return checked;
    for (const id of used) {
      try { appliedCall(hub, id); } catch { /* 记录在等待期间变了：回答照样给，运行记录里不标“已采用”。 */ }
    }
    return checked;
  } catch (error) {
    if (error instanceof ModelCooldown) {
      const after = activeCooldown(store, now());
      return { status: "error", error: error.kind, ...(after ? { until: after.until } : {}), queries };
    }
    throw error;
  } finally {
    auditEvidence(hub, sent, queries, reached);
  }
}
