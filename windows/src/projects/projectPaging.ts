import type { TimelineDay, TimelinePage } from "../backendTypes";
import { activityKey } from "../localTimeline";

/** Pages read with "load earlier", kept next to the revision they were read at. */
export interface ExtraPages { revision: number; days: TimelineDay[]; next_cursor: string | null }

/**
 * The first page keeps refreshing while older pages stay loaded after it.
 * A day that moved from the older pages onto the refreshed first page is shown once, from the fresh copy.
 */
export function mergePages(first: TimelinePage | undefined, extra: ExtraPages | undefined, revision: number): TimelinePage | undefined {
  if (!first) return undefined;
  if (!extra || extra.revision !== revision) return first;
  const oldest = first.days.at(-1)?.date;
  const earlier = extra.days.filter(day => !oldest || day.date < oldest);
  return earlier.length ? { days: [...first.days, ...earlier], next_cursor: extra.next_cursor } : first;
}

/** Drops the segments (and then-empty days) that another part of the page already shows. */
export function withoutShown(days: TimelineDay[], shown: ReadonlySet<string>): TimelineDay[] {
  if (!shown.size) return days;
  return days.flatMap(day => {
    const items = day.items.filter(item => !shown.has(activityKey(item, day.date)));
    return items.length ? [{ ...day, items }] : [];
  });
}
