import type { DayView, RecordSummary, TimelineDay, TimelineItem } from "./backendTypes";
import { dayKeyFormatter, localDayBounds, shiftDay, shiftMonth, toDayKey } from "./dates";

const hour = 3_600_000;
const zonedInstant = /(?:Z|[+-]\d{2}:\d{2})$/i;

export type LocatedItem = TimelineItem & { canonicalDate: string };

type DayReader = (date: string, skipMissingSync?: boolean) => Promise<DayView | null>;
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

export function activityKey(item: Pick<TimelineItem, "id" | "t_start">, canonicalDate: string) {
  const start = Date.parse(item.t_start);
  return JSON.stringify([item.id, Number.isFinite(start) ? start : canonicalDate]);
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
      const key = activityKey(item, date);
      const existing = group.get(key);
      if (!existing || date < existing.canonicalDate) {
        group.set(key, { ...item, canonicalDate: date });
      }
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
  return { day, ...(day !== canonicalDay && { canonicalDay }), record: recordId, ...(segment && { segment }), ...(item && { segmentStart: item.t_start }) };
}

function datesBetween(from: string, to: string) {
  const dates: string[] = [];
  for (let date = from; date <= to; date = shiftDay(date, 1)) dates.push(date);
  return dates;
}

function candidateDates(start: number, end: number) {
  if (end <= start) return [];
  // A stored row may have been written in a different zone. Bound its possible
  // date keys by the IANA offset extremes, even when the current zones agree.
  const first = new Date(start - 12 * hour).toISOString().slice(0, 10);
  const last = new Date(end - 1 + 14 * hour).toISOString().slice(0, 10);
  return datesBetween(first, last);
}

function publishedItems(page: DayView) {
  return (page.detail?.items ?? []).filter(item => Array.isArray(item.record_ids));
}

async function draftReader(pages: DayView[], now: number, { offline, remote, readTimeZone }: Pick<DayReadOptions, "offline" | "remote" | "readTimeZone">) {
  let legacyToday: string | undefined;
  if (!offline && pages.some(page => page.drafts?.length && !bounds(page))) {
    const keyAt = dayKeyFormatter(await readTimeZone().catch(() => undefined));
    legacyToday = keyAt?.(now) ?? (remote ? undefined : toDayKey(new Date(now)));
  }
  return (page: DayView) => {
    const interval = bounds(page);
    const fresh = interval ? interval[0] <= now && now < interval[1] : page.date === legacyToday;
    return (page.drafts ?? []).filter(item => fresh || item.late);
  };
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
  const sentences = [...lines.values()];
  const cjk = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Hangul}]/u.test(sentences.join(""));
  let remaining = cjk ? 160 : 70;
  const fitting: string[] = [];
  for (const sentence of sentences) {
    // Timeline adds terminal punctuation when a segment supplied a title.
    const text = /[。！？.!?…]$/u.test(sentence) ? sentence : sentence + ".";
    const units = cjk
      ? text.match(/[A-Za-z0-9]+(?:[._/+:\-][A-Za-z0-9]+)*|[^\s]/gu)
      : text.match(/[\p{L}\p{N}]+(?:[._/+:\-][\p{L}\p{N}]+)*/gu);
    const cost = units?.length ?? 0;
    if (cost > remaining) break;
    remaining -= cost;
    fitting.push(sentence);
  }
  return fitting;
}

export async function readLocalTimeline(day: string, options: DayReadOptions) {
  const { readDay, signal, canonicalDay } = options;
  const now = options.now ?? Date.now();
  const [start, end] = localDayBounds(day);
  const primary = await readDay(day);
  signal?.throwIfAborted();
  const belongs = (item: TimelineItem) => {
    const at = Date.parse(item.t_start);
    return start <= at && at < end;
  };
  const candidates = candidateDates(start, end).filter(date => date !== day);
  if (canonicalDay && canonicalDay !== day && !candidates.includes(canonicalDay)) candidates.push(canonicalDay);
  const neighbors = (await Promise.all(candidates.map(date => readDay(date, true)))).filter((page): page is DayView => !!page);
  signal?.throwIfAborted();
  const pages = [...(primary ? [primary] : []), ...neighbors].sort((a, b) => a.date.localeCompare(b.date));
  if (!pages.length) return null;

  const drafts = await draftReader(pages, now, options);
  signal?.throwIfAborted();
  const rows = new Map<string, { item: LocatedItem; draft: boolean }>();
  // Reuse the adjacent pages already fetched for timezone conversion. Never include
  // their rows in the overview, activity strip, chapters or organize requests.
  const adjacent = new Map<string, { item: LocatedItem; draft: boolean }>();
  const previous = localDayBounds(shiftDay(day, -1))[0], following = localDayBounds(shiftDay(day, 1))[1];
  function keepAdjacent(item: TimelineItem, date: string, draft: boolean) {
    const at = Date.parse(item.t_start);
    if (!(previous <= at && at < following)) return;
    const key = activityKey(item, date);
    if (!adjacent.has(key)) adjacent.set(key, { item: { ...item, canonicalDate: date }, draft });
  }
  const freshDraftDays = new Set<string>();
  for (const page of pages) {
    for (const item of publishedItems(page)) {
      if (!belongs(item)) { keepAdjacent(item, page.date, false); continue; }
      const key = activityKey(item, page.date);
      if (!rows.has(key)) rows.set(key, { item: { ...item, canonicalDate: page.date }, draft: false });
    }
  }
  for (const page of pages) {
    for (const item of drafts(page)) {
      if (!belongs(item)) { keepAdjacent(item, page.date, true); continue; }
      const key = activityKey(item, page.date);
      if (rows.has(key)) continue;
      rows.set(key, { item: { ...item, canonicalDate: page.date }, draft: true });
      if (!item.late) freshDraftDays.add(page.date);
    }
  }
  const ordered = [...rows.values()].sort((a, b) => Date.parse(a.item.t_start) - Date.parse(b.item.t_start) || a.item.id.localeCompare(b.item.id));
  const polished = ordered.filter(row => !row.draft).map(row => row.item);
  const selectedDates = new Set(ordered.map(row => row.item.canonicalDate));
  const matching = pages.filter(page => {
    const interval = bounds(page);
    return interval?.[0] === start && interval[1] === end;
  });
  const owner = matching.length === 1 ? matching[0] : undefined;
  const wholeDay = owner && publishedItems(owner).every(belongs) && ordered.every(row => row.item.canonicalDate === owner.date)
    ? owner : undefined;
  const relevant = pages.filter(page => {
    const interval = bounds(page);
    return selectedDates.has(page.date) || (interval ? interval[0] < end && interval[1] > start : page.date === day);
  });
  const cutoff = wholeDay?.detail?.cutoff;
  const live = pages.find(page => freshDraftDays.has(page.date));
  const absoluteChapters = polished.filter(item => Date.parse(item.t_end) > Date.parse(item.t_start))
    .map(item => ({ t_start: item.t_start, t_end: item.t_end, text: item.title }));
  const overviewVisible = now >= end || wholeDay?.detail?.overview_closed === true;
  return {
    rows: ordered.reverse(),
    adjacent: [...adjacent.values()],
    overview: overviewVisible ? wholeDay?.detail?.summary : undefined,
    overviewLines: overviewVisible && !wholeDay ? overviewLines(polished) : [],
    cutoff: cutoff && Number.isFinite(Date.parse(cutoff)) ? cutoff : undefined,
    chapters: absoluteChapters.length ? absoluteChapters : wholeDay?.detail?.timeline,
    omitted: [...new Set(relevant.flatMap(page => page.detail?.omitted_record_ids ?? []))],
    failed: (wholeDay ?? live)?.failed === true,
    /** Some of it was organized, even if the last attempt failed. */
    reviewed: polished.length > 0 || wholeDay?.detail?.items?.every(item => Array.isArray(item.record_ids)) === true,
    canonicalDays: relevant.map(page => page.date),
    catchUpDay: [...freshDraftDays][0],
  };
}

export async function readLocalActiveDays(month: string, options: {
  readDay: DayReader;
  readTimeZone: () => Promise<string | undefined>;
  activeDays: (month: string, timeZone?: string) => Promise<{ dates: string[]; time_zone?: string }>;
  latestRecordDay: (from: string, to: string) => Promise<string | null>;
  signal: AbortSignal;
  offline?: boolean;
  remote?: boolean;
}) {
  const { offline, signal, activeDays, readDay, latestRecordDay } = options;
  const zone = offline ? undefined : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const requested = await activeDays(month, zone);
  signal.throwIfAborted();
  if (zone && requested.time_zone === zone) return requested.dates;
  const first = month + "-01";
  const last = shiftDay(shiftMonth(month, 1) + "-01", -1);
  const [start] = localDayBounds(first);
  const [, end] = localDayBounds(last);
  const days = datesBetween(first, last);
  const canonicalMonths = [...new Set(candidateDates(start, end).map(day => day.slice(0, 7)))];
  const canonicalDays = new Set((await Promise.all(canonicalMonths.map(key => key === month ? requested : activeDays(key)))).flatMap(page => page.dates));
  signal.throwIfAborted();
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
  const unchecked = new Set(days.filter(day => !active.has(day)).flatMap(day => candidateDates(...localDayBounds(day))));
  const pages = (await Promise.all([...canonicalDays].filter(day => unchecked.has(day)).map(date => readDay(date, true))))
    .filter((page): page is DayView => !!page);
  signal.throwIfAborted();
  const drafts = await draftReader(pages, Date.now(), options);
  signal.throwIfAborted();
  for (const page of pages) {
    const interval = bounds(page);
    for (const item of [...publishedItems(page), ...drafts(page)]) {
      const day = itemLocalDay(item, page.date);
      if (day.startsWith(month)) active.add(day);
    }
    if (page.detail?.summary && interval) {
      const localDate = toDayKey(new Date(interval[0]));
      const [from, to] = localDayBounds(localDate);
      if (localDate.startsWith(month) && interval[0] === from && interval[1] === to &&
          publishedItems(page).every(item => itemLocalDay(item, page.date) === localDate)) {
        active.add(localDate);
      }
    }
  }
  return [...active].sort();
}
