import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ArrowsOutIcon, MagnifyingGlassPlusIcon } from "@phosphor-icons/react";
import type { DayChapter, RecordSummary } from "./backendTypes";
import { formatTime, type Lang } from "./i18n";
import { isSkeleton } from "./SourceIcons";
import { words } from "./words";

import type { TimeRange } from "./timeRanges";
export type { TimeRange } from "./timeRanges";
const colors = {
  screen: ["#65599b", "#a79acc"], browser: ["#3b718d", "#83afc9"], agent: ["#965c45", "#cf947a"],
  terminal: ["#836a31", "#c6ab6a"], voice: ["#8e5574", "#c791b0"], other: [],
};
export type Lane = keyof typeof colors;
const laneOrder = Object.keys(colors) as Lane[];
const hour = 3_600_000;
const minSpan = 3 * 60_000;
const axisHeight = 18;
const rowHeight = 16;
const rowPitch = 21;
const tickSteps = [1, 2, 5, 10, 15, 30, 60, 120, 180].map(minutes => minutes * 60_000);
const descendingTickSteps = [...tickSteps].reverse();

function laneFor(source: string): Lane {
  if (source.endsWith(".browser")) return "browser";
  if (isSkeleton(source)) return "screen";
  if (source.endsWith(".session") || source === "claude.desktop") return "agent";
  if (source.endsWith(".shell") || source.endsWith(".git")) return "terminal";
  if (source.endsWith(".audio") || source.includes("wechat") || source === "android.notification" || source === "mac.calendar") return "voice";
  return "other";
}

export function availableLanes(records: RecordSummary[]) {
  const present = new Set(records.map(record => laneFor(record.source)));
  return laneOrder.filter(lane => present.has(lane));
}

function chapterRanges(chapters: DayChapter[] | undefined, day: string, [dayStart, dayEnd]: TimeRange) {
  return (chapters ?? []).flatMap((chapter, id) => {
    if ("t_start" in chapter) {
      const start = Math.max(dayStart, Date.parse(chapter.t_start));
      const end = Math.min(dayEnd, Date.parse(chapter.t_end));
      return start < end ? [{ id, title: chapter.text, start, end }] : [];
    }
    const start = Date.parse(day + "T" + chapter.start.slice(0, 5) + ":00");
    const end = Date.parse(day + "T" + chapter.end.slice(0, 5) + ":00");
    return Number.isFinite(start) && Number.isFinite(end)
      ? [{ id, title: chapter.text, start, end: end <= start ? dayEnd : end }] : [];
  });
}

export function recordRange(record: RecordSummary): TimeRange {
  const start = Date.parse(record.t_start);
  return [start, Math.max(start, Date.parse(record.t_end ?? "") || start)];
}

export function overlaps([start, end]: TimeRange, [from, to]: TimeRange) {
  return start < to && end >= from;
}

function clampWindow([from, to]: TimeRange, position: number, length: number): TimeRange {
  const span = Math.min(to - from, Math.max(minSpan, length));
  const start = Math.max(from, Math.min(position, to - span));
  return [start, start + span];
}

function tickIntervals(span: number, width: number) {
  const major = tickSteps.find(step => span / step <= width / 72) ?? tickSteps.at(-1)!;
  const minor = descendingTickSteps.find(step => step < major && major % step === 0 && span / step <= width / 12);
  return { major, minor: minor ?? major };
}

function roundedBar(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius = 6) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, Math.min(radius, width / 2, height / 2));
}

export function DayLanes({ records, chapters, day, domain, lang, source, setSource, brush, setBrush, selected, reveal }: {
  records: RecordSummary[]; chapters?: DayChapter[]; day: string; domain: TimeRange; lang: Lang;
  source?: Lane; setSource: (source?: Lane) => void;
  brush?: TimeRange; setBrush: (range?: TimeRange) => void; selected?: string; reveal: (id: string) => void;
}) {
  const t = words(lang);
  const [windowRange, setWindowRange] = useState<TimeRange>();
  const [drag, setDrag] = useState<TimeRange>();
  const [now, setNow] = useState(Date.now);
  const [plotWidth, setPlotWidth] = useState(0);
  const origin = useRef<number | undefined>(undefined);
  const canvas = useRef<HTMLCanvasElement>(null);
  const parsedChapters = chapterRanges(chapters, day, domain);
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
  const today = now >= domain[0] && now < domain[1];
  const [first, last] = records.reduce(([start, end], record) => {
    const [a, b] = recordRange(record);
    return [Math.min(start, a), Math.max(end, b)];
  }, records.length ? [domain[1], domain[0]] : [domain[0] + 8 * hour, domain[0] + 20 * hour]);
  const low = Math.min(first, ...parsedChapters.map(chapter => chapter.start));
  const high = Math.max(today ? Math.max(last, now) : last, ...parsedChapters.map(chapter => chapter.end));
  const startOfHour = (ms: number) => domain[0] + Math.floor((ms - domain[0]) / hour) * hour;
  const dayStart = Math.max(domain[0], Math.min(domain[1] - hour, startOfHour(low)));
  const fullEnd = Math.min(domain[1], Math.max(dayStart + 4 * hour, startOfHour(high) + hour));
  const fullStart = Math.max(domain[0], Math.min(dayStart, fullEnd - 4 * hour));
  const fullSpan = fullEnd - fullStart;
  const [from, to] = windowRange ? clampWindow([fullStart, fullEnd], windowRange[0], windowRange[1] - windowRange[0]) : [fullStart, fullEnd];
  const span = to - from;
  const zoomed = span < fullSpan;
  const format = (ms: number) => formatTime(new Date(ms).toISOString(), lang);
  const fraction = (ms: number) => (ms - from) / span;
  const lanesTop = axisHeight + (parsedChapters.length ? 34 : 4);
  const height = lanesTop + sources.length * rowPitch - (sources.length ? 3 : 0);
  const { major, minor } = tickIntervals(span, plotWidth);
  const firstTick = (step: number) => domain[0] + Math.ceil((from - domain[0]) / step) * step;
  const ticks = Array.from({ length: Math.max(0, Math.floor((to - firstTick(major)) / major) + 1) }, (_, i) => firstTick(major) + i * major);
  const visibleChapters = parsedChapters.filter(({ start, end }) => end > from && start < to)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  useEffect(() => {
    if (!today) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [today]);

  useEffect(() => {
    setWindowRange(undefined);
    setNow(Date.now());
  }, [day]);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setPlotWidth(element.clientWidth));
    setPlotWidth(element.clientWidth);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = canvas.current;
    if (!element || !plotWidth) return;
    const contrast = matchMedia("(forced-colors: active)");
    function draw() {
      if (!element) return;
      const scale = window.devicePixelRatio || 1;
      element.width = Math.round(plotWidth * scale);
      element.height = Math.round(height * scale);
      const ctx = element.getContext("2d");
      if (!ctx) return;
      ctx.scale(scale, scale);
      const style = getComputedStyle(element);
      const accent = style.getPropertyValue("--accent");
      const ink = style.getPropertyValue("--ink");
      const dark = document.documentElement.dataset.theme === "dark";
      const x = (time: number) => fraction(time) * plotWidth;
      const line = (px: number, top: number, color: string, alpha = 1) => {
        ctx.globalAlpha = alpha;
        ctx.fillStyle = color;
        ctx.fillRect(Math.min(plotWidth - 1, px), top, 1, height - top);
        ctx.globalAlpha = 1;
      };
      for (let tick = firstTick(minor); tick <= to; tick += minor) {
        line(x(tick), axisHeight, ink, (tick - domain[0]) % major === 0 ? .08 : .035);
      }
      let selectedBar: [number, number, number, number] | undefined;
      const filter = drag ?? brush;
      sources.forEach((name, i) => {
        const y = lanesTop + i * rowPitch;
        ctx.fillStyle = ink;
        ctx.globalAlpha = source && source !== name ? .02 : .05;
        roundedBar(ctx, 0, y, plotWidth, rowHeight);
        ctx.fill();
        for (const { record, range } of lanes.get(name) ?? []) {
          if (!overlaps(range, [from, to])) continue;
          const left = Math.min(plotWidth - 2, Math.max(0, x(range[0])));
          const width = Math.max(2, Math.min(plotWidth, x(range[1])) - left);
          const inset = width > 2 ? 2 : 3;
          const rect = [left, y + inset, width, rowHeight - 2 * inset] as const;
          const dim = (source && source !== name) || (filter && !overlaps(range, filter));
          ctx.globalAlpha = dim ? .25 : .9;
          ctx.fillStyle = record.id === selected ? accent : contrast.matches ? ink : colors[name][dark ? 1 : 0] || style.getPropertyValue("--muted");
          roundedBar(ctx, ...rect);
          ctx.fill();
          if (record.id === selected) selectedBar = [...rect];
        }
      });
      ctx.globalAlpha = 1;
      if (filter && overlaps(filter, [from, to])) {
        const left = Math.max(0, x(filter[0]));
        roundedBar(ctx, left, axisHeight, Math.max(2, Math.min(plotWidth, x(filter[1])) - left), height - axisHeight);
        ctx.globalAlpha = .08;
        ctx.fillStyle = accent;
        ctx.fill();
        ctx.globalAlpha = .55;
        ctx.strokeStyle = accent;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      if (selectedBar) {
        const [left, top, width, barHeight] = selectedBar;
        ctx.strokeStyle = accent;
        roundedBar(ctx, left - 2, top - 2, width + 4, barHeight + 4);
        ctx.stroke();
      }
      if (today && now >= from && now <= to) {
        const px = x(now);
        line(px, axisHeight - 2, accent);
        ctx.beginPath();
        ctx.arc(px, axisHeight - 2, 3, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
    const theme = new MutationObserver(draw);
    theme.observe(document.documentElement, { attributeFilter: ["data-theme", "data-accent"] });
    contrast.addEventListener("change", draw);
    draw();
    return () => {
      theme.disconnect();
      contrast.removeEventListener("change", draw);
    };
  });

  function show(position: number, length: number) {
    const next = clampWindow([fullStart, fullEnd], position, length);
    setWindowRange(next[1] - next[0] === fullSpan ? undefined : next);
  }

  function zoom(factor: number, anchor: number) {
    const next = Math.min(fullSpan, Math.max(minSpan, span * factor));
    show(from + (span - next) * anchor, next);
  }

  useEffect(() => {
    const element = canvas.current?.parentElement;
    if (!element) return;
    function wheel(event: WheelEvent) {
      if (!element || origin.current !== undefined) return;
      const { left, width } = element.getBoundingClientRect();
      if (!width) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? width : 1;
      if ((event.ctrlKey || event.metaKey) && event.deltaY) {
        event.preventDefault();
        const anchor = Math.min(1, Math.max(0, (event.clientX - left) / width));
        zoom(Math.exp(event.deltaY * unit * .01), anchor);
      } else if (zoomed && Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        event.preventDefault();
        show(from + event.deltaX * unit / width * span, span);
      }
    }
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  });

  function onPlotKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.target !== event.currentTarget || event.altKey || event.metaKey || event.ctrlKey) return;
    switch (event.key) {
      case "+":
      case "=": zoom(.5, .5); break;
      case "-": zoom(2, .5); break;
      case "ArrowLeft": if (!zoomed) return; show(from - span / 2, span); break;
      case "ArrowRight": if (!zoomed) return; show(from + span / 2, span); break;
      case "Home": if (!zoomed) return; setWindowRange(undefined); break;
      default: return;
    }
    event.preventDefault();
  }

  function locate(event: PointerEvent<HTMLCanvasElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const time = from + x * span;
    const sourceName = sources[Math.floor((event.clientY - rect.top - lanesTop) / rowPitch)];
    const tolerance = 4 * span / rect.width;
    let hit: RecordSummary | undefined;
    let closest = Infinity;
    for (const { record, range } of lanes.get(sourceName) ?? []) {
      if (!overlaps(range, [from, to])) continue;
      const [a, b] = range;
      const distance = Math.max(a - time, time - Math.max(a + tolerance / 2, b), 0);
      if (distance <= tolerance && (distance < closest || (distance === closest && b - a < tolerance * 1.5))) {
        hit = record;
        closest = distance;
      }
    }
    return { time, hit, tolerance };
  }

  const canZoomToBrush = brush && (!zoomed || brush[1] - brush[0] < span * .9) && span > minSpan;
  return <div className="day-lanes">
    <div className="lane-labels" style={{ paddingTop: lanesTop }}>
      {sources.map(name => <button key={name} type="button" aria-pressed={source === name}
        data-dimmed={source !== undefined && source !== name} title={t.lanes[name]}
        onClick={() => setSource(source === name ? undefined : name)}>{t.lanes[name]}</button>)}
    </div>
    <div className="lane-plot" tabIndex={0} onKeyDown={onPlotKey} role="group" aria-label={t.lanePlot}
      aria-keyshortcuts="+ - ArrowLeft ArrowRight Home" aria-description={t.lanePlotKeys} title={t.lanePlotKeys}>
      <canvas ref={canvas} style={{ height }} aria-hidden="true"
        onPointerDown={event => {
          if (event.button !== 0) return;
          origin.current = locate(event).time;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const { time, hit } = locate(event);
          event.currentTarget.parentElement?.style.setProperty("--lane-hover", `${fraction(time) * 100}%`);
          event.currentTarget.title = hit?.title || t.lanePlotKeys;
          if (origin.current !== undefined) setDrag([Math.min(origin.current, time), Math.max(origin.current, time)]);
        }}
        onPointerLeave={event => event.currentTarget.parentElement?.style.removeProperty("--lane-hover")}
        onLostPointerCapture={() => { origin.current = undefined; setDrag(undefined); }}
        onPointerUp={event => {
          const { time, hit, tolerance } = locate(event);
          const start = origin.current;
          origin.current = undefined;
          setDrag(undefined);
          if (start === undefined) return;
          if (Math.abs(start - time) > tolerance) setBrush([Math.min(start, time), Math.max(start, time)]);
          else if (hit) reveal(hit.id);
          else setBrush(undefined);
        }} />
      <div className="lane-ticks mono-numbers" aria-hidden="true">
        {plotWidth > 0 && ticks.map(tick => <span key={tick} style={{ left: `min(${fraction(tick) * 100}%, calc(100% - var(--tick-half)))` }}>
          {lang === "zh" && major >= hour ? String(new Date(tick).getHours()).padStart(2, "0") : format(tick)}
        </span>)}
      </div>
      {visibleChapters.length > 0 && <div className="lane-chapters">
        {visibleChapters.map(({ id, title, start, end }, index) => {
          const left = Math.max(0, fraction(start));
          const right = Math.min(1, fraction(end), fraction(visibleChapters[index + 1]?.start ?? to));
          const width = Math.max(0, right - left);
          const active = brush?.[0] === start && brush?.[1] === end;
          return <button type="button" key={id} aria-pressed={active} title={title}
            data-compact={width * plotWidth < 40} style={{ left: `${left * 100}%`, width: `${width * 100}%` }}
            onClick={() => setBrush(active ? undefined : [start, end])}><span>{title}</span></button>;
        })}
      </div>}
      {(canZoomToBrush || zoomed) && <div className="lane-tools">
        {canZoomToBrush && <button type="button" title={t.zoomToSelection} aria-label={t.zoomToSelection}
          onClick={event => {
            const length = Math.max(minSpan, brush[1] - brush[0]);
            event.currentTarget.closest<HTMLElement>(".lane-plot")?.focus({ preventScroll: true });
            show((brush[0] + brush[1] - length) / 2, length);
          }}><MagnifyingGlassPlusIcon size={14} /></button>}
        {zoomed && <button type="button" title={t.showWholeDay} aria-label={t.showWholeDay} onClick={event => {
          event.currentTarget.closest<HTMLElement>(".lane-plot")?.focus({ preventScroll: true });
          setWindowRange(undefined);
        }}><ArrowsOutIcon size={14} /></button>}
      </div>}
    </div>
  </div>;
}

export function matchesLane(record: RecordSummary, lane: Lane | undefined) {
  return !lane || laneFor(record.source) === lane;
}
