/// <reference lib="esnext.temporal" />
import { isValidTimeZone } from "./hub-json.ts";
import type { AskEvidence, AskQuery } from "./ask.ts";
import type { HubDB } from "./db.ts";
import { excludedDistillRoot } from "./distill/segment-exclusion.ts";
import { InputError } from "./input-error.ts";
import { localDayStart, localDayStartAt } from "./local-date.ts";
import { QuoteMarks } from "./quote-marks.ts";
import { recordSearchExcerpt } from "./record-search.ts";
import { SKELETON_SOURCES } from "./record-sources.ts";
import contract from "./ask-contract.json";

export type AskScope = { from?: string; to?: string; source?: string; marked_only?: boolean; time_zone?: string };

// Mac sends the same inclusive instants it uses for ordinary search, including its UTC offsets.
// In particular, neither UTC midnight nor the hub's midnight necessarily starts the selected day.
function instant(value: unknown): value is string {
  return typeof value === "string"
    && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)
    && localDayStart(value.slice(0, 10)) !== null && Number.isFinite(Date.parse(value));
}

export function parseAskScope(raw: unknown): AskScope | undefined {
  if (raw === undefined) return;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new InputError("scope 无效");
  const { from, to, source, marked_only, time_zone } = raw as Record<string, unknown>;
  if (Object.keys(raw).some(key => !["from", "to", "source", "marked_only", "time_zone"].includes(key))
      || (from !== undefined || to !== undefined) && (!instant(from) || !instant(to) || Date.parse(from) > Date.parse(to))
      || source !== undefined && (typeof source !== "string" || source.length > 96 || !/^[a-z0-9_]+(?:\.[a-z0-9_]+)+$/.test(source))
      || marked_only !== undefined && typeof marked_only !== "boolean"
      || time_zone !== undefined && !isValidTimeZone(time_zone)
      || from === undefined && source === undefined && !marked_only && !time_zone) throw new InputError("scope 无效");
  // Keep the existing unfiltered timeline path when both devices agree on the day.
  if (!from && !source && !marked_only && time_zone === Intl.DateTimeFormat().resolvedOptions().timeZone) return;
  return raw as AskScope;
}

/** Model dates are inclusive local days. Intersect both rounds and the timeline request before reading. */
export function applyAskScope(query: AskQuery, scope?: AskScope): AskQuery | null {
  if (!scope) return query;
  if (scope.source && query.source && scope.source !== query.source) return null;
  const midnight = (date: string, next: boolean) => {
    if (scope.time_zone) {
      return Temporal.PlainDate.from(date).add({ days: next ? 1 : 0 }).toZonedDateTime(scope.time_zone).epochMilliseconds;
    }
    const start = localDayStart(date)!;
    return next ? localDayStartAt(start, 1) : start;
  };
  const from = Math.max(scope.from ? Date.parse(scope.from) : -Infinity, query.from ? midnight(query.from, false) : -Infinity);
  const to = Math.min(scope.to ? Date.parse(scope.to) : Infinity, query.to ? midnight(query.to, true) - 1 : Infinity);
  if (from > to) return null;
  return {
    keywords: query.keywords,
    from: Number.isFinite(from) ? new Date(from).toISOString() : null,
    to: Number.isFinite(to) ? new Date(to).toISOString() : null,
    source: scope.source ?? query.source,
  };
}

/** Removing a mark while the model is working does not change the underlying record's revision. */
export function withdrawnAskMark(hub: HubDB, marks: ReadonlySet<string>) {
  if (!marks.size) return false;
  return !!hub.db.prepare("SELECT 1 FROM json_each(?) m WHERE NOT EXISTS (SELECT 1 FROM quote_marks WHERE id=m.value) LIMIT 1")
    .get(JSON.stringify([...marks]));
}

/** A mark authorizes its selected characters only, never the surrounding body, title or segment summary. */
export function markedEvidence(hub: HubDB, query: AskQuery, existing: AskEvidence[]) {
  const { perQuery, quoteChars } = contract.rules;
  const fields: Record<string, string> = { q: query.keywords };
  if (query.from) fields.from = query.from;
  if (query.to) fields.to = query.to;
  if (query.source) fields.source = query.source;
  const excerpt = recordSearchExcerpt(hub, query.keywords.split(/\s+/).filter(Boolean));
  const seen = new Set(existing.map(item => item.mark_id));
  const marks = new QuoteMarks(hub);
  const added: AskEvidence[] = [];
  let partial = false;
  for (let page = 0; page < contract.rules.maxLookupPages; page++) {
    const result = marks.list(fields);
    for (const mark of result.marks) {
      if (seen.has(mark.id) || SKELETON_SOURCES.has(mark.source) || excludedDistillRoot(hub, mark.record_id)) continue;
      if (added.length >= perQuery) return { added, partial: true };
      const text = mark.text.replace(/\s+/g, " ").trim();
      const clipped = Array.from(text).length > quoteChars;
      partial ||= clipped;
      added.push({
        n: existing.length + added.length + 1, id: "v:" + mark.version_id, record_id: mark.record_id,
        version_id: mark.version_id, mark_id: mark.id, title: "", source: mark.source, t_start: mark.t_start,
        quote: clipped ? excerpt("", text) ?? "" : text,
      });
    }
    if (!result.next_cursor) return { added, partial };
    fields.cursor = result.next_cursor;
  }
  return { added, partial: true };
}
