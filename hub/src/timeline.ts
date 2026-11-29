import { projectionWithdrawal } from "./devices/projection-store.ts";
import { toLocalIso } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { InputError } from "./input-error.ts";
import { localDayStart, localMonthBounds } from "./distill/requests.ts";
import { isReadableReviewItem, type ReviewDetail, type ReviewItem } from "./distill/day-review.ts";
import { applyTimelineCorrections, DistillStore, isTimelineItem, timelineCorrectionKey, type StoredReviewItem, type TimelineCorrections } from "./distill/store.ts";
import { redactString } from "./redact.ts";

type DayRow = { date: string; detail: string; corrections: string | null };
type TimelineDay = { date: string; items: ReviewItem[] };

const normalized = (text: string) => text.normalize("NFKC").toLowerCase();

export interface ActiveDaysOptions {
  dayItem?: (date: string, item: ReviewItem) => boolean;
  daySummaryVisible?: (date: string, detail: Partial<ReviewDetail>, visibleItems: ReviewItem[], readableItems: StoredReviewItem[]) => boolean;
  recordFilter?: string;
}

export function activeDaysInMonth(hub: HubDB, month: string, options: ActiveDaysOptions = {}): { month: string; dates: string[] } {
  const bounds = localMonthBounds(month);
  if (!bounds) throw new InputError("month 必须是 YYYY-MM");

  const active = new Set<string>();
  const store = new DistillStore(hub);

  const dayRows = hub.db.prepare<[string, string], DayRow>(`
    SELECT d.date, d.detail, c.v AS corrections
    FROM days d
    LEFT JOIN distill_state c ON c.k = 'timeline_corrections:' || d.date
    WHERE d.detail IS NOT NULL AND d.date BETWEEN ? AND ?
    ORDER BY d.date ASC
  `).all(bounds.firstDate, bounds.lastDate);

  for (const row of dayRows) {
    const detail = JSON.parse(row.detail) as Partial<ReviewDetail> & { items?: StoredReviewItem[] } | null;
    if (!detail || typeof detail !== "object") continue;
    const corrections = row.corrections ? JSON.parse(row.corrections) as TimelineCorrections : null;
    const adjusted = Array.isArray(detail.items) ? applyTimelineCorrections(detail.items, corrections) : undefined;
    const readable = adjusted ? store.readingItems(adjusted) : [];
    const visibleItems = (options.dayItem
      ? readable.filter(item => options.dayItem!(row.date, item as ReviewItem))
      : readable) as ReviewItem[];
    if (visibleItems.length > 0) {
      active.add(row.date);
      continue;
    }
    const rawSummary = typeof detail.summary === "string" ? detail.summary.trim() : "";
    const hiddenHeading = !!adjusted?.some(item => !isReadableReviewItem(item) && detail.summary === item.title);
    const heading = adjusted?.length && !readable.length ? "" : hiddenHeading ? "" : rawSummary;
    if (heading.length > 0 && (!options.daySummaryVisible || options.daySummaryVisible(row.date, detail, visibleItems, readable))) {
      active.add(row.date);
    }
  }

  const filter = options.recordFilter ? ` AND ${options.recordFilter}` : "";
  const hasRecordOnDay = hub.db.prepare<[number, number], { found: number }>(
    `SELECT 1 AS found FROM records r WHERE r.t_start_ms >= ? AND r.t_start_ms < ?${filter} LIMIT 1`,
  );
  const pad = (n: number) => String(n).padStart(2, "0");
  const prefix = `${month}-`;
  for (let dayNum = 1; dayNum <= bounds.daysInMonth; dayNum++) {
    const date = `${prefix}${pad(dayNum)}`;
    if (active.has(date)) continue;
    const dayStart = new Date(bounds.year, bounds.month - 1, dayNum).getTime();
    const dayEnd = new Date(bounds.year, bounds.month - 1, dayNum + 1).getTime();
    if (hasRecordOnDay.get(dayStart, dayEnd)) active.add(date);
  }

  return { month, dates: [...active].sort() };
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
    SELECT d.date,d.detail,c.v corrections FROM days d
    LEFT JOIN distill_state c ON c.k='timeline_corrections:' || d.date
    WHERE d.detail IS NOT NULL AND (? IS NULL OR d.date<?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(d.detail,'$.items') i WHERE json_extract(i.value,'$.project_id')=?))
    ORDER BY d.date DESC`).iterate(before,before,project,project);
  for (const row of rows) {
    const detail = JSON.parse(row.detail) as { items?: StoredReviewItem[] };
    if (!Array.isArray(detail.items)) continue;
    const corrections = row.corrections ? JSON.parse(row.corrections) as TimelineCorrections : null;
    const items = store.readingItems(applyTimelineCorrections(detail.items, corrections)).filter(isTimelineItem).filter(item => {
      if (!visible(row.date, item)) return false;
      if (project) return item.project_id === project;
      if (thread) return "thread_id" in item && item.thread_id === thread;
      const target = normalized(`${item.title}\n${item.description}`);
      return words.every(word => target.includes(word));
    });
    if (!items.length) continue;
    if (days.length === limit) return { days, next_cursor: days.at(-1)!.date };
    days.push({ date: row.date, items: [...items].sort((a,b) => Date.parse(b.t_start) - Date.parse(a.t_start) || a.id.localeCompare(b.id)) });
  }
  return { days, next_cursor: null };
}

export function timelineRecord(hub: HubDB, id: string, visible = (_date: string, _item: ReviewItem) => true) {
  const record = hub.db.prepare<[string], { id: string; t_start_ms: number; t_end: string | null }>(`
    SELECT COALESCE(original.id,r.id) id,COALESCE(original.t_start_ms,r.t_start_ms) t_start_ms,
      CASE WHEN original.id IS NULL THEN r.t_end ELSE original.t_end END t_end
    FROM records r LEFT JOIN records original ON r.source='manual.correction' AND r.corrects=original.id WHERE r.id=?`).get(id);
  if (!record) return null;
  const from = toLocalIso(record.t_start_ms).slice(0,10);
  const end = Date.parse(record.t_end ?? "");
  const to = Number.isFinite(end) ? toLocalIso(Math.max(record.t_start_ms,end)).slice(0,10) : from;
  const days = hub.db.prepare<[string,string,string], { date: string }>(`
    SELECT DISTINCT d.date
    FROM days d JOIN json_each(d.detail,'$.items') i
    WHERE d.date BETWEEN ? AND ?
      AND EXISTS (SELECT 1 FROM json_each(i.value,'$.record_ids') r WHERE r.value=?)
    ORDER BY d.date`).all(from,to,record.id);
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
    const key = timelineCorrectionKey(date), corrections = store.getState<TimelineCorrections>(key);
    store.setState(key, { ...corrections, [id]: { record_ids: item.record_ids, description: text } });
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
