import type { DayView, TimelineItem } from "../backendTypes";

/** What a confirmation is about. The backend checks all of it again before it changes anything. */
export interface SegmentTarget {
  date: string;
  id: string;
  title: string;
  description: string;
  t_start: string;
  record_ids: string[];
  generation: number;
}
/** Only a segment with a start and distinct originals can be named without doubt. */
export function segmentTarget(item: TimelineItem, date: string, generation: number): SegmentTarget | undefined {
  const ids = item.record_ids ?? [];
  if (
    !ids.length ||
    new Set(ids).size !== ids.length ||
    !Number.isFinite(Date.parse(item.t_start)) ||
    item.kind === "focus"
  )
    return undefined;
  return {
    date,
    id: item.id,
    title: item.title,
    description: item.description ?? item.excerpt ?? "",
    t_start: item.t_start,
    record_ids: ids,
    generation,
  };
}

/** The same segment after the day was read again. Undefined if it is gone, split, or exactly what was confirmed before. */
export function updatedTarget(target: SegmentTarget, page: DayView | null): SegmentTarget | undefined {
  if (!page || page.date !== target.date) return undefined;
  const drafts = page.drafts ?? [],
    draftIds = new Set(drafts.map((item) => item.id));
  const current = [...drafts, ...(page.detail?.items ?? []).filter((item) => !draftIds.has(item.id))];
  const originals = new Set(target.record_ids);
  const related = current.filter((item) => item.record_ids?.some((id) => originals.has(id)));
  if (related.length !== 1) return undefined;
  const next = segmentTarget(related[0], target.date, target.generation);
  if (!next || (next.id !== target.id && !target.record_ids.every((id) => next.record_ids.includes(id))))
    return undefined;
  const same =
    next.id === target.id &&
    Date.parse(next.t_start) === Date.parse(target.t_start) &&
    next.description === target.description &&
    next.record_ids.length === originals.size &&
    next.record_ids.every((id) => originals.has(id));
  return same ? undefined : next;
}
