import { nameSpellingProposals } from "../../conversation-name-spelling.ts";
import type { Lang } from "../../../../packages/i18n/language.ts";
import type { ConversationOutput } from "../prompts.ts";
import contract from "./conversation-summary.json";

const { maxSentences, englishTitleWords, englishSummaryWords } = contract.rules;
const sentenceEnd = new RegExp(contract.sentenceEndPattern, "gu");
const abbreviations = new Set(contract.sentenceAbbreviations.map(text => text.toLowerCase()));
const continuationAbbreviations = new Set(contract.continuationAbbreviations.map(text => text.toLowerCase()));
const abbreviationContinuation = new RegExp(contract.abbreviationContinuationPattern, "u");
const dottedWord = /(?<![\p{L}\p{N}_])[A-Za-z]+(?:\.[A-Za-z]+)*\.$/u;
const letterOrNumber = /[\p{L}\p{N}]/u;
const word = new RegExp(contract.wordPattern, "gu");

function conversationSentences(text: string) {
  const sentences: { text: string; end: number }[] = [];
  let start = 0;
  const addSentence = (end: number) => {
    const part = text.slice(start, end).trim();
    if (letterOrNumber.test(part)) sentences.push({ text: part, end });
    start = end;
  };
  for (const boundary of text.matchAll(sentenceEnd)) {
    const end = boundary.index + boundary[0].length;
    if (boundary[0].startsWith(".") && !boundary[0].startsWith("..")) {
      const abbreviation = dottedWord.exec(text.slice(start, boundary.index + 1))?.[0].toLowerCase();
      if (abbreviation && (abbreviations.has(abbreviation) ||
          (continuationAbbreviations.has(abbreviation) && abbreviationContinuation.test(text.slice(end))))) continue;
    }
    addSentence(end);
  }
  addSentence(text.length);
  return sentences;
}

/** Reference mistakes are repaired before schema validation, independently of the point text. */
export function filterConversationLines(value: unknown, allowed: ReadonlySet<number>): number[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(line => typeof line === "number" && allowed.has(line)))].slice(0, contract.rules.maxPointSources);
}

export function normalizeConversationLines(value: unknown, allowed: ReadonlySet<number>, spellings = false): unknown {
  if (!value || typeof value !== "object" || !("points" in value) || !Array.isArray(value.points)) return value;
  const { name_spellings, ...fields } = value as { name_spellings?: unknown; points: unknown[] };
  return { ...fields, ...(spellings ? { name_spellings: nameSpellingProposals(name_spellings, allowed) } : {}), points: value.points.map(point => {
    if (typeof point === "string") return { text: point, lines: [] };
    return point && typeof point === "object" && !Array.isArray(point)
      ? { ...point, lines: filterConversationLines(point.lines, allowed) } : point;
  }) };
}

export function checkConversationOutput(value: ConversationOutput, lang: Lang,
  pointLimit = contract[lang].schema.properties.points.maxItems): {
  output: ConversationOutput | null; problem: string | null;
} {
  const failure = (zh: string, en: string) => ({ output: null, problem: lang === "zh" ? zh : en });
  const title = value.title.trim(), original = value.summary.trim();
  const sentences = conversationSentences(original);
  if (!title || !sentences.length) return failure("标题不能为空，摘要至少要有 1 句", "Use a nonempty title and at least one summary sentence");
  if (lang === "en" && (title.match(word)?.length ?? 0) > englishTitleWords) {
    return failure("", `title must have at most ${englishTitleWords} words`);
  }
  const kept = sentences.slice(0, maxSentences).map(sentence => sentence.text);
  const overflow = sentences.length > maxSentences;
  const summary = overflow ? original.slice(0, sentences[maxSentences - 1]!.end) : original;
  if (lang === "en" && (summary.match(word)?.length ?? 0) > englishSummaryWords) {
    return failure("", `summary must have at most ${englishSummaryWords} words`);
  }
  const points = new Map<string, number[]>();
  for (const point of value.points.slice(0, pointLimit)) {
    const text = point.text.trim();
    if (!text || kept.includes(text)) continue;
    const lines = [...new Set([...(points.get(text) ?? []), ...(point.lines ?? [])])].slice(0, contract.rules.maxPointSources);
    points.set(text, lines);
  }
  const problem = !overflow ? null : lang === "zh"
    ? `摘要有 ${sentences.length} 句，最多 ${maxSentences} 句`
    : `summary has ${sentences.length} sentences, at most ${maxSentences} allowed`;
  return { output: { title, summary, ...(value.name_spellings ? { name_spellings: value.name_spellings } : {}), points: [...points].map(([text, lines]) => ({ text, lines })) }, problem };
}
