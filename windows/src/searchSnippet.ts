const characters = new Intl.Segmenter();
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "");

type Fragment = { text: string; isMatch: boolean };
type Range = [start: number, end: number];

/** Anchor the excerpt on the exact phrase when present, then highlight every term in the excerpt. */
export function searchSnippet(body: string | undefined, query: string): Fragment[] | undefined {
  const needle = fold(query.trim().replace(/\s+/gu, " "));
  if (!body || !needle) return;
  const text = body.replace(/\s+/gu, " ").trim();
  const folded = fold(text);
  const literal = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const terms = literal.split(" ").filter(Boolean).sort((a, b) => b.length - a.length);
  const hit = new RegExp(literal, "iu").exec(folded)
    ?? (terms.length > 1 ? new RegExp(terms.join("|"), "iu").exec(folded) : null);
  if (!hit) return;

  let start = hit.index;
  let end = start + hit[0].length;
  if (folded !== text) {
    // The folded text may have different offsets. Map back to whole original characters.
    let offset = 0;
    for (const { index, segment } of characters.segment(text)) {
      const next = offset + fold(segment).length;
      if (offset <= hit.index && hit.index < next) start = index;
      if (next >= hit.index + hit[0].length) {
        end = index + segment.length;
        break;
      }
      offset = next;
    }
  }

  const segments = characters.segment(text);
  start = segments.containing(start)!.index;
  const last = segments.containing(end - 1)!;
  end = last.index + last.segment.length;
  let lo = start;
  let hi = end;
  for (let i = 0; i < 18 && lo > 0; i++) lo = segments.containing(lo - 1)!.index;
  for (let i = 0; i < 112 && hi < text.length; i++) hi += segments.containing(hi)!.segment.length;
  const excerpt = text.slice(lo, hi);
  const matches: Range[] = [[start - lo, end - lo]];
  // Match on folded text but render whole original graphemes, including accents and emoji modifiers.
  let foldedExcerpt = "";
  const sourceRanges: Range[] = [];
  for (const { index, segment } of characters.segment(excerpt)) {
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
