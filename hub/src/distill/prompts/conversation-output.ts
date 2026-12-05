import type { Lang } from "../../../../packages/i18n/language.ts";
import type { ConversationOutput } from "../prompts.ts";
import contract from "./conversation-summary.json";

const { maxSentences, englishTitleWords, englishSummaryWords } = contract.rules;
const sentenceEnd = new RegExp(contract.sentenceEndPattern, "gu");
const word = new RegExp(contract.wordPattern, "gu");

export function conversationSentences(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  for (const boundary of text.matchAll(sentenceEnd)) {
    const end = boundary.index + boundary[0].length;
    const part = text.slice(start, end).trim();
    if (/[\p{L}\p{N}]/u.test(part)) sentences.push(part);
    start = end;
  }
  const tail = text.slice(start).trim();
  if (/[\p{L}\p{N}]/u.test(tail)) sentences.push(tail);
  return sentences;
}

export function checkConversationOutput(value: ConversationOutput, lang: Lang): {
  output: ConversationOutput | null; problem: string | null;
} {
  const failure = (zh: string, en: string) => ({ output: null, problem: lang === "zh" ? zh : en });
  const title = value.title.trim(), original = value.summary.trim();
  const sentences = conversationSentences(original);
  if (!title || !sentences.length) return failure("标题不能为空，摘要至少要有 1 句", "Use a nonempty title and at least one summary sentence");
  if (lang === "en" && (title.match(word)?.length ?? 0) > englishTitleWords) {
    return failure("", `title must have at most ${englishTitleWords} words`);
  }
  const kept = sentences.slice(0, maxSentences);
  const overflow = sentences.length > maxSentences;
  const summary = overflow ? kept.join(lang === "en" ? " " : "") : original;
  if (lang === "en" && (summary.match(word)?.length ?? 0) > englishSummaryWords) {
    return failure("", `summary must have at most ${englishSummaryWords} words`);
  }
  const points = [...new Set(value.points.map(p => p.trim()).filter(p => p && !kept.includes(p)))];
  const problem = !overflow ? null : lang === "zh"
    ? `摘要有 ${sentences.length} 句，最多 ${maxSentences} 句`
    : `summary has ${sentences.length} sentences, at most ${maxSentences} allowed`;
  return { output: { title, summary, points }, problem };
}
