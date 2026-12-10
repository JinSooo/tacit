import type { NameSpellingProposal } from "../hub/src/conversation-name-spelling.ts";
import { isLoopback } from "../packages/model-settings/index.ts";
import { readdirSync } from "node:fs";
import { fixture, setup } from "../hub/test/helpers.ts";
import { conversationDetail, conversationsIn, groupSummaryLines, speakerNamer, storedSummary, summaryChunks, type Summary } from "../hub/src/conversations.ts";
import { ModelCooldown } from "../hub/src/distill/cooldown.ts";
import { conversationStep, type LLM } from "../hub/src/distill/run.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import type { ConversationOutput } from "../hub/src/distill/prompts.ts";
import contract from "../hub/src/distill/prompts/conversation-summary.json";
import { updateGeneral } from "../hub/src/general-settings.ts";
import { createLLM, type LLMRequest, type LLMResult } from "../hub/src/llm/index.ts";
import { MODEL_ERROR_LABELS } from "../hub/src/llm/error-category.ts";
import type { CallObserver } from "../hub/src/llm/types.ts";
import type { HubDB } from "../hub/src/db.ts";
import { localAudioInstallation } from "../hub/src/record-sources.ts";
import { redactString } from "../hub/src/redact.ts";
import { RuntimeLog } from "../hub/src/runtime-log.ts";
import type { Lang } from "../packages/i18n/language.ts";
import type { ModelConfig } from "../packages/model-settings/index.ts";
import { toLocalIso, type RecordV1 } from "../packages/record/index.ts";

type PointSource = NonNullable<Summary["point_sources"]>[number][number];
type Turn = { text: string; speaker?: "我" | "对方 1" | "对方 2"; continuation?: boolean; gapBefore?: boolean };
type Evidence = { line: number; text: string };
type Rule = { id: string; patterns: string[] };
type Fact = Rule & { evidence: Evidence[]; owner?: string };
type Spelling = { canonical: string; variants: string[] };
type Example = { title: string; summary: string; points: { text: string; evidence: number[] }[] };
export type EvalCase = {
  name: string;
  description: string;
  minutes: number;
  lang: Lang;
  source?: "android.audio";
  /** Project names the hub already knows. They reach the model as known names unless the run turns them off. */
  knownProjects?: string[];
  transcript: Turn[] | { count: number; template: string; slots: string[][]; at: Record<string, Turn> };
  expected: {
    facts: Fact[];
    forbidden: Rule[];
    pointCount: [number, number];
    spelling?: Spelling[];
    chunks?: { total: number; sent: number[]; notSent?: Evidence[] };
  };
  fake: Record<Lang, Example>;
};

const casesURL = new URL("./fixtures/summary-eval/", import.meta.url);
const start = Date.parse("2026-11-11T01:00:00Z");
const minute = 60_000;

export async function loadCases() {
  const files = readdirSync(casesURL).filter(file => file.endsWith(".json")).sort();
  if (!files.length) throw new Error("找不到评测数据");
  return Promise.all(files.map(async file => {
    const data = await Bun.file(new URL(file, casesURL)).json() as Omit<EvalCase, "name">;
    return { ...data, name: file.slice(0, -5) };
  }));
}

/** Fixture positions are one-based utterances, independent of the raw LF offsets and model numbers. */
export function generateTranscript(example: EvalCase) {
  const spec = example.transcript;
  if (Array.isArray(spec)) return spec;
  const turns = Array.from({ length: spec.count }, (_, i): Turn => spec.at[i + 1] ?? {
    text: spec.template.replace(/\{(\d+)\}/g, (_, index) => {
      const choices = spec.slots[Number(index)]!;
      return choices[(i * (2 * Number(index) + 1) + Math.floor(i / choices.length)) % choices.length]!;
    }),
  });
  for (const line of Object.keys(spec.at)) {
    if (!Number.isInteger(+line) || +line < 1 || +line > turns.length) throw new Error("关键句位置超出转写范围");
  }
  return turns;
}

function recording(example: EvalCase, turns: Turn[]) {
  const duration = example.minutes * minute;
  const timestamp = (i: number) => new Date(start + Math.floor(i * duration / turns.length / 1000) * 1000).toISOString();
  const positions = new Map<number, { source: PointSource; raw: string }>();
  const records = [];
  // Long transcripts cross several real recording records. Keep continuations in a single Android body.
  const perRecord = example.source === "android.audio" ? turns.length : 12;
  for (let lo = 0; lo < turns.length; lo += perRecord) {
    const hi = Math.min(lo + perRecord, turns.length);
    const record = fixture({
      source: example.source ?? "mac.audio", device: example.source ? "eval-phone" : "eval-mac",
      source_ref: "summary-eval-" + lo, kind: "span", title: "Synthetic conversation",
      t_start: timestamp(lo), t_end: new Date(hi === turns.length ? start + duration : Date.parse(timestamp(hi))).toISOString(),
      capture: { method: "asr" },
    });
    const rows: string[] = [];
    for (let i = lo; i < hi; i++) {
      const turn = turns[i]!;
      const speaker = turn.speaker ?? (i % 2 ? "对方 1" : "我");
      const raw = turn.continuation ? turn.text : example.source ? speaker + "：" + turn.text
        : "[" + timestamp(i).slice(11, 19) + "] " + speaker + "：" + turn.text;
      if (turn.gapBefore) rows.push("");
      positions.set(i + 1, { source: { record_id: record.id, revision_id: record.id, line_index: rows.length }, raw });
      rows.push(raw);
    }
    records.push({ ...record, body: rows.join("\n") });
  }
  return { records, positions };
}

const digits = "零一二三四五六七八九";
const digitValue = (digit: string) => digit === "两" ? 2 : digit === "〇" ? 0 : digits.indexOf(digit);
const smallUnits: Record<string, number> = { 十: 10, 百: 100, 千: 1000 };

function chineseNumber(text: string): number {
  for (const [unit, scale] of [["亿", 100_000_000], ["万", 10_000]] as const) {
    const i = text.indexOf(unit);
    if (i >= 0) {
      const rest = text.slice(i + 1);
      const tail = rest.length === 1 && digitValue(rest) > 0 ? digitValue(rest) * scale / 10 : chineseNumber(rest);
      return chineseNumber(text.slice(0, i)) * scale + tail;
    }
  }
  if (text.includes("点")) {
    const [int, decimal] = text.split("点");
    return chineseNumber(int!) + Number("0." + Array.from(decimal!, digitValue).join(""));
  }
  if (!/[十百千]/u.test(text)) return Number(Array.from(text, digitValue).join(""));
  let sum = 0, pending = "", previousUnit = 1;
  for (const char of text) {
    const unit = smallUnits[char];
    if (!unit) { pending += char; continue; }
    sum += (pending ? chineseNumber(pending) : 1) * unit;
    pending = "";
    previousUnit = unit;
  }
  return sum + chineseNumber(pending) * (pending.length === 1 && previousUnit > 10 ? previousUnit / 10 : 1);
}

/** Normalize dates before quantities, and leave bare digit words in names alone. */
export function normalizeScoringText(text: string) {
  const cn = "[零〇一二两三四五六七八九十百千万亿点]";
  const value = (part: string) => /^\d/u.test(part) ? Number(part) : chineseNumber(part);
  const datePart = "(\\d{1,2}|[零〇一二两三四五六七八九十]{1,3})";
  const date = (m: string, d: string) => value(m) + "/" + value(d);
  return text.normalize("NFKC")
    .replace(/(?<=\d)[,，](?=\d{3}(?:[^\d]|$))/gu, "")
    .replace(new RegExp(datePart + "\\s*月\\s*" + datePart + "\\s*[日号]", "gu"), (_, m, d) => date(m, d))
    .replace(/\b(0?[1-9]|1[0-2])[/-](0?[1-9]|[12]\d|3[01])(?![0-9/-])/gu, (_, m, d) => date(m, d))
    .replace(/\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? (\d{1,2})(?:st|nd|rd|th)?\b/giu,
      (_, month: string, day: string) => (["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(month.slice(0, 3).toLowerCase()) + 1) + "/" + Number(day))
    .replace(/(\d+(?:\.\d+)?)\s*([万亿])/gu, (_, number, unit) => String(Math.round(Number(number) * (unit === "万" ? 10_000 : 100_000_000) * 1e6) / 1e6))
    .replace(new RegExp(cn + "+", "gu"), (number, offset: number, whole: string) =>
      /[十百千万亿]/u.test(number) || /^\s*(元|块钱|台|张|份|本|枚|盏|米|厘米|人|公斤|分钟|小时|天)/u.test(whole.slice(offset + number.length))
        ? String(chineseNumber(number)) : number);
}

const boundary = new RegExp(contract.sentenceEndPattern, "gu");
const abbreviations = new Set(contract.sentenceAbbreviations);
const continuations = new Set(contract.continuationAbbreviations);
const abbreviationContinuation = new RegExp(contract.abbreviationContinuationPattern, "u");

function sentences(text: string) {
  let start = 0;
  const result: string[] = [];
  const take = (end: number) => {
    const part = text.slice(start, end).trim();
    if (/[\p{L}\p{N}]/u.test(part)) result.push(part);
    start = end;
  };
  for (const match of text.matchAll(boundary)) {
    if (match[0].startsWith(".") && !match[0].startsWith("..")) {
      const abbreviation = /(?<![\p{L}\p{N}_])[A-Za-z]+(?:\.[A-Za-z]+)*\.$/u
        .exec(text.slice(start, match.index + 1))?.[0].toLowerCase() ?? "";
      if (abbreviations.has(abbreviation) ||
          (continuations.has(abbreviation) && abbreviationContinuation.test(text.slice(match.index + match[0].length)))) continue;
    }
    take(match.index + match[0].length);
  }
  take(text.length);
  return result;
}

function matches(rule: Rule, text: string) {
  return rule.patterns.some(pattern => new RegExp(pattern, "iu").test(text));
}

const sourceKey = ({ record_id, revision_id, line_index }: PointSource) => record_id + ":" + revision_id + ":" + line_index;
type Positions = ReturnType<typeof recording>["positions"];

/** Han bigrams plus longer Latin words and numbers: enough to tell a related line from an unrelated one. */
function scoringWords(text: string) {
  const normalized = normalizeScoringText(text).toLowerCase();
  return new Set([
    ...(normalized.match(/\p{Script=Han}+/gu) ?? []).flatMap(run => Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2))),
    ...(normalized.match(/[a-z0-9/]+/gu) ?? []).filter(word => word.length >= 4 || /^\d/u.test(word)),
  ]);
}

/** Drop the timestamp and speaker label so a point naming a speaker does not look related to every line. */
const spokenText = (line: string) => line.replace(/^(?:\[[\d:]+\]\s*)?[^：:]{0,12}[：:]/u, "");

function score(example: EvalCase, summary: Summary, positions: Positions, sent: Set<number>, records: ReturnType<typeof conversationDetail>["records"]) {
  const clauses = (text: string) => sentences(normalizeScoringText(text)).flatMap(sentence =>
    sentence.split(/[;；\n]|[,，、](?=\s*(?:对方|我|speaker\b|me\b|i\b))/iu).map(part => part.trim()));
  const parts = [summary.title, summary.summary, ...summary.points].flatMap(clauses);
  const eligible = example.expected.facts.map(fact => ({
    fact, evidence: fact.evidence.filter(({ line }) => sent.has(line)),
  })).filter(({ evidence }) => evidence.length);
  const correct = (fact: Fact, part: string) => matches(fact, part) && (!fact.owner || new RegExp(fact.owner, "iu").test(part));
  const facts = eligible.map(({ fact, evidence }) => {
    const hits = parts.filter(part => correct(fact, part));
    const unmatchedOwners = fact.owner ? parts.filter(part => matches(fact, part) && !correct(fact, part)) : [];
    // Missing ownership loses the fact. Only an explicit alternative actor counts as misattribution.
    const wrongOwners = unmatchedOwners.filter(part => /对方|(?:^|[，,\s])我|\b(?:speaker(?:\s+\d+)?|me|i)\b/iu.test(part));
    return { id: fact.id, evidence, hit: hits.length > 0, matchedText: hits, unmatchedOwners, wrongOwners };
  });
  const forbidden = example.expected.forbidden.flatMap(rule => {
    const matchedText = parts.filter(part => matches(rule, part));
    return matchedText.length ? [{ id: rule.id, matchedText }] : [];
  });
  const byRecord = new Map(records.map(record => [record.id, { revision: record.revision_id, lines: record.body.split("\n") }]));
  // A real model writes points outside the expected facts and may add a second supporting line. Those citations
  // cannot be checked against the fixture; word overlap with the cited lines only flags the grossly unrelated ones.
  const citations = summary.points.map((point, i) => {
    const pointClauses = clauses(point);
    // Evidence is judged apart from ownership: a point given to the wrong speaker can still cite the right line.
    const supporting = eligible.filter(({ fact }) => pointClauses.some(part => matches(fact, part)));
    const expected = supporting.length > 0 || pointClauses.some(part => example.expected.forbidden.some(rule => matches(rule, part)));
    const allowed = new Map(supporting.flatMap(({ fact, evidence }) => evidence.map(({ line }) => {
      const position = positions.get(line)!;
      return [sourceKey(position.source), { id: fact.id, raw: position.raw }] as const;
    })));
    const cited = (summary.point_sources?.[i] ?? []).map(source => {
      const record = byRecord.get(source.record_id);
      const line = record?.revision === source.revision_id ? record.lines[source.line_index] ?? null : null;
      const fact = allowed.get(sourceKey(source));
      return { source, line, fact: fact?.raw === line ? fact.id : null };
    });
    // Judge each line on its own: a correct first line must not carry an unrelated second one, and a point with
    // no comparable words cannot vouch for any line.
    const words = scoringWords(point);
    const related = (line: string) => {
      const lineWords = scoringWords(spokenText(line));
      return words.size > 0 && [...words].filter(word => lineWords.has(word)).length >= 0.2 * words.size;
    };
    const hit = cited.some(citation => citation.fact !== null);
    return cited.map(citation => ({
      ...citation,
      verdict: citation.fact !== null ? "correct" as const
        : citation.line === null || expected && !hit ? "wrong" as const
        : related(citation.line) ? "plausible" as const : "doubtful" as const,
    }));
  });
  const flatCitations = citations.flat();
  const verdicts = (verdict: typeof flatCitations[number]["verdict"]) => flatCitations.filter(citation => citation.verdict === verdict).length;
  const spelling = (example.expected.spelling ?? []).map(({ canonical, variants }) => {
    const count = (name: string) => [summary.title, summary.summary, ...summary.points]
      .reduce((n, text) => n + text.split(name).length - 1, 0);
    const correct = count(canonical);
    return { canonical, correct, total: correct + variants.reduce((n, name) => n + count(name), 0) };
  });
  const expectedReadings = expectedReadingSpellings(example, positions);
  const corrections = (summary.name_spellings ?? []).map(item => {
    const original = expectedReadings.find(({ source, start, term, original }) =>
      sourceKey(source) === sourceKey(item) && start === item.start && term === item.term && start + original.length === item.end);
    return { ...item, correct: original !== undefined };
  });
  const correctCorrections = corrections.filter(correction => correction.correct).length;
  const sentenceCount = sentences(summary.summary).length;
  const pointCount = summary.points.length;
  const [minPoints, maxPoints] = example.expected.pointCount;
  return {
    hits: facts.filter(fact => fact.hit).length, omissions: facts.filter(fact => !fact.hit).length,
    forbiddenHits: forbidden.length, attributionErrors: facts.filter(fact => fact.wrongOwners.length).length,
    // The prompt allows a single sentence when only one thing in the transcript is reliable.
    sentenceCount, sentencesInRange: sentenceCount >= 1 && sentenceCount <= contract.rules.maxSentences,
    pointCount, pointsInRange: pointCount >= minPoints && pointCount <= maxPoints,
    citationCount: flatCitations.length, correctCitations: verdicts("correct"), wrongCitations: verdicts("wrong"),
    plausibleCitations: verdicts("plausible"), doubtfulCitations: verdicts("doubtful"),
    uncitedPoints: citations.filter(sources => !sources.length).length,
    correctSpellings: spelling.reduce((n, name) => n + name.correct, 0),
    spellingMentions: spelling.reduce((n, name) => n + name.total, 0),
    acceptedCorrections: corrections.length, correctCorrections, wrongCorrections: corrections.length - correctCorrections,
    corrections,
    unscoredFacts: example.expected.facts.filter(fact => !eligible.some(entry => entry.fact === fact)).map(fact => fact.id),
    facts, forbidden, citations, spelling,
  };
}

function expectedReadingSpellings(example: EvalCase, positions: Positions) {
  return [...positions].flatMap(([line, { source, raw }]) => (example.expected.spelling ?? []).flatMap(({ canonical, variants }) =>
    variants.flatMap(original => {
      const body = spokenText(raw).trim();
      const matches: { line: number; source: PointSource; start: number; original: string; term: string }[] = [];
      for (let start = body.indexOf(original); start !== -1; start = body.indexOf(original, start + original.length)) {
        matches.push({ line, source, start, original, term: canonical });
      }
      return matches;
    })));
}

type Backend = { kind: "fake" } | { kind: "claude"; model: string } | { kind: "openai"; config: ModelConfig; key: string };
type Chunk = ReturnType<typeof summaryChunks>["chunks"][number];

function plannedChunks(db: Parameters<typeof conversationStep>[0]["db"], group: Parameters<typeof groupSummaryLines>[1]) {
  const turns: Parameters<typeof summaryChunks>[0] = [];
  for (const line of groupSummaryLines(db, group, speakerNamer(db)())) {
    if (line.startsTurn) {
      const d = new Date(line.at_ms);
      const time = [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, "0")).join(":");
      turns.push({ label: time + line.speaker.replace(/\r?\n/gu, " "), lines: [] });
    }
    turns.at(-1)!.lines.push({ text: line.text.replace(/\r?\n/gu, " "), source: line.source });
  }
  return summaryChunks(turns);
}

function fakeAnswer(example: Example, numbers: Map<string, number[]>, positions: Positions, chunk: Chunk | null, partial: boolean, lang: Lang): ConversationOutput {
  const points = example.points.flatMap(point => {
    const lines = point.evidence.flatMap(line => numbers.get(sourceKey(positions.get(line)!.source)) ?? [])
      .filter(number => !chunk || chunk.sources.has(number));
    return partial && !lines.length ? [] : [{ text: point.text, lines: lines.slice(0, contract.rules.maxPointSources) }];
  });
  const summary = !partial ? example.summary : lang === "zh"
    ? "这是这场对话的一段。要点归纳了这一段的具体内容。"
    : "This is one part of the conversation. The points cover its specific details.";
  return { title: example.title, summary, points };
}

function inputChars(...parts: string[]) {
  return parts.reduce((count, part) => count + Array.from(part).length, 0);
}

class EvalCallLog extends RuntimeLog {
  calls = 0;
  chars = 0;

  override begin(): CallObserver {
    return {
      request: (transport, payload) => {
        this.calls++;
        // Count the actual text sent, including retries and the API's schema instructions.
        if (transport === "cli") {
          const { input } = payload as { input: { system: string; prompt: string } };
          this.chars += inputChars(input.system, input.prompt);
        } else {
          const { messages } = payload as { messages: { content: string }[] };
          this.chars += inputChars(...messages.map(message => message.content));
        }
      },
      response() { /* Do not retain provider responses, headers or diagnostics. */ },
    };
  }

  override finish() { /* The report contains only the vetted output and fixed error codes. */ }
}

function realBackend(backend: Exclude<Backend, { kind: "fake" }>, dir: string, journal: EvalCallLog) {
  const config: ModelConfig = backend.kind === "openai" ? backend.config : { provider: "claude-cli", model: backend.model };
  const key = backend.kind === "openai" ? backend.key : "";
  const llm = createLLM({
    dataDir: dir, mode: "mac", journal,
    configs: async () => ({ minute: config, hour: config, day: config }),
    readKey: () => key, recordUsage() {},
  });
  return {
    async complete<T>(req: LLMRequest): Promise<LLMResult<T>> {
      const result = await llm.complete<T>(req);
      // Reject a provider that reflects the credential inside an otherwise valid answer.
      if (key && result.ok && JSON.stringify(result.data).includes(JSON.stringify(key).slice(1, -1))) {
        return { ok: false, error: "schema_mismatch", ms: result.ms };
      }
      return result;
    },
  };
}

/** Give the temporary hub a live project per name, the way known names are found in a real one. */
function seedKnownProjects(db: ReturnType<typeof setup>["db"], names: string[]) {
  const store = new DistillStore(db);
  for (const name of names) {
    const repo = "/synthetic/" + name;
    store.upsertProject({ id: repo, name, keys: { repos: [repo], chats: [], hosts: [] } });
    const record = fixture({ t_start: toLocalIso(start - 86_400_000), context: { repo }, body: "synthetic project activity" });
    if (db.ingest([record]).accepted !== 1) throw new Error("虚构项目记录未入库");
    const thread = "thread-" + record.id, at = Date.parse(record.t_start);
    store.upsertThread({ id: thread, project_id: repo, title: "Synthetic work", status: "active" });
    store.createFrame({ id: record.id, key: "synthetic", t_start_ms: at, t_end_ms: at, record_ids: [record.id],
      chars: record.body.length, private: 0, status: "new" });
    store.assign(record.id, thread, "user", 1);
  }
}

// The eval measures the summary itself, so it marks its synthetic transcripts as captured by this computer.
// The hub's ownership gate stays as it is; phone-format cases go through the same path only to check chunking and line numbers.
function ingestEvalRecording(db: HubDB, records: RecordV1[]) {
  const installation = localAudioInstallation(db);
  if (!installation) throw new Error("评测库缺少本机令牌");
  return db.db.transaction(() => {
    const result = db.ingest(records);
    const mark = db.db.prepare("INSERT OR IGNORE INTO local_audio_capture(record_id,installation) VALUES(?,?)");
    for (const record of records) mark.run(record.id, installation);
    return result;
  })();
}

export async function evaluateCase(example: EvalCase, backend: Backend = { kind: "fake" }, lang: Lang = example.lang, terms = true) {
  const turns = generateTranscript(example);
  const { records, positions } = recording(example, turns);
  const ctx = setup();
  try {
    updateGeneral(ctx.db, { language: lang });
    if (ingestEvalRecording(ctx.db, records).accepted !== records.length) throw new Error("虚构转写未完整入库");
    if (terms) seedKnownProjects(ctx.db, example.knownProjects ?? []);
    const now = start + (example.minutes + 20) * minute;
    const groups = conversationsIn(ctx.db, start, now);
    const group = groups[0];
    if (groups.length !== 1 || !group || group.record_ids.length !== records.length) throw new Error("虚构转写没有组成一场对话");
    const { chunks, total, pointLimit } = plannedChunks(ctx.db, group);
    const numbers = new Map<string, number[]>();
    for (const chunk of chunks) {
      for (const [number, source] of chunk.sources) {
        const key = sourceKey(source);
        numbers.set(key, [...numbers.get(key) ?? [], number]);
      }
    }
    const fixtureLine = new Map([...positions].map(([line, position]) => [sourceKey(position.source), line]));
    const chunkLines = (chunk: Chunk) => [...new Set([...chunk.sources.values()].map(source => fixtureLine.get(sourceKey(source))!))];
    const journal = new EvalCallLog(ctx.db);
    const provider = backend.kind === "fake" ? null : realBackend(backend, ctx.dir, journal);
    const errors: string[] = [];
    const sentChunks: Chunk[] = [];
    let requestMismatch: string | undefined;
    let pointLimitExceeded = false;
    const observePointCount = (value: unknown) => {
      if (value && typeof value === "object" && "points" in value && Array.isArray(value.points)) {
        pointLimitExceeded ||= value.points.length > pointLimit;
      }
    };
    let termsOffered = false;
    const llm: LLM = {
      async complete<T>(req: LLMRequest): Promise<LLMResult<T>> {
        const limit = contract[lang].pointLimitInstruction.replace("{limit}", String(pointLimit));
        if (!req.prompt.split("\n<data>\n", 1)[0]!.split("\n").includes(limit)) {
          requestMismatch = "实际请求与评测计算的要点上限不一致";
          return { ok: false, error: "unknown", ms: 0 };
        }
        const chunk = chunks[sentChunks.length] ?? null;
        termsOffered ||= req.prompt.includes(contract[lang].knownTermsInstruction);
        if (chunk) {
          if (!req.prompt.includes("\n<data>\n" + redactString(chunk.text).text + "\n</data>")) {
            requestMismatch = "实际请求与评测计算的转写块不一致";
            return { ok: false, error: "unknown", ms: 0 };
          }
          sentChunks.push(chunk);
        } else if (chunks.length < 2 || !req.prompt.startsWith(contract[lang].mergeInstruction)) {
          requestMismatch = "收到无法识别的单场总结请求";
          return { ok: false, error: "unknown", ms: 0 };
        }
        if (provider) {
          const result = await provider.complete<T>({ ...req, normalizeOutput: value => {
            observePointCount(value);
            return req.normalizeOutput ? req.normalizeOutput(value) : value;
          } });
          if (!result.ok) errors.push(safeErrorCode(result.error));
          if (result.ok && result.conversationRetryFailure) errors.push(safeErrorCode(result.conversationRetryFailure.error));
          return result;
        }
        journal.calls++;
        journal.chars += inputChars(req.system, req.prompt);
        const data = fakeAnswer(example.fake[lang], numbers, positions, chunk, !!chunk && total > 1, lang);
        if (chunk && req.prompt.includes(contract[lang].nameSpellingsInstruction)) {
          const proposed = new Map<string, NameSpellingProposal>();
          for (const { source, original, term } of expectedReadingSpellings(example, positions)) {
            const line = numbers.get(sourceKey(source))?.find(n => chunk.spellings.get(n)?.promptText?.includes(original));
            if (line !== undefined) proposed.set(JSON.stringify([line, original, term]), { line, original, term });
          }
          data.name_spellings = [...proposed.values()].slice(0, contract.rules.maxNameSpellings);
        }
        observePointCount(data);
        return { ok: true, data: data as T, ms: 0 };
      },
    };
    try { await conversationStep({ db: ctx.db, llm }, now); }
    catch (error) {
      if (backend.kind === "fake" || !(error instanceof ModelCooldown)) throw error;
      if (!errors.length) errors.push(error.kind);
    }
    if (requestMismatch) throw new Error(requestMismatch);
    const summary = storedSummary(ctx.db, group);
    if (!sentChunks.length || (backend.kind === "fake" && !summary)) throw new Error("单场总结流程未产生有效结果");
    if (!summary && !errors.length) errors.push("schema_mismatch");
    const sent = new Set(sentChunks.flatMap(chunkLines));
    const detail = conversationDetail(ctx.db, records[0]!.id, now, lang);
    return {
      name: example.name, description: example.description, lang, errors: [...new Set(errors)], summary,
      calls: journal.calls, chars: journal.chars, termsOffered, pointLimit, pointLimitExceeded,
      transcript: { lines: turns.length, totalChunks: total, plannedChunks: chunks.map(chunk => chunk.index),
        sentChunks: sentChunks.map(chunk => chunk.index), sentLines: [...sent],
        chunks: chunks.map(chunk => ({ index: chunk.index, lines: chunkLines(chunk) })) },
      score: summary ? score(example, summary, positions, sent, detail.records) : null,
    };
  } finally {
    ctx.cleanup();
  }
}

const usage = "bun scripts/summary-eval.ts [--case <名字>] [--backend fake|claude|openai] [--model <Claude 模型>] [--lang zh|en] [--repeat N] [--terms on|off] [--json <输出路径>]\n校对评测：bun scripts/summary-eval.ts --case 14-known-name-only --backend fake\n校对过/对/误按可读版替换位置计数，同一行出现两次分开计。";
type Args = { case?: string; backend: Backend["kind"]; model?: string; lang?: Lang; repeat: number; terms: boolean; json?: string };

function parseArgs(argv: string[]): Args {
  const options: Args = { backend: "fake", repeat: 1, terms: true };
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]!, value = argv[i + 1];
    if (!value || value.startsWith("--") || seen.has(flag)) throw new Error("参数缺少值或重复");
    seen.add(flag);
    switch (flag) {
      case "--case": options.case = value; break;
      case "--model": options.model = value; break;
      case "--json": options.json = value; break;
      case "--backend":
        if (value !== "fake" && value !== "claude" && value !== "openai") throw new Error("后端须为 fake、claude 或 openai");
        options.backend = value; break;
      case "--lang":
        if (value !== "zh" && value !== "en") throw new Error("语言须为 zh 或 en");
        options.lang = value; break;
      case "--terms":
        if (value !== "on" && value !== "off") throw new Error("--terms 须为 on 或 off");
        options.terms = value === "on"; break;
      case "--repeat":
        if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("重复次数须为正整数");
        options.repeat = Number(value); break;
      default: throw new Error("未知参数");
    }
  }
  if (options.model && options.backend !== "claude") throw new Error("--model 仅用于 claude；openai 从 TACIT_EVAL_MODEL 读取模型");
  return options;
}

function configure(options: Args): { backend: Backend; error?: string } {
  if (options.backend === "fake") return { backend: { kind: "fake" } };
  if (options.backend === "claude") return { backend: { kind: "claude", model: options.model ?? "haiku" } };
  const base_url = process.env.TACIT_EVAL_BASE_URL?.trim() ?? "";
  const model = process.env.TACIT_EVAL_MODEL?.trim() ?? "";
  const key = process.env.TACIT_EVAL_API_KEY?.trim() ?? "";
  const backend: Backend = { kind: "openai", config: { provider: "openai-compatible", base_url, model }, key };
  if (!base_url || !model || !key) return { backend, error: "请设置 TACIT_EVAL_BASE_URL、TACIT_EVAL_MODEL、TACIT_EVAL_API_KEY" };
  try {
    const url = new URL(base_url);
    // The key goes in a header: plain HTTP only to this machine, and no bare "?" or "#" that URL parsing drops.
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(base_url))) throw new Error();
    if (url.username || url.password || /[?#]/u.test(base_url)) throw new Error();
  } catch { return { backend, error: "TACIT_EVAL_BASE_URL 须为 HTTPS 地址（本机可用 HTTP），且不含凭据、查询参数或片段" }; }
  return { backend };
}

type Result = Awaited<ReturnType<typeof evaluateCase>>;
const scoreFields = ["hits", "omissions", "forbiddenHits", "attributionErrors", "sentenceCount", "pointCount",
  "citationCount", "correctCitations", "wrongCitations", "plausibleCitations", "doubtfulCitations", "uncitedPoints", "correctSpellings", "spellingMentions",
  "acceptedCorrections", "correctCorrections", "wrongCorrections"] as const;

function totals(results: Result[]) {
  const scores = results.flatMap(result => result.score ? [result.score] : []);
  return {
    runs: results.length, scored: scores.length, failed: results.length - scores.length,
    ...Object.fromEntries(scoreFields.map(field => [field, scores.reduce((sum, score) => sum + score[field], 0)])) as Record<typeof scoreFields[number], number>,
    sentencesInRange: scores.filter(score => score.sentencesInRange).length,
    pointsInRange: scores.filter(score => score.pointsInRange).length,
    pointLimitExceeded: results.filter(result => result.pointLimitExceeded).length,
    calls: results.reduce((sum, result) => sum + result.calls, 0),
    chars: results.reduce((sum, result) => sum + result.chars, 0),
  };
}

function safeErrorCode(code: string) {
  return /^[a-z_]+(?::[1-5]\d{2})?$/u.test(code) && Object.hasOwn(MODEL_ERROR_LABELS, code.split(":")[0]!) ? code : "unknown";
}

function errorLabel(code: string) {
  const category = safeErrorCode(code).split(":")[0] as keyof typeof MODEL_ERROR_LABELS;
  return MODEL_ERROR_LABELS[category] + " (" + safeErrorCode(code) + ")";
}

const ratio = (a: number, b: number) => b ? a + "/" + b + " (" + (100 * a / b).toFixed(1) + "%)" : "—";

async function main(argv: string[]) {
  if (argv.length === 1 && ["-h", "--help"].includes(argv[0]!)) { console.log(usage); return; }
  const options = parseArgs(argv);
  const cases = (await loadCases()).filter(example => !options.case || options.case === example.name);
  if (!cases.length) throw new Error("找不到指定的评测场次");
  const { backend, error } = configure(options);
  const results: (Result & { repeat: number })[] = [];
  if (error) console.error(backend.kind + " · " + error + " (config_error)");
  else for (let repeat = 1; repeat <= options.repeat; repeat++) {
    for (const example of cases) {
      const result = await evaluateCase(example, backend, options.lang, options.terms);
      if (result.errors.length) console.error(result.name + " #" + repeat + " · " + result.errors.map(errorLabel).join("，"));
      results.push({ ...result, repeat });
    }
  }
  const total = totals(results);
  console.log("场次 | 语言 | 命中/遗漏 | 禁项 | 归属错 | 摘要句 | 要点 | 上限 | 曾超上限 | 引用总/对/错/相符/存疑 | 无引用要点 | 调用 | 输入字数 | 专名正确 | 校对过/对/误");
  for (const result of results) {
    const s = result.score;
    console.log([
      result.name + " #" + result.repeat, result.lang,
      ...(s ? [s.hits + "/" + s.omissions, s.forbiddenHits, s.attributionErrors,
        s.sentenceCount + (s.sentencesInRange ? " ✓" : " ✗"), s.pointCount + (s.pointsInRange ? " ✓" : " ✗")] : Array(5).fill("—")),
      result.pointLimit, result.pointLimitExceeded ? "是" : "否",
      ...(s ? [[s.citationCount, s.correctCitations, s.wrongCitations, s.plausibleCitations, s.doubtfulCitations].join("/"), s.uncitedPoints] : Array(2).fill("—")),
      result.calls, result.chars, s ? ratio(s.correctSpellings, s.spellingMentions) : "—",
      s ? [s.acceptedCorrections, s.correctCorrections, s.wrongCorrections].join("/") : "—",
    ].join(" | "));
  }
  console.log([
    "总计 " + total.scored + "/" + total.runs, "—", total.hits + "/" + total.omissions, total.forbiddenHits, total.attributionErrors,
    total.sentenceCount + " 句 " + total.sentencesInRange + "/" + total.scored + " 合规",
    total.pointCount + " 条 " + total.pointsInRange + "/" + total.scored + " 合规",
    "—", total.pointLimitExceeded + "/" + total.runs,
    [total.citationCount, total.correctCitations, total.wrongCitations, total.plausibleCitations, total.doubtfulCitations].join("/"), total.uncitedPoints,
    total.calls, total.chars, ratio(total.correctSpellings, total.spellingMentions),
    [total.acceptedCorrections, total.correctCorrections, total.wrongCorrections].join("/"),
  ].join(" | "));
  if (options.json) {
    const model = backend.kind === "claude" ? backend.model
      : backend.kind === "openai" && backend.key && !backend.config.model.includes(backend.key) ? backend.config.model : undefined;
    const report = { backend: backend.kind, model,
      configError: error, total, results };
    await Bun.write(options.json, JSON.stringify(report, null, 2) + "\n");
  }
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    console.error("评测脚本失败 · " + (error instanceof Error ? error.message : "未知错误"));
    process.exitCode = 1;
  }
}
