import { formatTime, regionalLocale, type Lang } from "./i18n";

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

/** "12 月 17 日 10:50", with the year when it is not this year (`Fmt.dateTime` on the Mac). Empty for no time. */
export function formatDateTime(value: string | number | Date | null | undefined, lang: Lang): string {
  const date = new Date(value ?? "");
  return Number.isFinite(date.getTime()) ? `${formatReadingDate(date, lang)} ${formatTime(date.toISOString(), lang)}` : "";
}

/** Where several things can share a minute: the date and the time to the second (`Fmt.dateTimeSeconds` on the Mac). */
export function formatDateTimeSeconds(value: string | number | Date, lang: Lang): string {
  return dateTimeSecondsFormatter(lang).format(new Date(value));
}

export function dateTimeSecondsFormatter(lang: Lang, timeOnly = false) {
  // NSH can fall back to English month names for a Chinese UI on a
  // non-Chinese system. Use the same local calendar as the recording list.
  if (lang === "zh") {
    return { format(date: Date) {
      if (!Number.isFinite(date.getTime())) return "";
      const clock = [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join(":");
      return timeOnly ? clock : `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
    } };
  }
  return new Intl.DateTimeFormat(regionalLocale(lang), { dateStyle: timeOnly ? undefined : "medium", timeStyle: "medium" });
}

/** The widget's day heading on the Mac (`L10n.dayHeader`): "12月18日 星期四", "Thursday, December 18". */
export function formatDayHeader(date: Date, lang: Lang): string {
  if (lang === "zh") {
    return `${date.getMonth() + 1}月${date.getDate()}日 ${new Intl.DateTimeFormat("zh-CN", { weekday: "long" }).format(date)}`;
  }
  return new Intl.DateTimeFormat("en", { weekday: "long", month: "long", day: "numeric" }).format(date);
}

/** Today and yesterday by name, other days by date. */
export function dayTitle(date: Date, lang: Lang, today=toDayKey()): string {
  const key = toDayKey(date);
  if (key === today) return lang === "zh" ? "今天" : "Today";
  if (key === shiftDay(today, -1)) return lang === "zh" ? "昨天" : "Yesterday";
  return formatReadingDate(date, lang);
}

/** How long ago something happened, in the largest whole unit. */
export function relativeTime(instant: string, lang: Lang, now = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(instant)) / 60_000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  const l = (zh: string, en: string) => lang === "zh" ? zh : en;
  if (minutes < 1) return l("刚刚", "just now");
  if (!hours) return l(`${minutes} 分钟前`, `${minutes} min ago`);
  if (!days) return l(`${hours} 小时前`, `${hours} hr ago`);
  return l(`${days} 天前`, days === 1 ? "1 day ago" : `${days} days ago`);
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
    // Older Hub versions and older client time zone databases can report an unknown zone.
    return undefined;
  }
}

export function shiftMonth(key: string, delta: number): string {
  const date = localDay(`${key.slice(0, 7)}-01`);
  date.setMonth(date.getMonth() + delta);
  return toDayKey(date).slice(0, 7);
}
