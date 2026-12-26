const characters = new Intl.Segmenter();
export const foldSearchText = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "");
const escapeLiteral = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const flatten = (text: string) => text.replace(/\s+/gu, " ");

export interface RecordSearchSnippet { before: string; match: string; after: string }

export interface SearchHitRange { start: number; end: number }

/** Offer the reader individual words, without running another search. */
export function shorterSearchTerms(query: string): string[] {
  const parts = query.trim().normalize("NFC").split(/\s+/u, 5);
  const term = /^\p{L}[\p{L}\p{Nd}]{1,19}$/u;
  if (parts.length < 2 || parts.length > 4 || !term.test(parts[0])) return [];
  if (!parts.every(word => /^[\p{L}\p{Nd}]{1,20}$/u.test(word))) return [];
  const keys = parts.map(word => word.toLowerCase());
  if (keys.every(key => key === keys[0])) return [];
  return parts.filter((word, i) => term.test(word) && keys.indexOf(keys[i]) === i);
}

export function originalSearchRange(text: string, folded: string, hit: SearchHitRange): SearchHitRange {
  let { start, end } = hit;
  if (folded !== text) {
    // Decomposition and removed marks change UTF-16 offsets. Map back before aligning graphemes.
    let index = 0;
    let offset = 0;
    for (const segment of text) {
      const next = offset + foldSearchText(segment).length;
      if (offset <= hit.start && hit.start < next) start = index;
      if (next >= hit.end) {
        end = index + segment.length;
        break;
      }
      offset = next;
      index += segment.length;
    }
  }
  const segments = characters.segment(text);
  const last = segments.containing(end - 1)!;
  return { start: segments.containing(start)!.index, end: last.index + last.segment.length };
}

/** Prefer a continuous hit, then the first body word. Offsets refer to the unmodified body. */
export function searchHitRange(text: string, query: string): SearchHitRange | undefined {
  const terms = query.split(/\s+/u).map(foldSearchText).filter(Boolean).map(escapeLiteral);
  if (!text || !terms.length) return;
  const folded = foldSearchText(text);
  const hit = new RegExp(terms.join("\\s+"), "iu").exec(folded)
    ?? (terms.length > 1 ? new RegExp(terms.join("|"), "iu").exec(folded) : null);
  if (!hit) return;

  return originalSearchRange(text, folded, { start: hit.index, end: hit.index + hit[0].length });
}

export function searchSnippet(body: string | undefined, query: string): RecordSearchSnippet | undefined {
  if (!body) return;
  const hit = searchHitRange(body, query);
  if (!hit) return;
  const { start, end } = hit;
  const before = flatten(body.slice(0, start)).trimStart();
  const after = flatten(body.slice(end)).trimEnd();
  const left = characters.segment(before);
  const right = characters.segment(after);
  let lo = before.length;
  let hi = 0;
  for (let i = 0; i < 36 && lo > 0; i++) lo = left.containing(lo - 1)!.index;
  for (let i = 0; i < 36 && hi < after.length; i++) hi += right.containing(hi)!.segment.length;
  return {
    before: (lo > 0 ? "…" : "") + before.slice(lo),
    match: flatten(body.slice(start, end)),
    after: after.slice(0, hi) + (hi < after.length ? "…" : ""),
  };
}
