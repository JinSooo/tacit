import type { DayView, RecordSummary, TimelineDay, TimelineItem } from "./backendTypes";
import { dayKeyFormatter, localDayBounds, shiftDay, shiftMonth, toDayKey } from "./dates";

const hour = 3_600_000;
const zonedInstant = /(?:Z|[+-]\d{2}:\d{2})$/i;

export type LocatedItem = TimelineItem & { canonicalDate: string };

type DayReader = (date: string) => Promise<DayView | null>;
interface DayReadOptions {
  readDay: DayReader;
  readTimeZone: () => Promise<string | undefined>;
  signal?: AbortSignal;
  remote?: boolean;
  offline?: boolean;
  canonicalDay?: string;
  now?: number;
}

function bounds(page: DayView | null): [number, number] | undefined {
  if (!page?.day_start || !page.day_end || !zonedInstant.test(page.day_start) || !zonedInstant.test(page.day_end)) return;
  const first = Date.parse(page.day_start), last = Date.parse(page.day_end);
  if (first < last) return [first, last];
}

export function segmentKey(date: string, id: string) {
  return date + "/" + id;
}

export function itemLocalDay(item: TimelineItem, canonicalDate: string) {
  const start = Date.parse(item.t_start);
  return Number.isFinite(start) ? toDayKey(new Date(start)) : canonicalDate;
}

export function groupTimelineDays(days: TimelineDay[], ascending = false) {
  const groups = new Map<string, Map<string, LocatedItem>>();
  for (const { date, items } of days) {
    for (const item of items) {
      const day = itemLocalDay(item, date);
      const group = groups.get(day) ?? new Map();
      group.set(segmentKey(date, item.id), { ...item, canonicalDate: date });
      groups.set(day, group);
    }
  }
  const order = ascending ? 1 : -1;
  return [...groups].sort(([a], [b]) => order * a.localeCompare(b)).map(([date, items]) => ({
    date, items: [...items.values()].sort((a, b) => order * (Date.parse(a.t_start) - Date.parse(b.t_start)) || a.id.localeCompare(b.id)),
  }));
}

export function canonicalRange(from: string, to: string, timeZone: string | undefined) {
  const keyAt = dayKeyFormatter(timeZone);
  return keyAt ? { from: keyAt(localDayBounds(from)[0]), to: keyAt(localDayBounds(to)[1] - 1) } : { from, to };
}

export async function recordTimelineFocus(id: string, reader: {
  timelineLocation: (id: string) => Promise<{ date: string; segment_id: string | null }>;
  day: DayReader;
  record: (id: string) => Promise<RecordSummary | null>;
}, knownRecord?: RecordSummary) {
  const location = await reader.timelineLocation(id);
  const canonicalDay = location.date;
  const segment = location.segment_id;
  const page = segment ? await reader.day(canonicalDay) : null;
  const item = segment && page?.detail?.items?.find(item => item.id === segment);
  const recordId = knownRecord?.corrects || id;
  const original = item ? null : knownRecord && !knownRecord.corrects ? knownRecord : await reader.record(recordId);
  const start = Date.parse(item ? item.t_start : original?.t_start ?? "");
  const day = Number.isFinite(start) ? toDayKey(new Date(start)) : canonicalDay;
  return { day, ...(day !== canonicalDay && { canonicalDay }), record: recordId, ...(segment && { segment }) };
}

function datesBetween(from: string, to: string) {
  const dates: string[] = [];
  for (let date = from; date <= to; date = shiftDay(date, 1)) dates.push(date);
  return dates;
}

function candidateDates(start: number, end: number, keyAt?: (instant: number) => string) {
  // If the Hub is offline, bound civil keys by the IANA offset extremes (UTC−12 to UTC+14).
  const first = keyAt?.(start) ?? new Date(start - 12 * hour).toISOString().slice(0, 10);
  const last = keyAt?.(end - 1) ?? new Date(end - 1 + 14 * hour).toISOString().slice(0, 10);
  return datesBetween(first, last);
}

function publishedItems(page: DayView) {
  return (page.detail?.items ?? []).filter(item => Array.isArray(item.record_ids));
}

function overviewLines(items: LocatedItem[]) {
  const lines = new Map<string, string>();
  for (const item of items) {
    const source = (item.description?.trim() || item.title.trim()).replace(/\s+/gu, " ");
    const first = source.match(/^.*?(?:[。！？!?]|\.(?=\s|$)|$)/u)?.[0] ?? source;
    const chars = Array.from(first);
    const line = chars.length > 80 ? chars.slice(0, 79).join("") + "…" : first;
    if (!line) continue;
    const key = line.normalize("NFKC").replace(/[。！？.!?…]+$/u, "").toLowerCase();
    if (!lines.has(key)) lines.set(key, line);
    if (lines.size === 4) break;
  }
  return [...lines.values()];
}

export async function readLocalTimeline(day: string, options: DayReadOptions) {
  const { readDay, signal, remote, offline, canonicalDay } = options;
  const [start, end] = localDayBounds(day);
  const primary = await readDay(day);
  signal?.throwIfAborted();
  const baseBounds = bounds(primary);
  const belongs = (item: TimelineItem) => {
    const at = Date.parse(item.t_start);
    return start <= at && at < end;
  };
  const baseItems = primary ? publishedItems(primary) : [];
  const spillsEarlier = baseItems.some(item => Date.parse(item.t_start) < start);
  const spillsLater = baseItems.some(item => Date.parse(item.t_start) >= end);
  // Fresh pages carry exact boundaries. Status is needed for a missing page or a legacy remote row.
  const keyAt = !baseBounds && (!primary || remote || spillsEarlier || spillsLater) && !offline
    ? dayKeyFormatter(await options.readTimeZone().catch(() => undefined)) : undefined;
  signal?.throwIfAborted();
  const candidates = start < end ? candidateDates(start, end, keyAt).filter(date => {
    if (date === day) return false;
    if (baseBounds) return date < day ? start < baseBounds[0] || spillsLater : end > baseBounds[1] || spillsEarlier;
    return !primary || !!keyAt || spillsEarlier || spillsLater || offline;
  }) : [];
  if (canonicalDay && canonicalDay !== day && !candidates.includes(canonicalDay)) candidates.push(canonicalDay);
  const neighbors = (await Promise.all(candidates.map(readDay))).filter((page): page is DayView => !!page);
  signal?.throwIfAborted();
  const pages = [...(primary ? [primary] : []), ...neighbors];
  if (!pages.length) return null;

  const now = options.now ?? Date.now();
  const legacyToday = keyAt?.(now) ?? (!offline ? toDayKey(new Date(now)) : undefined);
  const rows = new Map<string, { item: LocatedItem; draft: boolean }>();
  const freshDraftDays = new Set<string>();
  for (const page of pages) {
    for (const item of publishedItems(page).filter(belongs)) {
      const key = segmentKey(page.date, item.id);
      if (!rows.has(key)) rows.set(key, { item: { ...item, canonicalDate: page.date }, draft: false });
    }
  }
  for (const page of pages) {
    const interval = bounds(page);
    if (interval ? now < interval[0] || now >= interval[1] : page.date !== legacyToday) continue;
    for (const item of (page.drafts ?? []).filter(belongs)) {
      const key = segmentKey(page.date, item.id);
      if (rows.has(key)) continue;
      rows.set(key, { item: { ...item, canonicalDate: page.date }, draft: true });
      freshDraftDays.add(page.date);
    }
  }
  const ordered = [...rows.values()].sort((a, b) => Date.parse(a.item.t_start) - Date.parse(b.item.t_start) || a.item.id.localeCompare(b.item.id));
  const polished = ordered.filter(row => !row.draft).map(row => row.item);
  const matchingBounds = baseBounds ? start === baseBounds[0] && end === baseBounds[1]
    : !keyAt || keyAt(start) === day && keyAt(end - 1) === day && keyAt(start - 1) !== day && keyAt(end) !== day;
  const preserveOverview = !!primary && matchingBounds && baseItems.every(belongs) && ordered.every(row => row.item.canonicalDate === day);
  const relevant = pages.filter(page => {
    const interval = bounds(page);
    return interval ? interval[0] < end && interval[1] > start : page.date === day || candidates.includes(page.date);
  });
  const cutoffs = relevant.flatMap(page => {
    const value = page.detail?.cutoff;
    return value && Number.isFinite(Date.parse(value)) ? [value] : [];
  });
  const absoluteChapters = polished.filter(item => Date.parse(item.t_end) > Date.parse(item.t_start))
    .map(item => ({ t_start: item.t_start, t_end: item.t_end, text: item.title }));
  return {
    rows: ordered.reverse(),
    overview: preserveOverview ? primary.detail?.summary : undefined,
    overviewLines: preserveOverview ? [] : overviewLines(polished),
    cutoff: cutoffs.sort((a, b) => Date.parse(b) - Date.parse(a))[0],
    chapters: absoluteChapters.length ? absoluteChapters : preserveOverview ? primary.detail?.timeline : undefined,
    omitted: [...new Set(relevant.flatMap(page => page.detail?.omitted_record_ids ?? []))],
    failed: relevant.some(page => page.failed),
    canonicalDays: relevant.map(page => page.date),
    catchUpDay: [...freshDraftDays][0],
    aligned: matchingBounds,
    legacyFold: preserveOverview && primary.drafts === undefined,
  };
}

export async function readLocalActiveDays(month: string, options: {
  readDay: DayReader;
  readTimeZone: () => Promise<string | undefined>;
  activeDays: (month: string) => Promise<string[]>;
  latestRecordDay: (from: string, to: string) => Promise<string | null>;
  signal: AbortSignal;
  offline?: boolean;
  aligned?: boolean;
}) {
  const { offline, aligned, signal, activeDays, readDay, latestRecordDay } = options;
  const keyAt = offline ? undefined : dayKeyFormatter(await options.readTimeZone().catch(() => undefined));
  signal.throwIfAborted();
  const first = month + "-01";
  const last = shiftDay(shiftMonth(month, 1) + "-01", -1);
  const [start] = localDayBounds(first);
  const [, end] = localDayBounds(last);
  const days = datesBetween(first, last);
  if (keyAt ? days.every(day => {
    const [from, to] = localDayBounds(day);
    return keyAt(from) === day && keyAt(to - 1) === day && keyAt(from - 1) !== day && keyAt(to) !== day;
  }) : !offline && aligned !== false) return activeDays(month);

  const canonicalMonths = [...new Set(candidateDates(start, end, keyAt).map(day => day.slice(0, 7)))];
  const canonicalDays = new Set((await Promise.all(canonicalMonths.map(activeDays))).flat());
  const active = new Set<string>();
  // The records endpoint uses absolute bounds and preserves the backend's existing visibility rules.
  if (!offline) {
    for (let until = end; until > start;) {
      signal.throwIfAborted();
      const found = await latestRecordDay(new Date(start).toISOString(), new Date(until - 1).toISOString());
      if (!found) break;
      const [next] = localDayBounds(found);
      if (next >= until || next < start) break;
      active.add(found);
      until = next;
    }
  }
  // A day can contain a segment whose original record began on the previous day.
  const unchecked = new Set(days.filter(day => !active.has(day)).flatMap(day => candidateDates(...localDayBounds(day), keyAt)));
  const pages = await Promise.all([...canonicalDays].filter(day => unchecked.has(day)).map(readDay));
  signal.throwIfAborted();
  const now = Date.now();
  for (const page of pages) {
    if (!page) continue;
    const interval = bounds(page);
    const fresh = interval ? interval[0] <= now && now < interval[1] : !offline && page.date === (keyAt?.(now) ?? toDayKey());
    for (const item of [...publishedItems(page), ...(fresh ? page.drafts ?? [] : [])]) {
      const day = itemLocalDay(item, page.date);
      if (day.startsWith(month)) active.add(day);
    }
    if (page.detail?.summary && (interval
      ? localDayBounds(page.date)[0] === interval[0] && localDayBounds(page.date)[1] === interval[1]
      : page.date === keyAt?.(localDayBounds(page.date)[0])) && page.date.startsWith(month)) active.add(page.date);
  }
  return [...active].sort();
}
