import { foldSearchText as fold, originalSearchRange } from "../../../packages/record/search-snippet";

let characters: Intl.Segmenter | undefined;
export function graphemes(text: string) {
  return (characters ??= new Intl.Segmenter()).segment(text);
}

type Fragment = { text: string; isMatch: boolean };
type Range = [start: number, end: number];

function stepBack(segments: Intl.Segments, offset: number, count: number) {
  for (let i = 0; i < count && offset > 0; i++) offset = segments.containing(offset - 1)!.index;
  return offset;
}

/** Anchor the excerpt on the exact phrase when present, then highlight every term in the excerpt. */
export function searchSnippet(body: string | undefined, query: string, { full = false, spoken = false } = {}): Fragment[] | undefined {
  const needle = fold(query.trim().replace(/\s+/gu, " "));
  if (!body || !needle) return;
  // Expanded speech, chat, and code use the original line breaks and indent.
  const text = full ? body : body.replace(/\s+/gu, " ").trim();
  const folded = fold(text);
  const literal = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const terms = literal.split(" ").filter(Boolean).sort((a, b) => b.length - a.length);
  const hit = new RegExp(literal, "iu").exec(folded)
    ?? (terms.length > 1 ? new RegExp(terms.join("|"), "iu").exec(folded) : null);
  if (!hit) return;

  const { start, end } = originalSearchRange(text, folded, { start: hit.index, end: hit.index + hit[0].length });
  const segments = graphemes(text);
  const before = 18;
  let lo = full ? 0 : stepBack(segments, start, before);
  let hi = full ? text.length : end;
  // For a hit in the first 24 graphemes keep the whole opening of this turn.
  if (spoken && stepBack(segments, lo, 24 - before) === 0) lo = 0;
  for (let i = 0; i < 112 && hi < text.length; i++) hi += segments.containing(hi)!.segment.length;
  const excerpt = text.slice(lo, hi);
  const matches: Range[] = [[start - lo, end - lo]];
  // Match on folded text but render whole original graphemes, including accents and emoji modifiers.
  let foldedExcerpt = "";
  const sourceRanges: Range[] = [];
  for (const { index, segment } of graphemes(excerpt)) {
    const value = fold(segment);
    const range: Range = [index, index + segment.length];
    for (let i = 0; i < value.length; i++) sourceRanges.push(range);
    foldedExcerpt += value;
  }
  for (const term of new Set(terms)) {
    // Lookahead finds overlapping occurrences, including repeated instances of the same term.
    for (const match of foldedExcerpt.matchAll(new RegExp(`(?=(${term}))`, "giu"))) {
      matches.push([sourceRanges[match.index][0], sourceRanges[match.index + match[1].length - 1][1]]);
    }
  }

  const merged: Range[] = [];
  for (const [from, to] of matches.sort(([a], [b]) => a - b)) {
    const previous = merged.at(-1);
    if (previous && from <= previous[1]) previous[1] = Math.max(previous[1], to);
    else merged.push([from, to]);
  }

  const fragments: Fragment[] = [];
  let cursor = 0;
  for (const [from, to] of merged) {
    const prefix = fragments.length === 0 && lo > 0 ? "…" : "";
    const context = prefix + excerpt.slice(cursor, from);
    if (context) fragments.push({ text: context, isMatch: false });
    fragments.push({ text: excerpt.slice(from, to), isMatch: true });
    cursor = to;
  }
  const tail = excerpt.slice(cursor) + (hi < text.length ? "…" : "");
  if (tail) fragments.push({ text: tail, isMatch: false });
  return fragments;
}
