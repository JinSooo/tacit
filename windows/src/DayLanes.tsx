import { useEffect, useRef, useState, type PointerEvent } from "react";
import { CaretLeftIcon, CaretRightIcon, MinusIcon, PlusIcon } from "@phosphor-icons/react";
import type { RecordSummary, TimelineItem } from "./backendTypes";
import { formatTime, type Lang } from "./i18n";
import { sourceLabel } from "./SourceIcons";
import { words } from "./words";

export type TimeRange = [number, number];
const colors = ["#698da0", "#a58a53", "#8d7aa7", "#76966d", "#b47c72"];
const rowHeight = 24;

export function recordRange(record: RecordSummary): TimeRange {
  const start = Date.parse(record.t_start);
  return [start, Math.max(start, Date.parse(record.t_end ?? "") || start)];
}

export function overlaps([start, end]: TimeRange, [from, to]: TimeRange) {
  return start < to && end >= from;
}

export function DayLanes({ records, chapters, domain, lang, source, setSource, brush, setBrush, selected, reveal }: {
  records: RecordSummary[]; chapters: TimelineItem[]; domain: TimeRange; lang: Lang;
  source?: string; setSource: (source?: string) => void;
  brush?: TimeRange; setBrush: (range?: TimeRange) => void; selected?: string; reveal: (id: string) => void;
}) {
  const t = words(lang);
  const [windowRange, setWindowRange] = useState<TimeRange>();
  const [drag, setDrag] = useState<TimeRange>();
  const origin = useRef<number | undefined>(undefined);
  const canvas = useRef<HTMLCanvasElement>(null);
  const full = domain[1] - domain[0];
  const [from, to] = windowRange ?? domain;
  const span = to - from;
  const lanes = new Map<string, { record: RecordSummary; range: TimeRange }[]>();
  for (const record of records) {
    const list = lanes.get(record.source) ?? [];
    list.push({ record, range: recordRange(record) });
    lanes.set(record.source, list);
  }
  const sources = [...lanes.keys()].sort();
  const format = (ms: number) => formatTime(new Date(ms).toISOString(), lang);
  const visibleChapters = chapters.map(item => ({ item, start: Date.parse(item.t_start), end: Date.parse(item.t_end) }))
    .filter(({ start, end }) => overlaps([start, end], [from, to])).sort((a, b) => a.start - b.start);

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
          ctx.fillStyle = record.id === selected ? style.getPropertyValue("--accent") : colors[i % colors.length];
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

  function show(start: number, length: number) {
    const width = Math.max(Math.min(full, 15 * 60_000), Math.min(full, length));
    const left = Math.max(domain[0], Math.min(start, domain[1] - width));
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
        {visibleChapters.map(({ item, start, end }, index) => {
          const left = Math.max(0, (start - from) / span);
          const next = visibleChapters[index + 1]?.start ?? to;
          return <button key={item.id} title={item.title}
            style={{ left: `${left * 100}%`, width: `${Math.max(0, Math.min(1 - left, (next - Math.max(start, from)) / span)) * 100}%` }}
            onClick={() => setBrush([start, Math.max(start + 1, end)])}>{item.title}</button>;
        })}
      </div>}
      <div className="lane-labels">
        {sources.map(name => <button key={name} type="button" aria-pressed={source === name}
          onClick={() => setSource(source === name ? undefined : name)}>{sourceLabel({ source: name }, lang)}</button>)}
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
      <button className="icon-button" title={t.panEarlier} aria-label={t.panEarlier} disabled={from <= domain[0]} onClick={() => show(from - span / 2, span)}><CaretLeftIcon size={16} /></button>
      <button className="icon-button" title={t.panLater} aria-label={t.panLater} disabled={to >= domain[1]} onClick={() => show(from + span / 2, span)}><CaretRightIcon size={16} /></button>
      <button className="icon-button" title={t.zoomOut} aria-label={t.zoomOut} disabled={span >= full} onClick={() => show(from - span / 2, span * 2)}><MinusIcon size={16} /></button>
      <button className="icon-button" title={t.zoomIn} aria-label={t.zoomIn} disabled={span <= Math.min(full, 15 * 60_000)} onClick={() => show(from + span / 4, span / 2)}><PlusIcon size={16} /></button>
    </div>
  </div>;
}
