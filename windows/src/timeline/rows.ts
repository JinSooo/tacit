import type { TimelineItem } from "../backendTypes";
import { localDayBounds, toDayKey } from "../dates";
import { formatTime, type Lang } from "../i18n";
import { timelineWords } from "./words";
import { words } from "../words";

export type DisplayRow<T> =
  | { type: "segment"; value: T; dim: boolean }
  | { type: "focus"; value: T }
  | { type: "folded"; values: T[] };

/**
 * Two or more adjacent segments without a result fold into one line, a single one is only dimmed, and a block of time
 * spent in one app never folds (`schema/fixtures/timeline-quiet-focus.json`). Keep the reading order supplied by the caller.
 */
export function foldQuiet<T>(values: readonly T[], item: (value: T) => Pick<TimelineItem, "quiet" | "kind">): DisplayRow<T>[] {
  const rows: DisplayRow<T>[] = [];
  let run: T[] = [];
  function flush() {
    if (run.length === 1) rows.push({ type: "segment", value: run[0], dim: true });
    else if (run.length) rows.push({ type: "folded", values: run });
    run = [];
  }
  for (const value of values) {
    const { kind, quiet } = item(value);
    if (kind === "focus") { flush(); rows.push({ type: "focus", value }); }
    else if (quiet) run.push(value);
    else { flush(); rows.push({ type: "segment", value, dim: false }); }
  }
  flush();
  return rows;
}

/** A clock time on the page of `day`: the end of that day reads 24:00, not 00:00. */
export function clockOn(day: string, at: number, lang: Lang) {
  return lang === "zh" && at === localDayBounds(day)[1] ? "24:00" : formatTime(new Date(at).toISOString(), lang);
}

/**
 * The times beside a segment (`schema/fixtures/segment-times.json`). Without time spent, or within the same minute,
 * only the start says something.
 */
export function segmentTimes(item: Pick<TimelineItem, "t_start" | "t_end" | "active_seconds">, day: string, lang: Lang): string[] {
  const start = Date.parse(item.t_start), end = Date.parse(item.t_end);
  if (!Number.isFinite(start)) return [];
  const from = clockOn(day, start, lang);
  if (!(item.active_seconds > 0) || !(end > start)) return [from];
  const to = clockOn(day, end, lang);
  return to === from ? [from] : [from, to];
}

/** The compact reader shows the last activity, even if it was a late reply. */
export function readingTimes(start: number, last: number, lang: Lang, recent = false) {
  const day = toDayKey(new Date(start));
  const from = clockOn(day, start, lang), to = clockOn(day, last, lang);
  if (last > localDayBounds(day)[1]) return [...(recent ? [] : [from]), timelineWords(lang).nextDay, to];
  if (recent) return [to];
  return from === to ? [from] : [from, to];
}

const untitled = "一场对话";

/** What a segment is called in lists. A conversation that has no title yet is listed by its quote (`day-drafts.json`). */
export function listedText(item: Pick<TimelineItem, "title" | "description" | "excerpt" | "title_kind">, draft: boolean, lang: Lang) {
  const description = item.description || item.excerpt || "";
  if (!draft) return { title: item.title, description };
  const generic = item.title_kind === "conversation" || item.title === untitled;
  if (generic && description) return { title: description, description: "" };
  return { title: generic ? words(lang).conversation : item.title, description };
}

/** Project names help only on a day that touches more than one project. */
export const showsProjects = (items: TimelineItem[]) =>
  new Set(items.flatMap(item => item.project_id ? [item.project_id] : [])).size > 1;

export function matchesDevice(device?: string, selection?: string) {
  return selection === undefined || device === selection;
}

export function matchesActivityDevice(item: Pick<TimelineItem, "devices">, selection?: string) {
  // Old projections do not carry provenance.
  return selection === undefined || (item.devices?.some(device => matchesDevice(device, selection)) ?? true);
}
