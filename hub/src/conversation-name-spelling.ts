import { readFileSync } from "node:fs";
import type { PointSource, Turn } from "./conversations.ts";
import contract from "./distill/prompts/conversation-summary.json";

export interface NameSpellingProposal { line: number; original: string; term: string }
export interface NameSpelling extends PointSource { start: number; end: number; term: string }
export interface ReadingSpelling { start: number; end: number; original: string }

const minHan = 0x4e00, maxHan = 0x9fff;
const han = /^[\u4e00-\u9fff]+$/u;
const maxTermLength = contract.nameSpellingsSchema.items.properties.term.maxLength;
let readings: string[] | undefined;

function mandarinReadings() {
  if (!readings) {
    try {
      const rows = readFileSync(new URL("./data/mandarin-readings.tsv", import.meta.url), "utf8").split("\n");
      readings = rows.length === maxHan - minHan + 2 ? rows : [];
    } catch { readings = []; }
  }
  return readings;
}

export function homophoneSpelling(original: string, term: string): boolean {
  if (original === term || original.length !== term.length || term.length > maxTermLength ||
      !han.test(original) || !han.test(term)) return false;
  const table = mandarinReadings();
  for (let i = 0; i < term.length; i++) {
    const reading = table[original.charCodeAt(i) - minHan];
    if (!reading || reading !== table[term.charCodeAt(i) - minHan]) return false;
  }
  return true;
}

// Check sound separately from safety: an unsafe alternative still makes a
// proposed name ambiguous. Never let a homophone flip a denial or a quantity.
const protectedCharacters = /[不没未无别否非勿莫零〇一二三四五六七八九十百千万亿两]/u;
function safeSpelling(original: string, term: string): boolean {
  return term.length >= 2 && homophoneSpelling(original, term) && [...term].every((character, i) =>
    original[i] === character || (!protectedCharacters.test(character) && !protectedCharacters.test(original[i]!)));
}

export function nameSpellingProposals(value: unknown, allowed: ReadonlySet<number>): NameSpellingProposal[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, contract.rules.maxNameSpellings).flatMap(item => {
    if (!item || typeof item !== "object" || Object.keys(item).length !== 3) return [];
    const { line, original, term } = item as NameSpellingProposal;
    return allowed.has(line) && typeof original === "string" && original.length > 0 && original.length <= maxTermLength &&
      typeof term === "string" && term.length > 0 && term.length <= maxTermLength ? [{ line, original, term }] : [];
  });
}

export type SpellingLine = { source: PointSource; text: string; promptText?: string };
const sameLine = (a: PointSource, b: PointSource) =>
  a.record_id === b.record_id && a.revision_id === b.revision_id && a.line_index === b.line_index;
const overlaps = (a: NameSpelling, b: NameSpelling) => sameLine(a, b) && a.start < b.end && b.start < a.end;

/** The vocabulary alone is not evidence. Require the exact name elsewhere in
 * this conversation, one misheard character, and only one possible spelling. */
function* corroboratedNames(terms: readonly string[], lines: ReadonlyMap<number, SpellingLine>) {
  const rows = [...lines.values()];
  const names = terms.filter(term => term.length >= 4 && term.length <= maxTermLength && han.test(term) &&
    !terms.some(other => homophoneSpelling(term, other)) &&
    rows.some(row => (row.promptText ?? row.text).includes(term)));
  if (!names.length) return;
  for (const [line, row] of lines) {
    if (row.source.record_id !== row.source.revision_id) continue;
    const text = row.promptText ?? row.text;
    for (const term of names) {
      if (row.text.includes(term)) continue; // A speaker may be contrasting two spellings.
      const seen = new Set<string>();
      for (let i = 0; i <= text.length - term.length; i++) {
        if (text[i] !== term[0] && text[i + 1] !== term[1]) continue;
        const original = text.slice(i, i + term.length);
        if (seen.has(original) || !homophoneSpelling(original, term)) continue;
        if ([...term].filter((char, j) => original[j] !== char).length !== 1) continue;
        seen.add(original);
        yield { line, original, term };
      }
    }
  }
}

export function resolveNameSpellings(proposals: readonly NameSpellingProposal[], terms: readonly string[],
  lines: ReadonlyMap<number, SpellingLine>, eligible = true): NameSpelling[] {
  if (!eligible || !terms.length) return [];
  const result: NameSpelling[] = [];
  const candidates = proposals.slice(0, contract.rules.maxNameSpellings);
  if (candidates.length < contract.rules.maxNameSpellings) {
    for (const candidate of corroboratedNames(terms, lines)) {
      candidates.push(candidate);
      if (candidates.length >= contract.rules.maxNameSpellings) break;
    }
  }
  for (const { line, original, term } of candidates) {
    const row = lines.get(line);
    if (!row || row.source.record_id !== row.source.revision_id || row.text.includes(term) ||
        !terms.includes(term) || !(row.promptText ?? row.text).includes(original) || !safeSpelling(original, term) ||
        terms.some(other => homophoneSpelling(term, other))) continue;
    const matches: NameSpelling[] = [];
    for (let start = row.text.indexOf(original); start !== -1; start = row.text.indexOf(original, start + original.length)) {
      matches.push({ ...row.source, start, end: start + original.length, term });
    }
    if (matches.some(match => result.some(earlier => overlaps(match, earlier) &&
        (match.start !== earlier.start || match.end !== earlier.end || match.term !== earlier.term)))) continue;
    result.push(...matches.filter(match => !result.some(earlier => overlaps(match, earlier))));
  }
  return result;
}

/** Each accepted range proves its original text is a misheard listed name; keyed by that original text. */
export function acceptedSpellingPairs(spellings: readonly NameSpelling[], lines: ReadonlyMap<number, SpellingLine>) {
  const pairs = new Map<string, string>();
  for (const spelling of spellings) {
    const row = [...lines.values()].find(row => sameLine(row.source, spelling));
    if (row && spelling.end <= row.text.length) pairs.set(row.text.slice(spelling.start, spelling.end), spelling.term);
  }
  return pairs;
}

/** Use the accepted pairs in the summary's own wording too, so the title never disagrees with the readable text. */
export function spellSummaryText(text: string, pairs: ReadonlyMap<string, string>) {
  if (!pairs.size) return text;
  // One pass, longest first: a replacement is never rescanned and a shorter original never splits a longer one.
  const pattern = new RegExp([...pairs.keys()].sort((a, b) => b.length - a.length)
    .map(original => original.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gu");
  return text.replace(pattern, original => pairs.get(original) ?? original);
}

/** Recheck saved or uploaded ranges against the exact effective version and line body. */
export function currentNameSpellings(value: unknown, line: (anchor: PointSource) => string | undefined): NameSpelling[] {
  if (!Array.isArray(value)) return [];
  const result: NameSpelling[] = [];
  // Track occupied offsets per line. A line may contain many occurrences of one proposed name.
  const occupied = new Map<string, Set<number>>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { record_id, revision_id, line_index, start, end, term } = item as NameSpelling;
    if (typeof record_id !== "string" || typeof revision_id !== "string" || !Number.isSafeInteger(line_index) || line_index < 0 ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || typeof term !== "string" ||
        end - start !== term.length || term.length > maxTermLength) continue;
    const anchor = { record_id, revision_id, line_index };
    const text = line(anchor);
    if (record_id !== revision_id || text === undefined || end > text.length || text.includes(term) ||
        !safeSpelling(text.slice(start, end), term)) continue;
    const key = JSON.stringify([record_id, revision_id, line_index]);
    const used = occupied.get(key) ?? new Set<number>();
    const offsets = Array.from({ length: term.length }, (_, i) => start + i);
    if (offsets.some(offset => used.has(offset))) continue;
    offsets.forEach(offset => used.add(offset));
    occupied.set(key, used);
    result.push({ ...anchor, start, end, term });
  }
  return result;
}

export function spellReadableTurn(turn: Turn, spellings: readonly NameSpelling[]): Turn {
  if (!turn.sources?.length || !spellings.length) return turn;
  const marks = turn.sources.flatMap(source => spellings
    .filter(spelling => source.record_id === source.revision_id && sameLine(source, spelling) &&
      source.start + spelling.end <= source.end && !turn.text.slice(source.start, source.end).includes(spelling.term))
    .map(({ start, end, term }) => ({ start: source.start + start, end: source.start + end, term })))
    .sort((a, b) => a.start - b.start);
  const applied: ReadingSpelling[] = [];
  let text = turn.text;
  for (const { start, end, term } of marks) {
    const original = turn.text.slice(start, end);
    if (!safeSpelling(original, term) || start < (applied.at(-1)?.end ?? 0)) continue;
    text = text.slice(0, start) + term + text.slice(end);
    applied.push({ start, end, original });
  }
  return applied.length ? { ...turn, text, spellings: applied } : turn;
}
