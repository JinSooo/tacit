import type { Lang } from "../i18n";
import { localDay, shiftDay } from "../dates";

/** Monday to Sunday around a day, without the days still to come. */
export function weekDays(selected: string, today: string) {
  const monday = shiftDay(selected, -((localDay(selected).getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => shiftDay(monday, i)).filter(day => day <= today);
}

/** One day in a line: its overview, or else the first three different titles. */
export function weekLine(summary: string | null | undefined, titles: string[]) {
  return summary?.trim() || [...new Set(titles.map(title => title.trim()).filter(Boolean))].slice(0, 3).join(" · ");
}


export function overviewText(summary: string | null | undefined, lines: string[], lang: Lang) {
  return summary ?? lines.map(line =>
    /[。！？.!?…]$/u.test(line) ? line : line + (lang === "zh" ? "。" : ".")).join(lang === "zh" ? "" : " ");
}
