import { InputError } from "../input-error.ts";
import type { DraftItem, ReviewItem } from "./day-review.ts";
import type { DistillStore } from "./store.ts";

export type TimelineSegment = ReviewItem | DraftItem;
type Selection = { start?: number; members?: ReadonlySet<string> };
type Target = { item: TimelineSegment } | { changed: true } | null;
export type SegmentReadOptions = {
  now?: number; historicalDrafts?: boolean;
  visible?: (item: TimelineSegment) => boolean;
};

export function segmentMembers(input: unknown, message = "缺少有效的段内记录") {
  if (!Array.isArray(input) || !input.length ||
      input.some(id => typeof id !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(id))) throw new InputError(message);
  const members = new Set<string>(input);
  if (members.size !== input.length) throw new InputError("段内记录不能重复");
  return members;
}

export function segmentStart(value: unknown, message = "缺少有效的段时刻") {
  const start = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(start)) throw new InputError(message);
  return start;
}

function sameMembers(item: TimelineSegment, members: ReadonlySet<string>) {
  return item.record_ids.length === members.size && new Set(item.record_ids).size === members.size &&
    item.record_ids.every(id => members.has(id));
}

/** Recut at most one requested day, inside the caller's write transaction. */
export function segmentTarget(store: DistillStore, date: string, id: string, selection: Selection,
  options: SegmentReadOptions, mode: "legacy" | "edit" | "exclude"): Target {
  if (id.startsWith("focus:")) return null;
  if (mode === "legacy") {
    const items: ReviewItem[] | undefined = store.day(date)?.detail?.items;
    const saved = Array.isArray(items) ? items.find(item => item.id === id) : undefined;
    if (saved && Array.isArray(saved.record_ids) && saved.record_ids.length) return !selection.members || sameMembers(saved, selection.members) ? { item: saved } : { changed: true };
  }

  const row = store.dayView(date, { ...options, focus: false });
  const drafts = (row?.drafts ?? []) as DraftItem[];
  const visible = (item: TimelineSegment) => !options.visible || options.visible(item);
  if (mode === "legacy") return drafts.some(item => item.id === id && visible(item)) ? { changed: true } : null;
  const draftIds = new Set(drafts.map(item => item.id));
  const saved = ((row?.detail?.items ?? []) as ReviewItem[]).filter(item =>
    Array.isArray(item.record_ids) && item.record_ids.length && !draftIds.has(item.id));
  const items: TimelineSegment[] = [...drafts, ...saved].filter(visible);
  const named = items.filter(item => item.id === id);
  const members = selection.members!;
  // A recut can change the ID. Only follow it with the same instant and complete membership.
  const candidates = named.length || mode === "exclude" ? named : items.filter(item => item.record_ids.some(id => members.has(id)));
  const matches = candidates.filter(item => Date.parse(item.t_start) === selection.start);
  if (matches.length === 1 && sameMembers(matches[0]!, members)) return { item: matches[0]! };
  return candidates.length || mode === "exclude" ? { changed: true } : null;
}
