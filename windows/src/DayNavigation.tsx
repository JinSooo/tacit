import { useCallback, useEffect, useRef, useState } from "react";
import { CaretDownIcon, CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import { api } from "./api";
import { localDay, shiftDay, shiftMonth, toDayKey } from "./dates";
import type { Lang } from "./i18n";
import { useResource } from "./useResource";
import { words } from "./words";

interface Props {
  day: string; today: string; setDay: (day: string) => void;
  detailed: boolean; setDetailed: (detailed: boolean) => void;
  lang: Lang; ready: boolean;
}

// Month results include both titled timeline days and days with original records.
async function adjacentDays(day: string, today: string) {
  const month = day.slice(0, 7);
  const active = (await api.activeDays(month)).filter(date => date <= today);
  const earlier = active.filter(date => date < day).at(-1);
  const later = active.find(date => date > day);
  const previousMonthEnd = localDay(month + "-01").getTime() - 1;
  const nextMonth = shiftMonth(month, 1);
  const [previous, next] = await Promise.all([
    earlier ?? api.latestRecordDay(undefined, new Date(previousMonthEnd).toISOString()),
    later ?? (async () => {
      if (nextMonth > today.slice(0, 7)) return null;
      const endOfToday = new Date(localDay(shiftDay(today, 1)).getTime() - 1);
      const last = await api.latestRecordDay(localDay(nextMonth + "-01").toISOString(), endOfToday.toISOString());
      if (!last) return null;
      for (let key = nextMonth; key <= last.slice(0, 7); key = shiftMonth(key, 1)) {
        const found = (await api.activeDays(key)).find(date => date <= today);
        if (found) return found;
      }
      return null;
    })(),
  ]);
  return { previous, next };
}

export function DayNavigation({ day, today, setDay, detailed, setDetailed, lang, ready }: Props) {
  const t = words(lang);
  const [dateDirection, setDateDirection] = useState(1);
  const [calendarOpen, setCalendarOpen] = useState(false);
  const dateArea = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const load = useCallback(() => adjacentDays(day, today), [day, today]);
  const { data: adjacent } = useResource(day + today, load, 20_000, ready);
  const date = localDay(day);
  const locale = lang === "zh" ? "zh-CN" : "en";
  const dateText = new Intl.DateTimeFormat(locale, { month: "long", day: "numeric", weekday: lang === "en" ? "long" : undefined }).format(date);
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "long" }).format(date);

  useEffect(() => {
    if (!calendarOpen) return;
    const outside = (event: PointerEvent) => {
      if (!dateArea.current?.contains(event.target as Node)) setCalendarOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setCalendarOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [calendarOpen]);

  function selectDay(key: string) {
    if (key === day) return;
    setDateDirection(key > day ? 1 : -1);
    setDay(key);
  }

  return <div className="day-line">
    <div className="date-area" ref={dateArea}>
      <h1>
        <button ref={trigger} className="date-button" title={t.calendar} aria-expanded={calendarOpen}
          aria-haspopup="dialog" onClick={() => setCalendarOpen(!calendarOpen)}>
          <span className="date-roll"><span key={day} className={dateDirection > 0 ? "date-number forward" : "date-number backward"}>{dateText}</span></span>{lang === "zh" && <span className="weekday">{weekday}</span>}
          <CaretDownIcon size={12} className="date-caret" aria-hidden />
        </button>
      </h1>
      {calendarOpen && <Calendar day={day} today={today} lang={lang} ready={ready} pick={key => {
        selectDay(key);
        setCalendarOpen(false);
        trigger.current?.focus();
      }} />}
    </div>
    <div className="day-controls">
      <div className="day-arrows">
        <button className="icon-button" aria-label={t.previousDay} title={t.previousDay} disabled={!adjacent?.previous}
          onClick={() => adjacent?.previous && selectDay(adjacent.previous)}><CaretLeftIcon size={14} /></button>
        <button className="text-button neutral today-button" disabled={day === today} onClick={() => selectDay(today)}>{t.today}</button>
        <button className="icon-button" aria-label={t.nextDay} title={t.nextDay} disabled={!adjacent?.next}
          onClick={() => adjacent?.next && selectDay(adjacent.next)}><CaretRightIcon size={14} /></button>
      </div>
      <div className="density">
        <button aria-pressed={!detailed} onClick={() => setDetailed(false)}>{t.simple}</button>
        <button aria-pressed={detailed} onClick={() => setDetailed(true)}>{t.detailed}</button>
      </div>
    </div>
  </div>;
}

function Calendar({ day, today, lang, ready, pick }: {
  day: string; today: string; lang: Lang; ready: boolean; pick: (day: string) => void;
}) {
  const [month, setMonth] = useState(day.slice(0, 7));
  const selected = useRef<HTMLButtonElement>(null);
  const t = words(lang);
  const first = localDay(month + "-01");
  const locale = lang === "zh" ? "zh-CN" : "en";
  const monthText = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(first);
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" });
  const fullDate = new Intl.DateTimeFormat(locale, { dateStyle: "full" });
  const load = useCallback(() => api.activeDays(month), [month]);
  const activity = new Set(useResource(month, load, 20_000, ready).data ?? []);
  const firstWeekDay = first.getDay();
  const lastDay = Number(shiftDay(shiftMonth(month, 1) + "-01", -1).slice(-2));

  useEffect(() => { selected.current?.focus(); }, []);

  return <div className="day-calendar" role="dialog" aria-label={t.calendar}>
    <header className="calendar-head">
      <button className="icon-button" aria-label={t.previousMonth} title={t.previousMonth} onClick={() => setMonth(shiftMonth(month, -1))}><CaretLeftIcon size={14} /></button>
      <h2 aria-live="polite">{monthText}</h2>
      <button className="icon-button" aria-label={t.nextMonth} title={t.nextMonth} disabled={month >= today.slice(0, 7)}
        onClick={() => setMonth(shiftMonth(month, 1))}><CaretRightIcon size={14} /></button>
    </header>
    <div className="calendar-grid">
      {Array.from({ length: 7 }, (_, i) => <span key={i} className="calendar-weekday">{weekday.format(new Date(2026, 0, 4 + i))}</span>)}
      {Array.from({ length: firstWeekDay }, (_, i) => <span key={"gap-" + i} aria-hidden />)}
      {Array.from({ length: lastDay }, (_, i) => {
        const key = toDayKey(new Date(first.getFullYear(), first.getMonth(), i + 1));
        const hasActivity = activity.has(key);
        return <button key={key} ref={key === day ? selected : undefined}
          aria-label={fullDate.format(localDay(key)) + (hasActivity ? (lang === "zh" ? "，有记录" : ", has records") : "")}
          aria-pressed={key === day} aria-current={key === today ? "date" : undefined} disabled={key > today}
          onClick={() => pick(key)}>
          <span>{i + 1}</span><i data-active={hasActivity} aria-hidden />
        </button>;
      })}
    </div>
  </div>;
}
