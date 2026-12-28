import { useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type Ref } from "react";
import { ArrowsOutIcon, MagnifyingGlassPlusIcon } from "@phosphor-icons/react";
import type { DayChapter, RecordSummary } from "./backendTypes";
import { formatTime, type Lang } from "./i18n";
import { isWeChatSource } from "../../packages/record/desktop-sources";
import { chartSource, clock, recordRange, recordTitle, timeRange } from "./day/model";
import { dayWords } from "./day/words";
import { words } from "./words";

import type { TimeRange } from "./timeRanges";
export type { TimeRange } from "./timeRanges";
const colors = {
  screen: ["#85858f", "#92929b"], browser: ["#71717b", "#a0a0ab"], agent: [],
  terminal: [], voice: ["#585863", "#c7c7cf"], other: [],
};
export type Lane = keyof typeof colors;
const laneOrder = Object.keys(colors) as Lane[];
const hour = 3_600_000;
const minSpan = 3 * 60_000;
const axisHeight = 18;
const rowHeight = 16;
// Label, pointer hit testing and the canvas share one full-height target.
const rowPitch = 24;
const tickSteps = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 360, 480, 720, 1440].map(minutes => minutes * 60_000);
const descendingTickSteps = [...tickSteps].reverse();

function laneFor(source: string): Lane {
  if (["mac.browser", "windows.browser"].includes(source)) return "browser";
  if (["mac.screen", "windows.screen", "mac.app", "android.usage"].includes(source)) return "screen";
  if (source.endsWith(".session") || source === "claude.desktop") return "agent";
  if (source === "mac.shell" || source === "mac.git") return "terminal";
  if (source.endsWith(".audio") || isWeChatSource(source) || source === "android.notification" || source === "mac.calendar") return "voice";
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

export function overlaps([start, end]: TimeRange, [from, to]: TimeRange) {
  return start < to && end >= from;
}

function clampWindow([from, to]: TimeRange, position: number, length: number): TimeRange {
  const span = Math.min(to - from, Math.max(minSpan, length));
  const start = Math.max(from, Math.min(position, to - span));
  return [start, start + span];
}

// The last clock is inset by half its width to keep it on the page. Reserve that
// space as well as a gap to the previous label, including the AM/PM suffix.
export function tickIntervals(span: number, width: number, lang: Lang) {
  const halfWidth = (step: number) => lang === "en" ? 32 : step >= hour ? 12 : 21;
  const major = tickSteps.find(step => width * step / span >= Math.max(68, 3 * halfWidth(step) + 8)) ?? tickSteps.at(-1)!;
  const minor = descendingTickSteps.find(step => step < major && major % step === 0 && span / step <= width / 12);
  return { major, minor: minor ?? major, inset: halfWidth(major) };
}

/** A title cut down to two or three characters doesn't tell which activity it is. A bar says as much, and pointing at it shows the title. */
function labelFits(title: string, width: number) {
  const room = width - 12;
  const needed = [...title].reduce((sum, character) => sum + (character > "\u2e7f" ? 12 : 6.5), 0);
  return room >= 28 && (room >= 54 || needed <= room);
}

function roundedBar(ctx: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius = 6) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, Math.min(radius, width / 2, height / 2));
}

export function DayLanes({ records, chapters, day, domain, lang, source, setSource, brush, setBrush, selected, reveal, conversationTitles }: {
  records: RecordSummary[]; chapters?: DayChapter[]; day: string; domain: TimeRange; lang: Lang;
  source?: Lane; setSource: (source?: Lane) => void;
  conversationTitles?: ReadonlyMap<string, string>;
  brush?: TimeRange; setBrush: (range?: TimeRange) => void; selected?: string; reveal: (id: string) => void;
}) {
  const t = words(lang), copy = dayWords(lang);
  const [windowRange, setWindowRange] = useState<TimeRange>();
  const [drag, setDrag] = useState<TimeRange>();
  const [now, setNow] = useState(Date.now);
  const [plotWidth, setPlotWidth] = useState(0);
  const origin = useRef<number | undefined>(undefined);
  const canvas = useRef<HTMLCanvasElement>(null);
  const tooltip = useRef<LaneTipHandle>(null);
  const parsedChapters = chapterRanges(chapters, day, domain);
  const { lanes, sources, first, last } = useMemo(() => {
    const lanes = new Map<Lane, { record: RecordSummary; range: TimeRange }[]>();
    let first = records.length ? domain[1] : domain[0] + 8 * hour;
    let last = records.length ? domain[0] : domain[0] + 20 * hour;
    for (const record of records) {
      const name = laneFor(record.source);
      const list = lanes.get(name) ?? [];
      const range = recordRange(record);
      first = Math.min(first, range[0]);
      last = Math.max(last, range[1]);
      list.push({ record, range });
      lanes.set(name, list);
    }
    return { lanes, sources: laneOrder.filter(name => lanes.has(name)), first, last };
  }, [records, domain]);
  const today = now >= domain[0] && now < domain[1];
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
  const height = lanesTop + sources.length * rowPitch;
  const { major, minor, inset } = tickIntervals(span, plotWidth, lang);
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

  const scale = globalThis.devicePixelRatio || 1;
  useEffect(() => {
    const element = canvas.current;
    if (!element || !plotWidth) return;
    const contrast = matchMedia("(forced-colors: active)");
    function draw() {
      if (!element) return;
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
        const y = lanesTop + i * rowPitch + (rowPitch - rowHeight) / 2;
        ctx.fillStyle = ink;
        ctx.globalAlpha = source && source !== name ? .02 : .05;
        roundedBar(ctx, 0, y, plotWidth, rowHeight);
        ctx.fill();
        const color = contrast.matches ? ink : colors[name][dark ? 1 : 0]
          || style.getPropertyValue(name === "agent" ? "--reading-ink" : "--muted").trim() || ink;
        for (const { record, range } of lanes.get(name) ?? []) {
          if (!overlaps(range, [from, to])) continue;
          const left = Math.min(plotWidth - 2, Math.max(0, x(range[0])));
          const width = Math.max(2, Math.min(plotWidth, x(range[1])) - left);
          const inset = width > 2 ? 2 : 3;
          const rect = [left, y + inset, width, rowHeight - 2 * inset] as const;
          const dim = (source && source !== name) || (filter && !overlaps(range, filter));
          ctx.globalAlpha = dim ? .25 : .9;
          ctx.fillStyle = record.id === selected ? accent : color;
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
    }
    const theme = new MutationObserver(draw);
    theme.observe(document.documentElement, { attributeFilter: ["data-theme", "data-accent"] });
    contrast.addEventListener("change", draw);
    draw();
    return () => {
      theme.disconnect();
      contrast.removeEventListener("change", draw);
    };
  }, [lanes, sources, lanesTop, domain, from, to, major, minor, plotWidth, height, scale, source, selected, drag, brush]);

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
    <div className="lane-labels" style={{ paddingTop: lanesTop, gridAutoRows: rowPitch }}>
      {sources.map(name => <button key={name} type="button" aria-pressed={source === name}
        onClick={() => setSource(source === name ? undefined : name)}>{name === "browser" ? copy.browsing : t.lanes[name]}</button>)}
    </div>
    <div className="lane-plot day-lane-plot" tabIndex={0} onKeyDown={onPlotKey} role="group" aria-label={t.lanePlot}
      aria-keyshortcuts="+ - ArrowLeft ArrowRight Home" aria-description={t.lanePlotKeys}>
      <canvas ref={canvas} style={{ height }} aria-hidden="true"
        onPointerDown={event => {
          tooltip.current?.hide();
          if (event.button !== 0) return;
          origin.current = locate(event).time;
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={event => {
          const { time, hit } = locate(event);
          event.currentTarget.parentElement?.style.setProperty("--lane-hover", `${fraction(time) * 100}%`);
          if (origin.current !== undefined) {
            setDrag([Math.min(origin.current, time), Math.max(origin.current, time)]);
            return;
          }
          tooltip.current?.show(fraction(time), hit
            ? [{ meta: chartSource(hit.source, lang) + "  " + timeRange(...recordRange(hit), lang),
                title: conversationTitles?.get(hit.id) ?? recordTitle(hit, lang) }]
            : [{ meta: format(time) }]);
        }}
        onPointerLeave={event => {
          event.currentTarget.parentElement?.style.removeProperty("--lane-hover");
          tooltip.current?.hide();
        }}
        onLostPointerCapture={() => { origin.current = undefined; setDrag(undefined); }}
        onPointerUp={event => {
          const { time, hit, tolerance } = locate(event);
          const start = origin.current;
          origin.current = undefined;
          setDrag(undefined);
          if (start === undefined) return;
          if (Math.abs(start - time) > tolerance) setBrush([Math.min(start, time), Math.max(start, time)]);
          else if (hit) {
            event.currentTarget.parentElement?.focus({ preventScroll: true });
            reveal(hit.id);
          } else setBrush(undefined);
        }} />
      {today && now >= from && now <= to && <span className="lane-now" aria-hidden="true"
        style={{ left: `${fraction(now) * 100}%`, top: axisHeight + 1 }} />}
      <div className="lane-ticks mono-numbers" aria-hidden="true">
        {plotWidth > 0 && ticks.map(tick => <span key={tick} style={{ left: `min(${fraction(tick) * 100}%, calc(100% - ${inset}px))` }}>
          {lang === "zh" && major >= hour ? String(new Date(tick).getHours()).padStart(2, "0") : format(tick)}
        </span>)}
      </div>
      {visibleChapters.length > 0 && <div className="lane-chapters">
        {visibleChapters.map(({ id, title, start, end }, index) => {
          const left = Math.max(0, fraction(start));
          const right = Math.min(1, fraction(end), fraction(visibleChapters[index + 1]?.start ?? to));
          const width = Math.max(0, right - left);
          const active = brush?.[0] === start && brush?.[1] === end;
          if (width <= 0 || plotWidth > 0 && width * plotWidth < 1) return null;
          const chapter = { id, title, start, end };
          return <button type="button" key={id} aria-pressed={active} aria-label={title}
            data-compact={!labelFits(title, width * plotWidth)} style={{ left: `${left * 100}%`, width: `${width * 100}%` }}
            onPointerMove={event => {
              const rect = canvas.current!.getBoundingClientRect();
              const position = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
              tooltip.current?.show(position, chapterTooltip(chapter, parsedChapters, from + position * span, lang));
            }}
            onPointerLeave={() => tooltip.current?.hide()}
            onFocus={() => tooltip.current?.show(left, chapterTooltip(chapter, parsedChapters, Math.max(start, from), lang))}
            onBlur={() => tooltip.current?.hide()}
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
      <LaneTip ref={tooltip} />
    </div>
  </div>;
}

export function matchesLane(record: RecordSummary, lane: Lane | undefined) {
  return !lane || laneFor(record.source) === lane;
}

type Chapter = ReturnType<typeof chapterRanges>[number];
interface TipLine { meta: string; title?: string }

export function chapterTooltip(chapter: Chapter, chapters: Chapter[], time: number, lang: Lang): TipLine[] {
  return [chapter, ...chapters.filter(other => other.id !== chapter.id && other.start <= time && time <= other.end).slice(0, 2)]
    .map(item => ({ meta: clock(item.start, lang) + "–" + clock(item.end, lang), title: item.title }));
}

interface LaneTipHandle { show: (position: number, lines: TipLine[]) => void; hide: () => void }

/** Keep pointer motion local to the tooltip so it does not repaint the canvas. */
function LaneTip({ ref }: { ref: Ref<LaneTipHandle> }) {
  const [tip, setTip] = useState<{ position: number; lines: TipLine[] }>();
  useImperativeHandle(ref, () => ({ show: (position, lines) => setTip({ position, lines }), hide: () => setTip(undefined) }), []);
  if (!tip) return null;
  return <div className="day-lane-tip" role="tooltip" style={{ insetInlineStart: `clamp(0px, ${tip.position * 100}% - 24px, 100% - var(--tip-width))` }}
    data-time-only={tip.lines.length === 1 && !tip.lines[0].title}>
    {tip.lines.map(({ meta, title }, index) => <div key={index}>
      <small className="mono-numbers muted">{meta}</small>
      {title && <span>{title}</span>}
    </div>)}
  </div>;
}
