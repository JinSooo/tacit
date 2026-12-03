export type Fields = Record<string, unknown>;
export const object = (value: unknown): Fields | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : null;
export const recordId = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const pageRef = /^p[1-9]\d{0,15}$/;
export const quoteLimit = 240;

export type SourcePage = {
  ref: string; record_id: string; version_id: string; content_hash: string;
  body_range: { start: number; end: number; total: number };
  source: string; t_start: string; title: string; body: string;
};
export type ReadPage = Omit<SourcePage, "body" | "title">;
export type Citation = {
  ref: string; quote: string;
  check: "matched" | "unread_ref" | "ambiguous_ref" | "invalid_quote" | "quote_not_on_page";
  quote_range?: { start: number; end: number };
  occurrences?: number;
  context?: string;
};
export type Evidence = {
  read_pages: ReadPage[];
  found_reference_ids: string[];
  citations: Record<string, Citation[]>;
};
export type Verdict = { accepted: number[]; reason: string };

export function sourcePage(response: Fields): SourcePage | null {
  const r = object(response.item), range = object(r?.body_range);
  if (response.kind !== "record" || !r || typeof r.body !== "string"
      || typeof r.record_id !== "string" || !recordId.test(r.record_id)
      || typeof r.version_id !== "string" || !recordId.test(r.version_id)
      || typeof r.content_hash !== "string" || !/^[\da-f]{64}$/.test(r.content_hash) || !range) return null;
  const { start, end, total } = range;
  if (typeof start !== "number" || typeof end !== "number" || typeof total !== "number"
      || ![start, end, total].every(Number.isSafeInteger) || start < 0 || end > total
      || end - start !== Array.from(r.body).length) return null;
  // A full page from an older hub may have no room for a short label.
  const ref = typeof response.citation_ref === "string" && pageRef.test(response.citation_ref)
    ? response.citation_ref : `${r.version_id}@${start}`;
  return { ref, record_id: r.record_id, version_id: r.version_id, content_hash: r.content_hash,
    body_range: { start, end, total }, source: typeof r.source === "string" ? r.source : "",
    t_start: typeof r.t_start === "string" ? r.t_start : "", title: typeof r.title === "string" ? r.title : "", body: r.body };
}

function matchCitation(input: unknown, pages: SourcePage[]): Citation {
  const row = object(input), ref = typeof row?.ref === "string" ? row.ref : "", quote = typeof row?.quote === "string" ? row.quote : "";
  const matches = pages.filter(p => p.ref === ref), page = matches[0];
  if (!page) return { ref, quote, check: "unread_ref" };
  if (matches.some(p => p.record_id !== page.record_id || p.version_id !== page.version_id || p.content_hash !== page.content_hash
    || p.body_range.start !== page.body_range.start || p.body !== page.body)) return { ref, quote, check: "ambiguous_ref" };
  const length = Array.from(quote).length;
  if (!quote.trim() || length > quoteLimit) return { ref, quote, check: "invalid_quote" };
  const index = page.body.indexOf(quote);
  if (index < 0) return { ref, quote, check: "quote_not_on_page" };
  const offsets = [index];
  for (let at = page.body.indexOf(quote, index + 1); at >= 0; at = page.body.indexOf(quote, at + 1)) offsets.push(at);
  const start = page.body_range.start + Array.from(page.body.slice(0, index)).length;
  // Keep context bounded even for a short word repeated throughout a long page. Each excerpt is an actual occurrence.
  const witnesses = [...new Set([index, offsets[Math.floor(offsets.length / 2)]!, offsets.at(-1)!])];
  const excerpts = witnesses.map(at => {
    const before = Array.from(page.body.slice(0, at)), after = Array.from(page.body.slice(at + quote.length));
    return (before.length > 240 ? "…" : "") + before.slice(-240).join("") + quote + after.slice(0, 240).join("") + (after.length > 240 ? "…" : "");
  });
  return { ref, quote, check: "matched", occurrences: offsets.length,
    ...(offsets.length === 1 ? { quote_range: { start, end: start + length } } : {}),
    context: [Array.from(page.title).slice(0, 120).join(""), ...new Set(excerpts)].filter(Boolean).join("\n") };
}

export function collectEvidence(fields: string[], submitted: Fields | null, pages: SourcePage[], found: Set<string>, approved: string[]): Evidence {
  return {
    read_pages: pages.map(({ body, title, ...identity }) => identity),
    found_reference_ids: approved.filter(id => found.has(id)),
    citations: Object.fromEntries(fields.map(field => {
      const entries = submitted?.[field];
      return [field, Array.isArray(entries) ? entries.map(entry => matchCitation(entry, pages)) : []];
    })),
  };
}

export function reviewCandidates(evidence: Evidence, field: string) {
  return (evidence.citations[field] ?? []).flatMap((c, i) => {
    if (c.check !== "matched") return [];
    const p = evidence.read_pages.find(p => p.ref === c.ref);
    return p ? [{ number: i + 1, source: p.source, time: p.t_start, quote: c.quote, occurrences: c.occurrences, context: c.context }] : [];
  });
}

/** Reuse only the excerpts that were checked during the original run. A missing trace cannot be reconstructed. */
export function savedEvidence(input: unknown, fields: string[]): Evidence {
  const e = object(input), citations = object(e?.citations);
  if (!e || !Array.isArray(e.read_pages) || !Array.isArray(e.found_reference_ids) || !citations
      || !fields.every(field => Array.isArray(citations[field]))) throw new Error("新版结果缺少原始引用核对记录");
  const result = e as Evidence;
  for (const field of fields) for (const c of result.citations[field]!) {
    if (!c || typeof c.ref !== "string" || typeof c.quote !== "string" || typeof c.check !== "string") throw new Error("保存的引用格式无效");
    if (c.check === "matched") {
      const page = result.read_pages.find(p => p.ref === c.ref);
      if (!page || !c.quote.trim() || !c.context?.includes(c.quote)) throw new Error("保存的引文缺少已读原文依据");
      const span = c.quote_range;
      const positionsOK = span ? span.end - span.start === Array.from(c.quote).length && span.start >= page.body_range.start && span.end <= page.body_range.end
        : typeof c.occurrences === "number" && Number.isSafeInteger(c.occurrences) && c.occurrences > 1;
      if (!positionsOK) throw new Error("保存的引文与原始页范围不符");
    }
  }
  return result;
}

export function parseVerdict(value: unknown, allowed: Set<number>): Verdict | null {
  const v = object(value);
  if (!v || typeof v.reason !== "string" || !v.reason.trim() || !Array.isArray(v.accepted)
      || !v.accepted.every(i => typeof i === "number" && allowed.has(i))) return null;
  return { accepted: [...new Set<number>(v.accepted)], reason: v.reason };
}
