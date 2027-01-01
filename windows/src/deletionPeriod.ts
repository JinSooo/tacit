import { regionalLocale, type Lang } from "./i18n";
export function deletionPeriod(from: string, to: string, lang: Lang, timeZone?: string) {
  const a = new Date(from),
    b = new Date(to);
  if (isNaN(+a) || isNaN(+b)) return from + " – " + to;
  const locale = regionalLocale(lang);
  const day = new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", timeZone });
  const offset = new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset" });
  const zone = (d: Date) => offset.formatToParts(d).find((p) => p.type === "timeZoneName")?.value;
  const changed = zone(a) !== zone(b);
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: lang === "zh" ? "h23" : undefined,
    timeZone,
  });
  const stamp = (d: Date) => time.format(d) + (changed ? " " + zone(d) : "");
  return (
    day.format(a) + " " + stamp(a) + " – " + (day.format(a) === day.format(b) ? "" : day.format(b) + " ") + stamp(b)
  );
}
