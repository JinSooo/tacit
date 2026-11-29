import type { Lang } from "./language.ts";

type DateValue = Date | number;

export function formatDate(lang: Lang, date: DateValue, style: "heading" | "short" = "short", timeZone?: string): string {
  if (lang === "en") {
    return new Intl.DateTimeFormat("en-US", style === "heading"
      ? { weekday: "long", month: "long", day: "numeric", timeZone }
      : { month: "short", day: "numeric", timeZone }).format(date);
  }
  const parts = new Intl.DateTimeFormat("zh-CN", {
    month: "numeric", day: "numeric", weekday: style === "heading" ? "long" : undefined, timeZone,
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value;
  return `${part("month")} 月 ${part("day")} 日${style === "heading" ? ` ${part("weekday")}` : ""}`;
}

const countFormat = new Intl.NumberFormat("en-US");

export function formatCount(lang: Lang, n: number, unit?: { zh: string; en: readonly [one: string, other: string] }): string {
  const count = countFormat.format(n);
  if (!unit) return count;
  return `${count} ${lang === "zh" ? unit.zh : unit.en[n === 1 ? 0 : 1]}`;
}

export function formatDuration(lang: Lang, seconds: number): string {
  if (seconds < 60) return lang === "zh" ? "不到 1 分钟" : "Less than a minute";
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  if (lang === "zh") {
    if (!hours) return `${formatCount(lang, minutes)} 分钟`;
    return `${formatCount(lang, hours)} 小时${remainder ? ` ${remainder} 分` : ""}`;
  }
  if (!hours) return `${formatCount(lang, minutes)} min`;
  return `${formatCount(lang, hours)} hr${remainder ? ` ${remainder} min` : ""}`;
}
