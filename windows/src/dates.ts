import type { Lang } from "./i18n";

const pad = (value: number) => String(value).padStart(2, "0");

export function toDayKey(date = new Date()): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function localDay(key: string): Date {
  return new Date(`${key}T00:00:00`);
}

export function formatReadingDate(date: Date, lang: Lang): string {
  const year = date.getFullYear();
  const includeYear = year !== new Date().getFullYear();
  if (lang === "zh") {
    return `${includeYear ? `${year} 年 ` : ""}${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  }
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: includeYear ? "numeric" : undefined }).format(date);
}

export function shiftDay(key: string, delta: number): string {
  const date = localDay(key);
  date.setDate(date.getDate() + delta);
  return toDayKey(date);
}

export function shiftMonth(key: string, delta: number): string {
  const date = localDay(`${key.slice(0, 7)}-01`);
  date.setMonth(date.getMonth() + delta);
  return toDayKey(date).slice(0, 7);
}
