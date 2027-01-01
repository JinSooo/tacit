import type { TimelineItem } from "../backendTypes";
import { localDayBounds } from "../dates";
import { unionRanges, type TimeRange } from "../timeRanges";
const isoInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;

function parseIntervalInstant(value: unknown): number {
  if (typeof value !== "string" || !isoInstant.test(value)) return NaN;
  // Date.parse can roll invalid calendar days forward (for example February 30).
  const date = new Date(value.slice(0, 10));
  return date.getUTCDate() === Number(value.slice(8, 10)) ? Date.parse(value) : NaN;
}

/** When somebody was verifiably there, according to one segment. */
function presence(item: TimelineItem): TimeRange[] {
  if (!(item.active_seconds > 0)) return [];
  if (item.active_intervals != null) {
    return Array.isArray(item.active_intervals)
      ? item.active_intervals.map(
          (interval): TimeRange => [parseIntervalInstant(interval?.start), parseIntervalInstant(interval?.end)],
        )
      : [];
  }
  const start = Date.parse(item.t_start);
  const end = Date.parse(item.t_end);
  // A legacy total locates presence only when it covers the entire span.
  return end - start === item.active_seconds * 1_000 ? [[start, end]] : [];
}

export function activityPeriods(day: string, items: TimelineItem[]) {
  const bounds = localDayBounds(day);
  const faint = (item: TimelineItem) => !!item.quiet || item.kind === "focus";
  const pale = unionRanges(items.filter(faint).flatMap(presence), bounds);
  const strong = unionRanges(items.filter((item) => !faint(item)).flatMap(presence), bounds);
  const ranges = unionRanges([...pale, ...strong], bounds);
  return { pale, strong, ranges, from: ranges[0]?.[0], to: ranges.at(-1)?.[1] };
}
