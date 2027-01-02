import { Canvas, computed, effect, signal, token, type Signal, View } from "nsh";
import { palette as c } from "./appearance";
import { Button, Label, Row, Tool } from "./ui/Controls";
import { t } from "./session";
import type { DayChapter, RecordSummary } from "./backendTypes";
import { type Lang } from "./i18n";
import { visible } from "./useResource";
import { chartSource, clock, recordRange, recordTitle, timeRange } from "./day/model";

import { words } from "./words";

import type { TimeRange } from "./timeRanges";
export type { TimeRange } from "./timeRanges";
import {
  availableLanes,
  chapterRanges,
  chapterTooltip,
  clampWindow,
  hour,
  chapterLabel,
  matchesLane,
  minSpan,
  nowPosition,
  overlaps,
  plotDomain,
  tickIntervals,
  type Lane,
} from "./day/lanes";
const axisHeight = 18,
  rowHeight = 16,
  rowPitch = 24;
export function DayLanes(p: {
  day: string;
  domain: TimeRange;
  records: RecordSummary[];
  lang: Lang;
  chapters?: DayChapter[];
  source?: Lane;
  setSource: (lane?: Lane) => void;
  brush?: TimeRange;
  setBrush: (range?: TimeRange) => void;
  zoom: Signal<TimeRange | undefined>;
  selected?: string;
  reveal: (id: string) => void;
}) {
  const size = signal(1),
    range = p.zoom,
    drag = signal<TimeRange>(),
    tip = signal(""),
    hovered = signal(false);

  const lanes = computed(() => availableLanes(p.records));
  const tracks = computed(() => lanes().map((lane) => p.records.filter((record) => matchesLane(record, lane))));
  const chapters = computed(() => chapterRanges(p.chapters, p.day, p.domain));
  const now = signal(Date.now());
  effect(() => {
    if (!visible()) return;
    const time = Date.now();
    now.set(time);
    if (time < p.domain[0] || time >= p.domain[1]) return;
    const id = setInterval(() => now.set(Date.now()), 30000);
    return () => clearInterval(id);
  });
  const domain = computed(() => plotDomain(p.domain, p.records, chapters(), now()));
  const view = computed<TimeRange>(() => {
    const selected = range();
    return selected ? clampWindow(domain(), selected[0], selected[1] - selected[0]) : domain();
  });
  const span = () => view()[1] - view()[0];
  const position = (x: number) => view()[0] + Math.min(1, Math.max(0, x / size())) * span();
  const heading = () => (chapters().length ? rowPitch : 0);
  const height = () => axisHeight + heading() + rowPitch * lanes().length;
  const hit = (x: number, y: number) => {
    const at = position(x),
      track = Math.floor((y - axisHeight - heading()) / rowPitch);
    const delta = (3 / size()) * span();
    return tracks()[track]?.findLast((r) => overlaps(recordRange(r), [at - delta, at + delta]));
  };
  function zoom(factor: number, point = 0.5) {
    const width = Math.min(domain()[1] - domain()[0], Math.max(minSpan, span() * factor));
    range.set(clampWindow(domain(), view()[0] + (span() - width) * point, width));
  }
  function move(direction: number) {
    range.set(clampWindow(domain(), view()[0] + (direction * span()) / 2, span()));
  }
  const reset = () => {
    range.set(undefined);
    drag.set(undefined);
    p.setBrush();
    p.setSource();
  };
  const label = () => words(p.lang);
  function inspect(x: number, y: number) {
    const at = position(x);
    const item = hit(x, y);
    const story = y >= axisHeight && y < axisHeight + heading() && chapters().find((e) => e.start <= at && e.end >= at);
    tip.set(
      item
        ? [chartSource(item.source, p.lang), timeRange(...recordRange(item), p.lang), recordTitle(item, p.lang)].join(
            "  ",
          )
        : story
          ? chapterTooltip(story, chapters(), at, p.lang)
              .map((value) => value.meta + "  " + value.title)
              .join(" · ")
          : clock(at, p.lang),
    );
  }
  return (
    <View onMouseEnter={() => hovered.set(true)} onMouseLeave={() => hovered.set(false)}>
      <Row gap={8} style={{ paddingRight: 6 }}>
        <View style={{ width: p.lang === "zh" ? 52 : 76, paddingTop: axisHeight + heading() }}>
          <Each of={lanes()}>
            {(lane) => (
              <View
                testID={"lane-" + lane()}
                focusable
                role="button"
                accessibilityState={{ selected: p.source === lane() }}
                onPress={() => p.setSource(p.source === lane() ? undefined : lane())}
                style={{
                  height: rowPitch,
                  justifyContent: "center",
                  paddingLeft: 0,
                  borderRadius: 5,
                  backgroundColor: p.source === lane() ? c().focus : "transparent",
                }}
                hoverStyle={{ backgroundColor: c().hover }}
              >
                <Label size={12} lines={1} tone={p.source === lane() ? "accent" : "muted"} bold={p.source === lane()}>
                  {label().lanes[lane()]}
                </Label>
              </View>
            )}
          </Each>
        </View>
        <Canvas
          testID="lanes"
          focusable
          accessibilityLabel={label().lanePlot + " · " + label().lanePlotKeys}
          style={{ flex: 1, height: height() }}
          onLayout={(e) => size.set(Math.max(1, e.bounds.size.width))}
          onMouseMove={(e) => {
            inspect(e.position.x, e.position.y);
            if (drag()) drag.set([drag()![0], position(e.position.x)]);
          }}
          onMouseLeave={() => tip.set("")}
          onPanStart={(e) => drag.set([position(e.origin.x), position(e.origin.x)])}
          onPanEnd={(e) => {
            drag.set(undefined);
            if (e.cancelled || Math.abs(e.translation.x) < 3) return;
            const a = position(e.origin.x),
              b = position(e.origin.x + e.translation.x);
            p.setBrush([Math.min(a, b), Math.max(a, b)]);
          }}
          onPress={(e) => {
            if (e.clickCount === 2) return zoom(0.5, e.position.x / size());
            const item = hit(e.position.x, e.position.y);
            if (item) return p.reveal(item.id);
            const at = position(e.position.x);
            const chapter =
              e.position.y >= axisHeight &&
              e.position.y < axisHeight + heading() &&
              chapters().find((value) => value.start <= at && value.end >= at);
            p.setBrush(chapter ? [chapter.start, chapter.end] : undefined);
          }}
          onWheel={(e) => {
            if (drag()) return;
            const unit = e.deltaMode === "lines" ? 16 : 1;
            if ((e.modifiers.control || e.modifiers.platform) && e.delta.y)
              zoom(Math.exp(e.delta.y * unit * 0.01), Math.max(0, Math.min(1, e.position.x / size())));
            else if (Math.abs(e.delta.x) > Math.abs(e.delta.y) && range())
              range.set(clampWindow(domain(), view()[0] + ((e.delta.x * unit) / size()) * span(), span()));
          }}
          onKeyDown={(e) => {
            if (e.modifiers.control || e.modifiers.alt || e.modifiers.platform) return;
            if (e.key === "Home") range.set(undefined);
            else if (e.key === "+" || e.key === "=") zoom(0.5);
            else if (e.key === "-") zoom(2);
            else if (e.key === "ArrowLeft") move(-1);
            else if (e.key === "ArrowRight") move(1);
            else return;
          }}
          draw={(cx, { width, height }) => {
            const [from, to] = view();
            const x = (at: number) => ((at - from) / (to - from)) * width;
            const { major, minor, inset } = tickIntervals(to - from, width, p.lang);
            const origin = p.domain[0],
              colors = c();
            const bar = (left: number, top: number, w: number, h: number) => {
              cx.beginPath();
              cx.roundRect(left, top, w, h, Math.min(w / 2, h / 2, 5));
              cx.fill();
            };
            cx.font = "12px " + token("font-sans");
            cx.textAlign = "center";
            for (let at = origin + Math.ceil((from - origin) / minor) * minor; at <= to; at += minor) {
              const main = (at - origin) % major === 0,
                left = x(at);
              cx.fillStyle = main ? colors.line : colors.wash;
              cx.fillRect(left, axisHeight, 1, height - axisHeight);
              if (main) {
                cx.fillStyle = colors.muted;
                const text =
                  p.lang === "zh" && major >= hour
                    ? String(new Date(at).getHours()).padStart(2, "0")
                    : clock(at, p.lang);
                cx.fillText(text, Math.min(width - inset, Math.max(inset, left)), 11);
              }
            }
            cx.textAlign = "left";
            for (const story of chapters()) {
              if (story.end <= from || story.start >= to) continue;
              const left = Math.max(0, x(story.start)),
                w = Math.min(x(story.end), width) - left;
              const label = chapterLabel(story.title, w, (text) => cx.measureText(text).width);
              cx.fillStyle = label ? colors.buttonHover : colors.pressed;
              bar(left, axisHeight + (label ? 4 : 8), Math.max(1, w - 1), label ? rowHeight : 8);
              if (label) {
                cx.fillStyle = colors.body;
                cx.fillText(label, left + 6, axisHeight + 16);
              }
            }
            tracks().forEach((rows, i) => {
              const y = axisHeight + heading() + i * rowPitch + (rowPitch - rowHeight) / 2;
              cx.fillStyle = colors.wash;
              bar(0, y, width, rowHeight);
              const lane = lanes()[i];
              const ink =
                lane === "agent" || lane === "voice"
                  ? colors.body
                  : lane === "browser" || lane === "terminal"
                    ? colors.muted
                    : colors.faint;
              const filter = drag() ?? p.brush;
              for (const row of rows) {
                const [a, b] = recordRange(row);
                if (b < from || a > to) continue;
                cx.fillStyle =
                  row.id === p.selected
                    ? colors.accent
                    : !matchesLane(row, p.source) ||
                        (filter && !overlaps([a, b], [Math.min(...filter), Math.max(...filter)]))
                      ? colors.border
                      : ink;
                const left = x(a),
                  w = Math.max(1, x(b) - left);
                const h = rowHeight - 4;
                bar(left, y + 2, w, h);
              }
            });
            const live = nowPosition(now(), [from, to]);
            if (live !== undefined) {
              cx.fillStyle = colors.accent;
              const current = Math.max(0.5, Math.min(width - 0.5, live * width));
              cx.fillRect(current - 0.5, axisHeight, 1, height - axisHeight);
              cx.beginPath();
              cx.arc(current, axisHeight, 3, 0, Math.PI * 2);
              cx.fill();
            }
            const brush = drag() || p.brush;
            if (brush) {
              const [a, b] = brush;
              cx.fillStyle = colors.accent + "32";
              cx.fillRect(x(Math.min(a, b)), 0, Math.abs(x(a) - x(b)), height);
            }
          }}
        />
      </Row>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: 2,
          opacity: hovered() || range() || p.source || p.brush ? 1 : 0,
        }}
        focusWithinStyle={{ opacity: 1 }}
      >
        <View style={{ flex: 1 }}>
          <Label tone="muted" size={12} lines={1}>
            {tip() || (p.brush ? timeRange(...p.brush, p.lang) : t("拖动选取一段时间", "Drag to filter by time"))}
          </Label>
        </View>
        {p.brush && p.brush[1] - p.brush[0] < span() * 0.9 && span() > minSpan ? (
          <Button
            kind="link"
            label={t("放大选区", "Zoom to selection")}
            onPress={() => {
              const brush = p.brush;
              if (brush) range.set(clampWindow(domain(), brush[0], brush[1] - brush[0]));
            }}
          />
        ) : null}
        {p.source || p.brush || range() ? <Button kind="link" label={t("重置", "Reset")} onPress={reset} /> : null}
        <Tool
          compact
          size={14}
          icon="caret-left"
          label={t("向前", "Earlier")}
          onPress={() => move(-1)}
          disabled={view()[0] <= domain()[0]}
        />
        <Tool
          compact
          size={14}
          icon="minus"
          label={t("缩小", "Zoom out")}
          onPress={() => zoom(2)}
          disabled={span() >= domain()[1] - domain()[0]}
        />
        <Tool
          compact
          size={14}
          icon="plus"
          label={t("放大", "Zoom in")}
          onPress={() => zoom(0.5)}
          disabled={span() <= minSpan}
        />
        <Tool
          compact
          size={14}
          icon="caret-right"
          label={t("向后", "Later")}
          onPress={() => move(1)}
          disabled={view()[1] >= domain()[1]}
        />
      </View>
    </View>
  );
}
