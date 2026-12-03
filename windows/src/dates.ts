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
  const date = new Date(`${key}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}

export function localDayBounds(key: string): [number, number] {
  return [localDay(key).getTime(), localDay(shiftDay(key, 1)).getTime()];
}

export function dayKeyFormatter(timeZone: string | undefined): ((instant: number) => string) | undefined {
  if (!timeZone) return;
  try {
    const format = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    return instant => {
      const parts = format.formatToParts(instant);
      return ["year", "month", "day"].map(part => parts.find(value => value.type === part)?.value).join("-");
    };
  } catch {
    // Older Hub versions and WebView time zone databases can report an unknown zone.
    return undefined;
  }
}

export function shiftMonth(key: string, delta: number): string {
  const date = localDay(`${key.slice(0, 7)}-01`);
  date.setMonth(date.getMonth() + delta);
  return toDayKey(date).slice(0, 7);
}
