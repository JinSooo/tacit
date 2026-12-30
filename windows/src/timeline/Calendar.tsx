import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CaretDownIcon, CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import { api } from "../api";
import { localDay, shiftDay, shiftMonth, toDayKey } from "../dates";
import type { Lang } from "../i18n";
import { readLocalActiveDays } from "../localTimeline";
import { useCalendarDays, useReaderVersion, type CalendarRead } from "../ReaderState";
import { cutResourceEpoch, subscribeCutResources } from "../segment-delete/withdrawal";
import { FrontPage } from "../ui/Toolbar";
import { useResource } from "../useResource";
import { words } from "../words";

export const CalendarWeekStart = createContext(0);

export interface DayChoice { day: string; today: string; pick: (day: string) => void; lang: Lang; ready: boolean; offline?: boolean; remote?: boolean; min?: string; max?: string; label?: string }

/** The date is the way into the calendar, both the large one above the page and the small one in the toolbar. */
export function DateButton({ className, children, weekday, caret = 12, disabled, labelledBy, ...choice }: DayChoice & {
  className: string; children: ReactNode; weekday?: ReactNode; caret?: number; disabled?: boolean; labelledBy?: string;
}) {
  const cached = useCalendarDays();
  const [localCache] = useState(() => new Map<string, CalendarRead>());
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const front = useContext(FrontPage);
  useEffect(() => { if (!front) setOpen(false); }, [front]);
  const { day, lang } = choice;
  const fullDate = new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", { dateStyle: "full" }).format(localDay(day));
  const title = choice.label ?? words(lang).calendar;
  const arrow = <CaretDownIcon size={caret} className="date-caret" aria-hidden />;
  function close(focus: boolean) {
    setOpen(false);
    if (focus) trigger.current?.focus({ preventScroll: true });
  }
  return <>
    <button ref={trigger} type="button" className={className} data-selected-day={day} disabled={disabled} title={title} aria-label={title + ", " + fullDate} aria-expanded={open}
      aria-labelledby={labelledBy} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
      {children}{weekday ? <span className="weekday-control">{weekday}{arrow}</span> : arrow}
    </button>
    {open && <CalendarPopover {...choice} cached={cached ?? localCache} trigger={trigger} close={close} />}
  </>;
}

function CalendarPopover({ trigger, close, pick, cached, ...choice }: DayChoice & { cached: Map<string, CalendarRead>; trigger: React.RefObject<HTMLButtonElement | null>; close: (focus: boolean) => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const dismiss = useRef(close);
  dismiss.current = close;
  const [place, setPlace] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    const button = trigger.current?.getBoundingClientRect(), element = panel.current;
    if (!button || !element) return;
    const edge = 8, below = button.bottom + 6;
    setPlace({
      left: Math.max(edge, Math.min(button.left, window.innerWidth - element.offsetWidth - edge)),
      top: Math.max(edge, Math.min(below, window.innerHeight - element.offsetHeight - edge)),
    });
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      setPlace(current => current && { ...current, top: Math.max(edge, Math.min(below, window.innerHeight - element.offsetHeight - edge)) });
    });
    resize?.observe(element);
    return () => resize?.disconnect();
  }, [trigger]);
  useEffect(() => {
    const outside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && (panel.current?.contains(target) || event.type === "pointerdown" && trigger.current?.contains(target))) return;
      dismiss.current(false);
    };
    const gone = () => dismiss.current(false);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("resize", gone);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", gone);
    };
  }, [trigger]);
  // Placed before the first paint. It is never hidden meanwhile: a hidden element cannot take the focus.
  return createPortal(<div ref={panel} className="day-calendar" role="dialog" aria-label={choice.label ?? words(choice.lang).calendar} style={place}
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      close(true);
    }}>
    <Calendar {...choice} cached={cached} pick={key => { pick(key); close(true); }} />
  </div>, trigger.current?.closest("dialog") ?? document.body);
}

function Calendar({ day, today, lang, ready, offline, remote, pick, min, max = today, cached }: DayChoice & { cached: Map<string, CalendarRead> }) {
  const limit = (key: string) => key > max ? max : min && key < min ? min : key;
  const [month, setMonth] = useState(() => limit(day).slice(0, 7));
  const grid = useRef<HTMLDivElement>(null);
  // The day the arrow keys are on. It stays inside the month on screen.
  const [cursor, setCursor] = useState(() => limit(day));
  const moved = useRef(true);
  const t = words(lang), weekStart = useContext(CalendarWeekStart);
  const first = localDay(month + "-01");
  const locale = lang === "zh" ? "zh-CN" : "en";
  const monthText = lang === "zh" ? `${first.getFullYear()} 年 ${first.getMonth() + 1} 月`
    : new Intl.DateTimeFormat(locale, { month: "long", year: "numeric" }).format(first);
  const weekdays = lang === "zh" ? ["日", "一", "二", "三", "四", "五", "六"] : ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];
  const fullDate = new Intl.DateTimeFormat("en", { month: "long", day: "numeric", year: "numeric" });
  const version = useReaderVersion(), epoch = useSyncExternalStore(subscribeCutResources, cutResourceEpoch);
  const key = `${version}:${epoch}:${month}`;
  const currentMonth = month === today.slice(0, 7);
  const load = useCallback(async (signal: AbortSignal) => {
    const found = cached.get(key);
    if (found?.authoritative && (offline || !currentMonth && Date.now() - found.at < 300_000)) return found;
    const dates = await readLocalActiveDays(month, {
      readDay: api.day, readTimeZone: api.hubTimeZone, activeDays: api.activeDays, latestRecordDay: api.latestRecordDay,
      signal, remote, offline,
    });
    return { dates, at: Date.now(), authoritative: !offline };
  }, [month, remote, offline, cached, key, currentMonth]);
  const { data } = useResource(key, load, 20_000, ready);
  useEffect(() => {
    const found = cached.get(key);
    if (!data && !found) return;
    cached.delete(key);
    cached.set(key, data ?? found!);
    if (cached.size > 24) cached.delete(cached.keys().next().value!);
  }, [data, cached, key]);
  const activity = new Set(ready ? (data ?? cached.get(key))?.dates : undefined);
  const lastDay = Number(shiftDay(shiftMonth(month, 1) + "-01", -1).slice(-2));

  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    grid.current?.querySelector<HTMLElement>(`[data-day="${cursor}"]`)?.focus({ preventScroll: true });
  }, [cursor, month]);

  function show(next: string) {
    setMonth(next);
    if (!cursor.startsWith(next)) setCursor(limit(next === today.slice(0, 7) ? today : next + "-01"));
  }
  function move(event: KeyboardEvent) {
    const step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
    const next = step ? shiftDay(cursor, step) : event.key === "Home" ? month + "-01"
      : event.key === "End" ? month + "-" + String(lastDay).padStart(2, "0") : undefined;
    if (!next) return;
    event.preventDefault();
    const target = limit(next);
    moved.current = true;
    setCursor(target);
    setMonth(target.slice(0, 7));
  }

  return <>
    <header className="calendar-head">
      <h2 aria-live="polite">{monthText}</h2>
      <button type="button" className="icon-button" aria-label={t.previousMonth} title={t.previousMonth} disabled={!!min && month <= min.slice(0, 7)} onClick={() => show(shiftMonth(month, -1))}><CaretLeftIcon size={12} aria-hidden /></button>
      <button type="button" className="icon-button" aria-label={t.nextMonth} title={t.nextMonth} disabled={month >= max.slice(0, 7)}
        onClick={() => show(shiftMonth(month, 1))}><CaretRightIcon size={12} aria-hidden /></button>
    </header>
    <div className="calendar-grid" ref={grid} onKeyDown={move}>
      {Array.from({ length: 7 }, (_, i) => <span key={i} className="calendar-weekday" aria-hidden>{weekdays[(i + weekStart) % 7]}</span>)}
      {Array.from({ length: (first.getDay() - weekStart + 7) % 7 }, (_, i) => <span key={"gap-" + i} aria-hidden />)}
      {Array.from({ length: lastDay }, (_, i) => {
        const key = toDayKey(new Date(first.getFullYear(), first.getMonth(), i + 1));
        const hasActivity = activity.has(key);
        const date = lang === "zh" ? `${first.getFullYear()} 年 ${first.getMonth() + 1} 月 ${i + 1} 日` : fullDate.format(localDay(key));
        const label = [date, key === today ? t.today : undefined, hasActivity ? (lang === "zh" ? "有记录" : "has activity") : undefined]
          .filter(Boolean).join(lang === "zh" ? "，" : ", ");
        return <button key={key} type="button" data-day={key} tabIndex={key === cursor ? 0 : -1}
          aria-label={label}
          aria-pressed={key === day} aria-current={key === today ? "date" : undefined} disabled={key !== limit(key)}
          onClick={() => pick(key)}>
          <span>{i + 1}</span><i data-active={hasActivity} aria-hidden />
        </button>;
      })}
    </div>
    {today === limit(today) && (day !== today || month !== today.slice(0, 7)) && <button type="button" className="link calendar-today" onClick={() => pick(today)}>
      {lang === "zh" ? "回到今天" : "Today"}
    </button>}
  </>;
}
