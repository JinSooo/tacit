import { api, RequestError } from "../api";
import { passages, type PassagePage } from "../record/passages";
import type { RecordPage, TimelinePage } from "../backendTypes";
import { localDayBounds, shiftDay, toDayKey } from "../dates";
import { activityKey, groupTimelineDays, type LocatedItem } from "../localTimeline";
import type { QuoteMark } from "./quoteMarks";
import { recordSnippet, type SearchHit, type SearchRecord } from "./snippet";

export type SearchFilter = { days?: { first: string; last: string }; source?: string; project?: string };
export type SearchPart = "timeline" | "records";

export function dayBounds(first: string, last: string) {
  const [start] = localDayBounds(first);
  const [, end] = localDayBounds(last);
  return { from: new Date(start).toISOString(), to: new Date(end - 1).toISOString() };
}

export function bounds(filter: SearchFilter) {
  return { ...(filter.days && dayBounds(filter.days.first, filter.days.last)), ...(filter.source && { source: filter.source }) };
}

export function independentFailure(error: unknown) {
  return error instanceof RequestError && ([500, 502, 503, 504].includes(error.status) || error.status === 0 && error.reason === "timed_out");
}

async function timelinePage(q: string, filter: SearchFilter, signal: AbortSignal, cursor?: string | null): Promise<TimelinePage> {
  const from = filter.days && shiftDay(filter.days.first, -1);
  let before = cursor ?? (filter.days && shiftDay(filter.days.last, 2));
  while (true) {
    const page = await api.timeline({ q }, before);
    signal.throwIfAborted();
    const days = page.days.flatMap(day => {
      const items = day.items.filter(item => {
        const local = toDayKey(new Date(item.t_start));
        return (!filter.source || item.sources.includes(filter.source))
          && (!filter.project || item.project_id === filter.project)
          && (!filter.days || local >= filter.days.first && local <= filter.days.last);
      });
      return items.length ? [{ ...day, items }] : [];
    });
    const next = from && (page.days.at(-1)?.date ?? from) < from ? null : page.next_cursor;
    if (days.length || !next || next === before) return { days, next_cursor: next === before ? null : next };
    before = next;
  }
}

export async function projectMembers<T extends { t_start: string; corrects?: string | null; sync_copy?: boolean }>(
  rows: T[], project: string | undefined, recordID: (row: T) => string, signal: AbortSignal,
) {
  if (!project) return rows;
  rows = rows.filter(row => !row.sync_copy);
  if (!rows.length) return rows;
  // A handwritten correction belongs to its original project even when it was written on a later day.
  const corrected = [...new Set(rows.flatMap(row => row.corrects ? [row.corrects] : []))];
  const originals = new Map(await Promise.all(corrected.map(async id => [id, (await api.record(id))?.t_start] as const)));
  signal.throwIfAborted();
  const days = [...new Set(rows.map(row => toDayKey(new Date(originals.get(recordID(row)) ?? row.t_start))))];
  const pages = await Promise.all(days.map(day => api.historyGroups(day)));
  signal.throwIfAborted();
  const members = new Set(pages.flatMap(page => page.segments.flatMap(segment => segment.thread?.project_id === project ? segment.record_ids : [])));
  return rows.filter(row => members.has(recordID(row)));
}

async function recordPage(q: string, filter: SearchFilter, signal: AbortSignal, cursor: string | null | undefined, preferLive: boolean): Promise<RecordPage<SearchHit>> {
  let offline = false;
  do {
    const page = await api.searchRecords(q, cursor, filter.days || filter.source ? bounds(filter) : undefined, preferLive);
    signal.throwIfAborted();
    offline ||= !!page.offline;
    const rows = await projectMembers(page.records, filter.project, row => row.corrects ?? row.id, signal);
    const next = page.next_cursor === cursor ? null : page.next_cursor;
    if (rows.length || !next) return { records: rows, next_cursor: next, offline };
    cursor = next;
  } while (cursor);
  return { records: [], next_cursor: null, offline };
}

export interface SearchResults {
  days: TimelinePage["days"];
  records: SearchRecord[];
  offline?: boolean;
  activityCursor?: string | null;
  recordCursor?: string | null;
  missing: SearchPart[];
}

async function optionalPage<T>(part: SearchPart, read?: () => Promise<T>) {
  if (!read) return {};
  try { return { page: await read() }; }
  catch (error) {
    if (!independentFailure(error) && !(part === "timeline" && error instanceof RequestError
      && error.status === 0 && error.reason === "background_unavailable")) throw error;
    return { part, error };
  }
}

export async function searchBatch(q: string, filter: SearchFilter, signal: AbortSignal, previous?: SearchResults,
  options: { preferLive?: boolean; onSyncMatch?: (result: SearchResults) => void } = {}): Promise<SearchResults> {
  const needs = (part: SearchPart, cursor?: string | null) => !previous || (previous.missing.length ? previous.missing.includes(part) : !!cursor);
  const originals = optionalPage("records", needs("records", previous?.recordCursor)
    ? () => recordPage(q, filter, signal, previous?.recordCursor, !!options.preferLive) : undefined).then(result => {
    let preview: SearchRecord[] | undefined;
    if (!signal.aborted && options.onSyncMatch && result.page?.offline && result.page.records.some(row => row.sync_copy)) {
      preview = searchRecords(result.page.records, q);
      options.onSyncMatch({ days: [], records: preview, offline: true, missing: [] });
    }
    return { ...result, preview };
  });
  const [activity, original] = await Promise.all([
    optionalPage("timeline", q && needs("timeline", previous?.activityCursor) ? () => timelinePage(q, filter, signal, previous?.activityCursor) : undefined),
    originals,
  ]);
  signal.throwIfAborted();
  const offline = original.page?.offline ?? previous?.offline;
  if (activity.error && !independentFailure(activity.error) && !offline) throw activity.error;
  if (!previous && !activity.page && !original.page) throw activity.error ?? original.error;
  const days = new Map((previous?.days ?? []).map(day => [day.date, day]));
  for (const day of activity.page?.days ?? []) {
    const byID = new Map([...(days.get(day.date)?.items ?? []), ...day.items].map(item => [activityKey(item, day.date), item]));
    days.set(day.date, { ...day, items: [...byID.values()] });
  }
  const records = new Map((previous?.records ?? []).map(record => [record.id, record]));
  for (const record of original.preview ?? searchRecords(original.page?.records ?? [], q)) records.set(record.id, record);
  return {
    days: [...days.values()], records: [...records.values()],
    offline,
    activityCursor: activity.page ? activity.page.next_cursor : previous?.activityCursor,
    recordCursor: original.page ? original.page.next_cursor : previous?.recordCursor,
    missing: [activity.part, original.part].filter(part => part !== undefined),
  };
}

function searchRecords(rows: SearchHit[], query: string): SearchRecord[] {
  return rows.map(hit => {
    const { body: _body, search_snippet: _excerpt, participant_match, ...record } = hit;
    return { ...record, passage: participant_match, snippet: recordSnippet(hit, query) };
  });
}

export interface SearchGroup { items: LocatedItem[]; records: SearchRecord[] }

export function searchGroups(result?: SearchResults) {
  const byDay = new Map<string, SearchGroup>();
  for (const { date, items } of groupTimelineDays(result?.days ?? [])) byDay.set(date, { items, records: [] });
  for (const record of result?.records ?? []) {
    const date = toDayKey(new Date(record.t_start));
    const group = byDay.get(date) ?? { items: [], records: [] };
    group.records.push(record);
    byDay.set(date, group);
  }
  return [...byDay].sort(([a], [b]) => b.localeCompare(a));
}

export async function excerptPage(q: string, filter: SearchFilter, scope: number, signal: AbortSignal, cursor?: string): Promise<PassagePage> {
  do {
    const page = await passages.list({ q, ...bounds(filter) }, scope, cursor);
    signal.throwIfAborted();
    const rows = await projectMembers(page.passages, filter.project, item => item.record_id, signal);
    const next = page.next_cursor === cursor ? null : page.next_cursor;
    if (rows.length || !next) return { passages: rows, next_cursor: next };
    cursor = next;
  } while (cursor);
  return { passages: [], next_cursor: null };
}

export async function markPage(q: string, filter: SearchFilter, generation: number, signal: AbortSignal, cursor?: string): Promise<{
  marks: QuoteMark[]; next_cursor: string | null;
}> {
  do {
    const page = await api.listQuoteMarks({ q, ...bounds(filter) }, generation, cursor);
    signal.throwIfAborted();
    const marks = await projectMembers(page.marks, filter.project, mark => mark.record_id, signal);
    const next = page.next_cursor === cursor ? null : page.next_cursor;
    if (marks.length || !next) return { marks, next_cursor: next };
    cursor = next;
  } while (cursor);
  return { marks: [], next_cursor: null };
}
