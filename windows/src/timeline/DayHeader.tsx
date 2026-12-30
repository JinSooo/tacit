import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CaretLeftIcon, CaretRightIcon, DevicesIcon, DotsThreeIcon, XIcon, type Icon } from "@phosphor-icons/react";
import { formatReadingDate, localDay, shiftDay } from "../dates";
import type { Lang } from "../i18n";
import { MenuButton, MenuItem } from "../ui/Menu";
import { ToolbarItems } from "../ui/Toolbar";
import { words } from "../words";
import { DateButton, type DayChoice } from "./Calendar";
import { timelineWords } from "./words";

/** The large date. Once it has scrolled away, the toolbar says which day this is. */
export function DayHeader({ stats, ...choice }: DayChoice & { stats?: ReactNode }) {
  const { day, today, lang } = choice;
  const [previous, setPrevious] = useState({ day, forward: true });
  if (previous.day !== day) setPrevious({ day, forward: day > previous.day });
  const title = useRef<HTMLDivElement>(null);
  const label = useId();
  const [past, setPast] = useState(false);
  useEffect(() => {
    const root = title.current?.closest(".reader-layer");
    if (!title.current || !root || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(([entry]) => setPast(!entry.isIntersecting && entry.boundingClientRect.top < root.getBoundingClientRect().top),
      { root, rootMargin: "-8px 0px 0px" });
    observer.observe(title.current);
    return () => observer.disconnect();
  }, []);
  const date = localDay(day), locale = lang === "zh" ? "zh-CN" : "en";
  const olderYear = date.getFullYear() !== localDay(today).getFullYear();
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "long" }).format(date);
  const stamp = lang === "zh" ? <>
    {olderYear && <span className="date-year">{date.getFullYear()}<span className="date-unit"> 年 </span></span>}
    <span className="date-day">{date.getMonth() + 1}<span className="date-unit"> 月 </span>{date.getDate()}<span className="date-unit"> 日</span></span>
  </> : new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", year: olderYear ? "numeric" : undefined }).format(date);
  return <div className="day-line">
    <div className="date-area" ref={title}>
      <h1><DateButton {...choice} className="date-button" labelledBy={`${label}-date ${label}-weekday`}
        weekday={<span className="weekday" id={`${label}-weekday`}>{weekday}
          {!olderYear && <span className="visually-hidden"> {date.getFullYear()}{lang === "zh" && "年"}</span>}
        </span>}>
        <span id={`${label}-date`} className="date-roll">
          <span key={day} className={previous.forward ? "date-number forward" : "date-number backward"}>{stamp}</span>
        </span>{" "}
      </DateButton></h1>
    </div>
    {stats}
    {past && <ToolbarItems place="leading">
      <DateButton {...choice} className="toolbar-date mono-numbers" caret={10}>
        <span>{formatReadingDate(date, lang)}<span className="toolbar-weekday"> {weekday}</span></span>
      </DateButton>
    </ToolbarItems>}
  </div>;
}

/** One funnel per thing that can be narrowed down. It shows its value and a way out while it is on. */
export function FilterMenu<T extends string>({ icon: Icon = DevicesIcon, title, all, options, value, change, name, lang }: {
  icon?: Icon; title: string; all: string; options: readonly T[]; value?: T; change: (value?: T) => void; name: (value: T) => string; lang: Lang;
}) {
  const t = timelineWords(lang);
  if (options.length < 2 && value === undefined) return null;
  return <div className="toolbar-filter" data-active={value !== undefined}>
    <MenuButton label={title} title={value === undefined ? title : t.only(name(value))} align="start" className="toolbar-filter-button"
      value={value !== undefined ? name(value) : undefined} icon={<Icon size={18} aria-hidden />}>
      <MenuItem checked={value === undefined} onSelect={() => change(undefined)}>{all}</MenuItem>
      {options.map(option => <MenuItem key={option} checked={option === value} onSelect={() => change(option)}>{name(option)}</MenuItem>)}
    </MenuButton>
    {value !== undefined && <button type="button" className="icon-button toolbar-filter-clear" title={t.clearFilter(name(value))}
      aria-label={t.clearFilter(name(value))} onClick={() => change(undefined)}><XIcon size={12} aria-hidden /></button>}
  </div>;
}

/** Filters on the left. On the right: organizing today's drafts, changing the day, and everything else in a menu. */
export function DayToolbar({ day, today, pick, lang, back, filters, organize, more }: {
  day: string; today: string; pick: (day: string) => void; lang: Lang; back?: () => void; filters?: ReactNode; organize?: ReactNode; more?: ReactNode;
}) {
  const t = words(lang), timeline = timelineWords(lang);
  return <>
    <ToolbarItems place="leading">
      {back && <button type="button" className="icon-button" aria-label={timeline.backToSimple} title={timeline.backToSimple + " (Ctrl+[)"} onClick={back}>
        <CaretLeftIcon size={18} aria-hidden /></button>}
      {filters}
    </ToolbarItems>
    <ToolbarItems>
      {organize}
      <div className="day-arrows">
        <button type="button" className="icon-button" aria-label={t.previousDay} title={t.previousDay} onClick={() => pick(shiftDay(day, -1))}><CaretLeftIcon size={16} aria-hidden /></button>
        <button type="button" className="today-button" disabled={day === today} onClick={() => pick(today)}>{t.today}</button>
        <button type="button" className="icon-button" aria-label={t.nextDay} title={t.nextDay} disabled={day >= today} onClick={() => pick(shiftDay(day, 1))}><CaretRightIcon size={16} aria-hidden /></button>
      </div>
      {more && <MenuButton label={t.more} icon={<DotsThreeIcon size={20} weight="bold" aria-hidden />}>{more}</MenuButton>}
    </ToolbarItems>
  </>;
}
