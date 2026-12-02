const characters = new Intl.Segmenter();
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "");
const escapeLiteral = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const flatten = (text: string) => text.replace(/\s+/gu, " ");

export interface RecordSearchSnippet { before: string; match: string; after: string }

export interface SearchHitRange { start: number; end: number }

/** Prefer a continuous hit, then the first body word. Offsets refer to the unmodified body. */
export function searchHitRange(text: string, query: string): SearchHitRange | undefined {
  const terms = query.split(/\s+/u).map(fold).filter(Boolean).map(escapeLiteral);
  if (!text || !terms.length) return;
  const folded = fold(text);
  const hit = new RegExp(terms.join("\\s+"), "iu").exec(folded)
    ?? (terms.length > 1 ? new RegExp(terms.join("|"), "iu").exec(folded) : null);
  if (!hit) return;

  let start = hit.index;
  let end = start + hit[0].length;
  if (folded !== text) {
    // Decomposition and removed marks change UTF-16 offsets. Map back before aligning graphemes.
    let index = 0;
    let offset = 0;
    for (const segment of text) {
      const next = offset + fold(segment).length;
      if (offset <= hit.index && hit.index < next) start = index;
      if (next >= hit.index + hit[0].length) {
        end = index + segment.length;
        break;
      }
      offset = next;
      index += segment.length;
    }
  }

  const segments = characters.segment(text);
  start = segments.containing(start)!.index;
  const last = segments.containing(end - 1)!;
  end = last.index + last.segment.length;
  return { start, end };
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
