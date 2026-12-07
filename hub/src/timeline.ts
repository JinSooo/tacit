/// <reference lib="esnext.temporal" />
import { projectionWithdrawal } from "./devices/projection-store.ts";
import type { HubDB } from "./db.ts";
import { isValidTimeZone } from "./hub-json.ts";
import { InputError } from "./input-error.ts";
import { localDateString, localDayStart, localDayStartAt, localMonthBounds } from "./local-date.ts";
import { isReadableReviewItem, type ReviewDetail, type ReviewItem, type DraftItem } from "./distill/day-review.ts";
import { DistillStore, isTimelineItem, timelineCorrectionKey, type StoredReviewItem, type TimelineCorrections } from "./distill/store.ts";
import { redactString } from "./redact.ts";

type DayRow = { date: string; detail: string };
type TimelineDay = { date: string; items: ReviewItem[] };

const normalized = (text: string) => text.normalize("NFKC").toLowerCase();

export interface ActiveDaysOptions {
  dayItem?: (date: string, item: ReviewItem) => boolean;
  daySummaryVisible?: (date: string, detail: Partial<ReviewDetail>, visibleItems: ReviewItem[], readableItems: StoredReviewItem[]) => boolean;
  dayDraft?: (item: DraftItem) => boolean;
  recordFilter?: string;
}

export function activeDaysInMonth(hub: HubDB, month: string, options: ActiveDaysOptions = {}, timeZone?: unknown, now = Date.now()) {
  const bounds = localMonthBounds(month);
  if (!bounds) throw new InputError("month 必须是 YYYY-MM");
  if (timeZone !== undefined && !isValidTimeZone(timeZone)) throw new InputError("time_zone 必须是有效 IANA 时区");
  // Compute each midnight separately, including 23/25-hour days and skipped local dates.
  const intervals = new Map<string, [number, number]>();
  let firstDate = bounds.firstDate, lastDate = bounds.lastDate;
  const zone = typeof timeZone === "string" ? timeZone : undefined;
  if (zone) {
    const first = Temporal.PlainDate.from(firstDate);
    for (let day = first; day.month === first.month; day = day.add({ days: 1 })) {
      const start = day.toZonedDateTime(zone).epochMilliseconds;
      const end = day.add({ days: 1 }).toZonedDateTime(zone).epochMilliseconds;
      if (end > start) intervals.set(day.toString(), [start, end]);
    }
    // Saved pages use the hub zone in effect at write time. UTC-12 and UTC+14 can be two date labels apart.
    firstDate = first.subtract({ days: 2 }).toString();
    lastDate = Temporal.PlainDate.from(lastDate).add({ days: 2 }).toString();
  } else {
    for (let start = bounds.start; start < bounds.end;) {
      const end = localDayStartAt(start, 1);
      intervals.set(localDateString(start), [start, end]);
      start = end;
    }
  }

  const active = new Set<string>();
  const store = new DistillStore(hub);

  const dateInZone = (ms: number) => Temporal.Instant.fromEpochMilliseconds(ms).toZonedDateTimeISO(zone!).toPlainDate().toString();
  const dayRows = hub.db.prepare<[string, string], DayRow>(`
    SELECT d.date, d.detail FROM days d
    WHERE d.detail IS NOT NULL AND d.date BETWEEN ? AND ?
    ORDER BY d.date ASC
  `).all(firstDate, lastDate);

  for (const row of dayRows) {
    const detail = JSON.parse(row.detail) as Partial<ReviewDetail> & { items?: StoredReviewItem[] } | null;
    if (!detail || typeof detail !== "object") continue;
    const adjusted = Array.isArray(detail.items) ? store.correctedTimelineItems(row.date, detail.items) : undefined;
    const readable = adjusted ? store.readingItems(adjusted) : [];
    const visibleItems = (options.dayItem
      ? readable.filter(item => options.dayItem!(row.date, item as ReviewItem))
      : readable) as ReviewItem[];
    if (visibleItems.length) {
      if (!zone) active.add(row.date);
      else for (const item of visibleItems) {
        const start = Date.parse(item.t_start);
        if (!Number.isFinite(start)) continue;
        const date = dateInZone(start);
        if (intervals.has(date)) active.add(date);
      }
      continue;
    }
    let headingDate = row.date;
    if (zone) {
      const from = Date.parse(detail.day_start ?? "");
      if (!Number.isFinite(from)) continue;
      headingDate = dateInZone(from);
      const interval = intervals.get(headingDate);
      if (!interval || interval[0] !== from || interval[1] !== Date.parse(detail.day_end ?? "")) continue;
    }
    const rawSummary = typeof detail.summary === "string" ? detail.summary.trim() : "";
    const hiddenHeading = !!adjusted?.some(item => !isReadableReviewItem(item) && detail.summary === item.title);
    const heading = adjusted?.length && !readable.length ? "" : hiddenHeading ? "" : rawSummary;
    if (heading.length > 0 && (!options.daySummaryVisible || options.daySummaryVisible(row.date, detail, visibleItems, readable))) {
      active.add(headingDate);
    }
  }

  const filter = options.recordFilter ? ` AND ${options.recordFilter}` : "";
  const hasRecordOnDay = hub.db.prepare<[number, number], { found: number }>(
    `SELECT 1 AS found FROM records r WHERE r.t_start_ms >= ? AND r.t_start_ms < ?${filter} LIMIT 1`,
  );
  for (const [date, [start, end]] of intervals) {
    if (!active.has(date) && hasRecordOnDay.get(start, end)) active.add(date);
  }

  if (zone) {
    const todayStart = localDayStartAt(now), todayEnd = localDayStartAt(now, 1);
    if ([...intervals].some(([date, [start, end]]) => end > todayStart && start < todayEnd && !active.has(date))) {
      for (const draft of (store.dayView(localDateString(now), { now })?.drafts ?? []) as DraftItem[]) {
        if (options.dayDraft && !options.dayDraft(draft)) continue;
        const date = dateInZone(Date.parse(draft.t_start));
        if (intervals.has(date)) active.add(date);
      }
    }
  }

  return { month, dates: [...active].sort(), ...(zone && { time_zone: zone }) };
}

function matches(item: { title?: string; description?: string }, words: string[]) {
  const target = normalized(`${item.title}\n${item.description}`);
  return words.every(word => target.includes(word));
}

export function timelineDays(hub: HubDB, params: URLSearchParams, visible = (_date: string, _item: ReviewItem) => true) {
  const filters = ["project_id", "thread_id", "q"].filter(key => params.has(key));
  const project = params.get("project_id"), thread = params.get("thread_id"), q = params.get("q")?.trim();
  if (filters.length !== 1 || !(project || thread || q) ||
      (project?.length ?? 0) > 128 || (thread?.length ?? 0) > 128 || (q?.length ?? 0) > 4096) {
    throw new InputError("请提供一个有效的项目、事项或搜索词");
  }
  const before = params.get("before");
  if (before !== null && localDayStart(before) === null) throw new InputError("日期游标无效");
  const limit = Number(params.get("limit") ?? 15);
  if (!Number.isInteger(limit) || limit < 1 || limit > 31) throw new InputError("limit 必须是 1–31 个使用日");

  const words = q ? normalized(q).split(/\s+/u) : [];
  const days: TimelineDay[] = [];
  const store = new DistillStore(hub);
  const rows = hub.db.prepare<[string | null, string | null, string | null, string | null], DayRow>(`
    SELECT d.date,d.detail FROM days d
    WHERE d.detail IS NOT NULL AND (? IS NULL OR d.date<?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(d.detail,'$.items') i WHERE json_extract(i.value,'$.project_id')=?))
    ORDER BY d.date DESC`).iterate(before,before,project,project);
  for (const row of rows) {
    const detail = JSON.parse(row.detail) as { items?: StoredReviewItem[] };
    if (!Array.isArray(detail.items)) continue;
    const corrected = store.correctedTimelineItems(row.date, detail.items);
    // 标题和描述在补查出处之前就定了（含用户的修正）。按词搜时先筛掉不含这些词的段，大多数天一段都不剩，
    // 不必再为它们查记录、设备和应用名（2026-12-07 实测每次搜索约 1 秒，几乎都花在这里）。
    // 按项目筛也一样：项目归属是存好的，先筛掉别的项目的段（按事项筛要等补查出处后才知道，仍走原路）。
    const candidates = q ? corrected.filter(item => matches(item, words))
      : project ? corrected.filter(item => item.project_id === project) : corrected;
    if (!candidates.length) continue;
    const items = store.readingItems(candidates).filter(isTimelineItem).filter(item => {
      if (!visible(row.date, item)) return false;
      if (project) return item.project_id === project;
      if (thread) return "thread_id" in item && item.thread_id === thread;
      return matches(item, words);
    });
    if (!items.length) continue;
    if (days.length === limit) return { days, next_cursor: days.at(-1)!.date };
    days.push({ date: row.date, items: [...items].sort((a,b) => Date.parse(b.t_start) - Date.parse(a.t_start) || a.id.localeCompare(b.id)) });
  }
  return { days, next_cursor: null };
}

export function timelineRecord(hub: HubDB, id: string, visible = (_date: string, _item: ReviewItem) => true) {
  const record = hub.db.prepare<[string], { id: string; t_start_ms: number }>(`
    SELECT id,t_start_ms FROM records WHERE id=?`).get(hub.rootId(id) ?? id);
  if (!record) return null;
  const from = localDateString(record.t_start_ms);
  // Saved segments retain the day key under which their actions and evidence are stored, even after a time zone change.
  const days = hub.db.prepare<[string], { date: string }>(`
    SELECT owner_id AS date FROM derived_record_refs WHERE record_id=? AND kind='day' ORDER BY owner_id`).all(record.id);
  const store = new DistillStore(hub);
  for (const { date } of days) {
    const items = store.dayView(date)?.detail?.items as ReviewItem[] | undefined;
    const item = items?.filter(isTimelineItem).sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start) || a.id.localeCompare(b.id))
      .find(item => item.record_ids.includes(record.id) && visible(date, item));
    if (item) return { date, segment_id: item.id };
  }
  return { date: from, segment_id: null };
}

function findSegment(store: DistillStore, date: string, id: string): ReviewItem | null {
  const items = store.day(date)?.detail?.items;
  if (!Array.isArray(items)) return null;
  const item = (items as StoredReviewItem[]).find(item => item.id === id);
  return item && isTimelineItem(item) && item.record_ids.length > 0 ? item : null;
}

export function correctTimelineSegment(store: DistillStore, date: string, id: string, input: unknown) {
  if (localDayStart(date) === null) throw new InputError("日期无效");
  const value = input && typeof input === "object" && "description" in input ? input.description : null;
  const description = typeof value === "string" ? value.trim() : "";
  if (!description || /[\x00-\x1f\x7f]/u.test(description) || Array.from(description).length > 160) {
    throw new InputError("请写一句不超过 160 字的描述");
  }
  const text = redactString(description).text;
  return projectionWithdrawal(store.hub.db, () => {
    const item = findSegment(store,date,id);
    if (!item) return null;
    const owners = store.correctionDates(date, item);
    const prior = owners.map(owner => store.getState<TimelineCorrections>(timelineCorrectionKey(owner)));
    const revision = 1 + Math.max(...prior.map(edits => edits?.[id]?.revision ?? 0));
    // Keep the single authoritative edit on the source page.
    store.setState(timelineCorrectionKey(date), { ...prior[0], [id]: { record_ids: item.record_ids, description: text, revision } });
    return { item: { ...item, description: text } };
  });
}

export function deleteTimelineSegment(store: DistillStore, date: string, id: string, input: unknown,
                                      remove = (ids: string[]) => store.hub.deleteMany(ids)) {
  if (localDayStart(date) === null) throw new InputError("日期无效");
  const expected = input && typeof input === "object" && "record_ids" in input ? input.record_ids : null;
  if (!Array.isArray(expected) || !expected.length || expected.some(id => typeof id !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))) {
    throw new InputError("缺少有效的段内记录");
  }
  const members = new Set(expected);
  if (members.size !== expected.length) throw new InputError("段内记录不能重复");
  return store.hub.db.transaction(() => {
    const item = findSegment(store,date,id);
    if (!item) return null;
    if (item.record_ids.length !== members.size || item.record_ids.some(id => !members.has(id))) return { changed: true };
    return { deleted: remove(item.record_ids) };
  }).immediate();
}
