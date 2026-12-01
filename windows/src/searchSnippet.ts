const characters = new Intl.Segmenter();
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "");

/** Prefer an exact phrase, then the first body hit for any of the search terms. */
export function searchSnippet(body: string | undefined, query: string) {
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
  return {
    before: (lo > 0 ? "…" : "") + text.slice(lo, start),
    match: text.slice(start, end),
    after: text.slice(end, hi) + (hi < text.length ? "…" : ""),
  };
}
