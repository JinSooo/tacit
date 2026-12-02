import type { TimelineItem } from "./backendTypes";
import { localDay, shiftDay } from "./dates";
import { formatTime, type Lang } from "./i18n";
import { unionRanges, type TimeRange } from "./timeRanges";

const hour = 3_600_000;
const isoInstant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;

function parseIntervalInstant(value: unknown): number {
  if (typeof value !== "string" || !isoInstant.test(value)) return NaN;
  // Date.parse can roll invalid calendar days forward (for example February 30).
  const date = new Date(value.slice(0, 10));
  return date.getUTCDate() === Number(value.slice(8, 10)) ? Date.parse(value) : NaN;
}

export function DayActivityStrip({ day, items, lang }: { day: string; items: TimelineItem[]; lang: Lang }) {
  const startOfDay = localDay(day).getTime();
  const endOfDay = localDay(shiftDay(day, 1)).getTime();
  const verified = items.flatMap((item): TimeRange[] => {
    if (!(item.active_seconds > 0)) return [];
    if (item.active_intervals != null) {
      return Array.isArray(item.active_intervals) ? item.active_intervals.map((interval): TimeRange => [
        parseIntervalInstant(interval?.start), parseIntervalInstant(interval?.end),
      ]) : [];
    }
    const start = Date.parse(item.t_start);
    const end = Date.parse(item.t_end);
    // A legacy total locates presence only when it covers the entire span.
    return end - start === item.active_seconds * 1_000 ? [[start, end]] : [];
  });
  const ranges = unionRanges(verified, [startOfDay, endOfDay]);
  if (!ranges.length) return null;

  const from = ranges[0][0];
  const to = ranges.at(-1)![1];
  const percent = (ms: number) => 100 * ms / (to - from) + "%";
  const time = (ms: number) => lang === "zh" && ms === endOfDay
    ? "24:00" : formatTime(new Date(ms).toISOString(), lang);
  const ticks: number[] = [];
  for (let at = startOfDay + Math.ceil((from - startOfDay) / hour) * hour; at < to; at += hour) {
    if (at > from) ticks.push(at);
  }
  const intervals = ranges.map(([start, end]) => time(start) + "–" + time(end));
  const label = lang === "zh" ? "有在场记录的时段" : "Recorded active periods";

  return <figure className="day-activity-strip mono-numbers" role="img" aria-label={label + (lang === "zh" ? "，" : ", ") + intervals.join(lang === "zh" ? "、" : ", ")}>
    <span aria-hidden="true">{time(from)}</span>
    <span className="day-activity-track" aria-hidden="true">
      {ticks.map(at => <i key={at} style={{ left: percent(at - from) }} />)}
      {ranges.map(([start, end], index) => <b key={start} title={intervals[index]} style={{ left: percent(start - from), width: percent(end - start) }} />)}
    </span>
    <span aria-hidden="true">{time(to)}</span>
  </figure>;
}
