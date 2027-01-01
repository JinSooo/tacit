import { foldSearchText as fold } from "../../../packages/record/search-snippet";

let characters: Intl.Segmenter | undefined;
export function graphemes(text: string) {
  return (characters ??= new Intl.Segmenter()).segment(text);
}

type Fragment = { text: string; isMatch: boolean };
type Range = [start: number, end: number];

// These common characters each occupy one UTF-16 unit and one grapheme.
// Leave CR out because a CRLF pair is a single grapheme.
const singleUnitText = /^[\t\n\x20-\x7e、。，“”‘’…！？；：（）《》【】\u3400-\u9fff]*$/u;
const before = 18, after = 112;

// No code point in this set decomposes or loses a mark. In long
// recordings this avoids normalizing every ordinary line separately.
export const foldPreview = (text: string) => singleUnitText.test(text) ? text : fold(text);

// NSH's Segmenter polyfill searches from the start on every containing().
// Walk to the hit once, keeping only the last 18 possible left edges.
// Both edges carry the source and folded offsets into the same excerpt.
function excerptBounds(text: string, folded: string, [from, to]: Range, spoken: boolean) {
  // Keep the whole opening of a spoken turn for hits in the first 24 graphemes.
  const opening = spoken ? 24 : before;
  if (singleUnitText.test(text)) {
    const lo = from <= opening ? 0 : from - before;
    return { lo, hi: Math.min(text.length, to + after), offset: lo };
  }
  const left: number[] = [], offsets: number[] = [];
  let count = 0, remaining = after, offset = 0, hi = text.length;
  const unchanged = text === folded;
  for (const { index, segment } of graphemes(text)) {
    const next = offset + (unchanged ? segment.length : fold(segment).length);
    if (next <= from) {
      left[count % before] = index;
      offsets[count % before] = offset;
      count++;
    } else if (offset >= to && remaining-- === 0) {
      hi = index;
      break;
    }
    offset = next;
  }
  if (count <= opening) return { lo: 0, hi, offset: 0 };
  return { lo: left[count % before]!, hi, offset: offsets[count % before]! };
}

function addMatch(matches: Range[], from: number, to: number) {
  const previous = matches.at(-1);
  if (previous && from <= previous[1]) previous[1] = Math.max(previous[1], to);
  else matches.push([from, to]);
}

// Only the hit boundaries need a mapping, even when a whole transcript
// is expanded. Different terms can land inside the same compound emoji.
function alignMatches(text: string, folded: string, hits: Range[]) {
  const unchanged = text === folded;
  // An isolated emoji elsewhere in the record cannot change a boundary
  // between two simple characters. Only check the edges we will slice.
  const simpleEdge = (at: number) =>
    at === 0 || at === text.length || singleUnitText.test(text.slice(at - 1, at + 1));
  if (unchanged && hits.every(([from, to]) => simpleEdge(from) && simpleEdge(to))) return hits;
  const aligned: Range[] = [];
  let offset = 0, start = 0, i = 0;
  for (const { index, segment } of graphemes(text)) {
    const next = offset + (unchanged ? segment.length : fold(segment).length);
    while (i < hits.length && hits[i]![0] < next) {
      const [from, to] = hits[i]!;
      if (from >= offset) start = index;
      if (to > next) break;
      addMatch(aligned, start, index + segment.length);
      i++;
    }
    if (i === hits.length) break;
    offset = next;
  }
  return aligned;
}

// Used on folded text. A failed word search must not recompile a regular
// expression for each line of the same recording.
export function searchPattern(query: string) {
  const needle = fold(query.trim().replace(/\s+/gu, " "));
  if (!needle) return;
  const literal = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const terms = literal.split(" ").filter(Boolean).sort((a, b) => b.length - a.length);
  const phrase = new RegExp(literal, "iu");
  const word = terms.length > 1 ? new RegExp(terms.join("|"), "iu") : undefined;
  return { needle, terms, find: (value: string) => phrase.exec(value) ?? word?.exec(value) };
}

/** Anchor the excerpt on the exact phrase when present, then highlight every term in the excerpt. */
export function searchSnippet(body: string | undefined, query: string, { full = false, spoken = false } = {}): Fragment[] | undefined {
  if (!body) return;
  const pattern = searchPattern(query);
  if (!pattern) return;
  // Expanded speech, chat, and code use the original line breaks and indent.
  const text = full ? body : body.replace(/\s+/gu, " ").trim();
  const folded = foldPreview(text);
  const { terms } = pattern;
  const hit = pattern.find(folded);
  if (!hit) return;

  const start = hit.index, end = start + hit[0].length;
  const { lo, hi, offset } = full
    ? { lo: 0, hi: text.length, offset: 0 }
    : excerptBounds(text, folded, [start, end], spoken);
  const excerpt = text.slice(lo, hi);
  const value = lo === 0 && hi === text.length ? folded : foldPreview(excerpt);
  const matches: Range[] = [[start - offset, end - offset]];
  for (const term of new Set(terms)) {
    // Lookahead finds overlapping occurrences, including repeated instances of the same term.
    for (const match of value.matchAll(new RegExp(`(?=(${term}))`, "giu"))) {
      matches.push([match.index, match.index + match[1].length]);
    }
  }
  const merged: Range[] = [];
  for (const [from, to] of matches.sort(([a], [b]) => a - b)) addMatch(merged, from, to);

  const fragments: Fragment[] = [];
  let cursor = 0;
  for (const [from, to] of alignMatches(excerpt, value, merged)) {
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
