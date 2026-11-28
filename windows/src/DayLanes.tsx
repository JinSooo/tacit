import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { CaretLeftIcon, CaretRightIcon, MinusIcon, PlusIcon } from "@phosphor-icons/react";
import type { DayChapter, RecordSummary } from "./backendTypes";
import { formatTime, type Lang } from "./i18n";
import { toDayKey } from "./dates";
import { isSkeleton } from "./SourceIcons";
import { words } from "./words";

export type TimeRange = [number, number];
const colors = {
  screen: "#698da0", browser: "#8d7aa7", agent: "#a58a53",
  terminal: "#76966d", voice: "#b47c72", other: "#8f8174",
};
type Lane = keyof typeof colors;
const laneOrder = Object.keys(colors) as Lane[];
const hour = 3_600_000;

function laneFor(source: string): Lane {
  if (source.endsWith(".browser")) return "browser";
  if (isSkeleton(source)) return "screen";
  if (source.endsWith(".session") || source === "claude.desktop") return "agent";
  if (source.endsWith(".shell") || source.endsWith(".git")) return "terminal";
  if (source.endsWith(".audio") || source.includes("wechat") || source === "android.notification") return "voice";
  return "other";
}

function chapterRanges(chapters: DayChapter[] | undefined, day: string, endOfDay: number) {
  return (chapters ?? []).flatMap(chapter => {
    const start = Date.parse(day + "T" + chapter.start.slice(0, 5) + ":00");
    const end = Date.parse(day + "T" + chapter.end.slice(0, 5) + ":00");
    return Number.isFinite(start) && Number.isFinite(end)
      ? [{ title: chapter.text, start, end: end <= start ? endOfDay : end }] : [];
  });
}
const rowHeight = 24;

export function recordRange(record: RecordSummary): TimeRange {
  const start = Date.parse(record.t_start);
  return [start, Math.max(start, Date.parse(record.t_end ?? "") || start)];
}

export function overlaps([start, end]: TimeRange, [from, to]: TimeRange) {
  return start < to && end >= from;
}

export function DayLanes({ records, chapters, day, domain, lang, source, setSource, brush, setBrush, selected, reveal }: {
  records: RecordSummary[]; chapters?: DayChapter[]; day: string; domain: TimeRange; lang: Lang;
  source?: string; setSource: (source?: Lane) => void;
  brush?: TimeRange; setBrush: (range?: TimeRange) => void; selected?: string; reveal: (id: string) => void;
}) {
  const t = words(lang);
  const [windowRange, setWindowRange] = useState<TimeRange>();
  const [drag, setDrag] = useState<TimeRange>();
  const origin = useRef<number | undefined>(undefined);
  const canvas = useRef<HTMLCanvasElement>(null);
  const parsedChapters = chapterRanges(chapters, day, domain[1]);
  const lanes = useMemo(() => {
    const result = new Map<Lane, { record: RecordSummary; range: TimeRange }[]>();
    for (const record of records) {
      const name = laneFor(record.source);
      const list = result.get(name) ?? [];
      list.push({ record, range: recordRange(record) });
      result.set(name, list);
    }
    return result;
  }, [records]);
  const sources = laneOrder.filter(name => lanes.has(name));
  const [first, last] = records.reduce(([start, end], record) => {
    const [a, b] = recordRange(record);
    return [Math.min(start, a), Math.max(end, b)];
  }, [domain[1], day === toDayKey() ? Date.now() : domain[0]]);
  const low = Math.min(first, ...parsedChapters.map(chapter => chapter.start));
  const high = Math.max(last, ...parsedChapters.map(chapter => chapter.end));
  const end = Math.min(domain[1], domain[0] + (Math.floor((high - domain[0]) / hour) + 1) * hour);
  const start = Math.max(domain[0], Math.min(end - 4 * hour, domain[0] + Math.floor((low - domain[0]) / hour) * hour));
  const fullEnd = Math.max(end, Math.min(domain[1], start + 4 * hour));
  const full = fullEnd - start;
  const span = windowRange ? Math.min(full, windowRange[1] - windowRange[0]) : full;
  const from = Math.max(start, Math.min(windowRange?.[0] ?? start, fullEnd - span));
  const to = from + span;
  const format = (ms: number) => formatTime(new Date(ms).toISOString(), lang);
  const visibleChapters = parsedChapters.filter(({ start, end }) => overlaps([start, end], [from, to]))
    .sort((a, b) => a.start - b.start);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    function draw() {
      if (!element) return;
      const width = element.clientWidth;
      const height = element.clientHeight;
      const scale = window.devicePixelRatio || 1;
      element.width = Math.round(width * scale);
      element.height = Math.round(height * scale);
      const ctx = element.getContext("2d");
      if (!ctx) return;
      ctx.scale(scale, scale);
      const style = getComputedStyle(element);
      const x = (time: number) => Math.min(width, Math.max(0, (time - from) / span * width));
      sources.forEach((name, i) => {
        const y = i * rowHeight + 7;
        ctx.fillStyle = style.getPropertyValue("--fill");
        ctx.fillRect(0, y, width, 10);
        // Paint only intervals intersecting the current viewport, without a DOM node per record.
        ctx.globalAlpha = source && source !== name ? .26 : .82;
        for (const { record, range } of lanes.get(name) ?? []) {
          if (!overlaps(range, [from, to])) continue;
          ctx.fillStyle = record.id === selected ? style.getPropertyValue("--accent") : colors[name];
          const left = Math.min(width - 2, x(range[0]));
          ctx.fillRect(left, y, Math.max(2, x(range[1]) - left), 10);
        }
        ctx.globalAlpha = 1;
      });
      const range = drag ?? brush;
      if (range && overlaps(range, [from, to])) {
        ctx.globalAlpha = .18;
        ctx.fillStyle = style.getPropertyValue("--accent");
        ctx.fillRect(x(range[0]), 0, x(range[1]) - x(range[0]), height);
      }
    }
    const observer = new ResizeObserver(draw);
    observer.observe(element);
    const theme = matchMedia("(prefers-color-scheme: dark)");
    theme.addEventListener("change", draw);
    draw();
    return () => { observer.disconnect(); theme.removeEventListener("change", draw); };
  });

  function show(position: number, length: number) {
    const width = Math.max(Math.min(full, 15 * 60_000), Math.min(full, length));
    const left = Math.max(start, Math.min(position, fullEnd - width));
    setWindowRange(width === full ? undefined : [left, left + width]);
  }

  function locate(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const time = from + x * span;
    const sourceName = sources[Math.floor((event.clientY - rect.top) / rowHeight)];
    const tolerance = 4 * span / rect.width;
    const hit = (lanes.get(sourceName) ?? []).find(({ range: [a, b] }) => a <= time + tolerance && b >= time - tolerance);
    return { time, hit, tolerance };
  }

  return <div className="day-lanes">
    <div className="lane-plot">
      {visibleChapters.length > 0 && <div className="lane-chapters">
        {visibleChapters.map(({ title, start, end }, index) => {
          const left = Math.max(0, (start - from) / span);
          const next = visibleChapters[index + 1]?.start ?? to;
          return <button key={index} title={title} aria-label={title}
            style={{ left: `${left * 100}%`, width: `${Math.max(0, Math.min(1 - left, (Math.min(next, end) - Math.max(start, from)) / span)) * 100}%` }}
            onClick={() => setBrush([start, Math.max(start + 1, end)])}><span>{title}</span></button>;
        })}
      </div>}
      <div className="lane-labels">
        {sources.map(name => <button key={name} type="button" aria-pressed={source === name}
          onClick={() => setSource(source === name ? undefined : name)}>{t.lanes[name]}</button>)}
      </div>
      <canvas ref={canvas} style={{ height: sources.length * rowHeight }} aria-hidden="true"
        onPointerDown={event => {
          if (event.button !== 0) return;
          origin.current = locate(event).time;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const { time, hit } = locate(event);
          if (origin.current === undefined) event.currentTarget.title = hit?.record.title ?? "";
          else setDrag([Math.min(origin.current, time), Math.max(origin.current, time)]);
        }}
        onPointerCancel={() => { origin.current = undefined; setDrag(undefined); }}
        onPointerUp={event => {
          const { time, hit, tolerance } = locate(event);
          const start = origin.current;
          origin.current = undefined;
          setDrag(undefined);
          if (start === undefined) return;
          if (Math.abs(start - time) > tolerance) setBrush([Math.min(start, time), Math.max(start, time)]);
          else if (hit) reveal(hit.record.id);
        }} />
      <div className="lane-ticks mono-numbers">{[0, .25, .5, .75, 1].map(part =>
        <span key={part}>{format(from + span * part)}</span>)}</div>
    </div>
    <div className="lane-tools">
      <button className="icon-button" title={t.panEarlier} aria-label={t.panEarlier} disabled={from <= start} onClick={() => show(from - span / 2, span)}><CaretLeftIcon size={16} /></button>
      <button className="icon-button" title={t.panLater} aria-label={t.panLater} disabled={to >= fullEnd} onClick={() => show(from + span / 2, span)}><CaretRightIcon size={16} /></button>
      <button className="icon-button" title={t.zoomOut} aria-label={t.zoomOut} disabled={span >= full} onClick={() => show(from - span / 2, span * 2)}><MinusIcon size={16} /></button>
      <button className="icon-button" title={t.zoomIn} aria-label={t.zoomIn} disabled={span <= Math.min(full, 15 * 60_000)} onClick={() => show(from + span / 4, span / 2)}><PlusIcon size={16} /></button>
    </div>
  </div>;
}

export function matchesLane(record: RecordSummary, lane: string | undefined) {
  return !lane || laneFor(record.source) === lane;
}
