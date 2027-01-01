import type { DayChapter, RecordSummary } from "../backendTypes";
import type { Lang } from "../i18n";
import type { TimeRange } from "../timeRanges";
import { isWeChatSource } from "../../../packages/record/desktop-sources";
import { clock, recordRange } from "./model";
const laneOrder = ["screen", "browser", "agent", "terminal", "voice", "other"] as const;
export type Lane = (typeof laneOrder)[number];
export const hour = 3_600_000;
export const minSpan = 3 * 60_000;
const tickSteps = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 480, 720, 1440].map((minutes) => minutes * 60_000);
const descendingTickSteps = [...tickSteps].reverse();

function laneFor(source: string): Lane {
  if (["mac.browser", "windows.browser"].includes(source)) return "browser";
  if (["mac.screen", "windows.screen", "mac.app", "android.usage"].includes(source)) return "screen";
  if (source.endsWith(".session") || source === "claude.desktop") return "agent";
  if (source === "mac.shell" || source === "mac.git") return "terminal";
  if (
    source.endsWith(".audio") ||
    isWeChatSource(source) ||
    source === "android.notification" ||
    source === "mac.calendar"
  )
    return "voice";
  return "other";
}

export function availableLanes(records: RecordSummary[]) {
  const present = new Set(records.map((record) => laneFor(record.source)));
  return laneOrder.filter((lane) => present.has(lane));
}

export function chapterRanges(chapters: DayChapter[] | undefined, day: string, [dayStart, dayEnd]: TimeRange) {
  return (chapters ?? []).flatMap((chapter, id) => {
    if ("t_start" in chapter) {
      const start = Math.max(dayStart, Date.parse(chapter.t_start));
      const end = Math.min(dayEnd, Date.parse(chapter.t_end));
      return start < end ? [{ id, title: chapter.text, start, end }] : [];
    }
    const start = Date.parse(day + "T" + chapter.start.slice(0, 5) + ":00");
    const end = Date.parse(day + "T" + chapter.end.slice(0, 5) + ":00");
    return Number.isFinite(start) && Number.isFinite(end)
      ? [{ id, title: chapter.text, start, end: end <= start ? dayEnd : end }]
      : [];
  });
}

export function overlaps([start, end]: TimeRange, [from, to]: TimeRange) {
  return start < to && end >= from;
}

export function clampWindow([from, to]: TimeRange, position: number, length: number): TimeRange {
  const span = Math.min(to - from, Math.max(minSpan, length));
  const start = Math.max(from, Math.min(position, to - span));
  return [start, start + span];
}

// The last clock is inset by half its width to keep it on the page. Reserve that
// space as well as a gap to the previous label, including the AM/PM suffix.
export function tickIntervals(span: number, width: number, lang: Lang) {
  const halfWidth = (step: number) => (lang === "en" ? 32 : step >= hour ? 12 : 21);
  const major =
    tickSteps.find((step) => (width * step) / span >= Math.max(68, 3 * halfWidth(step) + 8)) ?? tickSteps.at(-1)!;
  const minor = descendingTickSteps.find((step) => step < major && major % step === 0 && span / step <= width / 12);
  return { major, minor: minor ?? major, inset: halfWidth(major) };
}

/** A title cut down to two or three characters doesn't tell which activity it is. A bar says as much, and pointing at it shows the title. */
export function labelFits(title: string, width: number) {
  const room = width - 12;
  const needed = [...title].reduce((sum, character) => sum + (character > "\u2e7f" ? 12 : 6.5), 0);
  return room >= 28 && (room >= 54 || needed <= room);
}

export function matchesLane(record: RecordSummary, lane: Lane | undefined) {
  return !lane || laneFor(record.source) === lane;
}

type Chapter = ReturnType<typeof chapterRanges>[number];
interface TipLine {
  meta: string;
  title?: string;
}

export function chapterTooltip(chapter: Chapter, chapters: Chapter[], time: number, lang: Lang): TipLine[] {
  return [
    chapter,
    ...chapters.filter((other) => other.id !== chapter.id && other.start <= time && time <= other.end).slice(0, 2),
  ].map((item) => ({ meta: clock(item.start, lang) + "–" + clock(item.end, lang), title: item.title }));
}

/** Use the occupied hours of the local day. A very short visit still gets scale context. */
export function plotDomain(domain: TimeRange, records: RecordSummary[], chapters: Chapter[], now: number): TimeRange {
  let first = Infinity,
    last = -Infinity;
  for (const row of records) {
    const [start, end] = recordRange(row);
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
    first = Math.min(first, start);
    last = Math.max(last, end);
  }
  if (!Number.isFinite(first) && !chapters.length) return domain;
  const today = now >= domain[0] && now < domain[1];
  const low = Math.min(first, ...chapters.map((chapter) => chapter.start));
  const high = Math.max(today ? Math.max(last, now) : last, ...chapters.map((chapter) => chapter.end));
  const startOfHour = (ms: number) => domain[0] + Math.floor((ms - domain[0]) / hour) * hour;
  const dayStart = Math.max(domain[0], Math.min(domain[1] - hour, startOfHour(low)));
  const fullEnd = Math.min(domain[1], Math.max(dayStart + 4 * hour, startOfHour(high) + hour));
  const fullStart = Math.max(domain[0], Math.min(dayStart, fullEnd - 4 * hour));

  return [fullStart, fullEnd];
}

export function nowPosition(now: number, [start, end]: TimeRange) {
  return start <= now && now < end ? (now - start) / (end - start) : undefined;
}
