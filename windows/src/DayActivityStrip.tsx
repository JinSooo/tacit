import { Canvas, computed, pixelRatio } from "nsh";
import { palette as c } from "./appearance";
import { scaled } from "./ui/readingSize";
import { Label, Row } from "./ui/Controls";
import type { TimelineItem } from "./backendTypes";
import { localDayBounds } from "./dates";
import { formatTime, type Lang } from "./i18n";
import { activityPeriods } from "./day/presence";

export function DayActivityStrip(p: { day: string; items: TimelineItem[]; lang: Lang }) {
  const periods = computed(() => activityPeriods(p.day, p.items));
  const time = (ms: number) =>
    p.lang === "zh" && ms === localDayBounds(p.day)[1] ? "24:00" : formatTime(new Date(ms).toISOString(), p.lang);
  const description = () =>
    (p.lang === "zh" ? "当天已确认的活动时段，" : "Confirmed activity periods, ") +
    periods()
      .ranges.map(([a, b]) => time(a) + (p.lang === "zh" ? " 至 " : " to ") + time(b))
      .join(p.lang === "zh" ? "、" : ", ");
  return (
    <>
      {periods().ranges.length ? (
        <Row gap={12}>
          <Label size={scaled(13)} tone="muted">
            {time(periods().from)}
          </Label>
          <Canvas
            style={{ height: 32, flex: 1 }}
            accessibilityLabel={description()}
            draw={(cx, { width, height }) => {
              const { pale, strong, from, to } = periods();
              if (!to || to <= from || width <= 0) return;
              const scale = pixelRatio();
              const align = (v: number) => Math.round(v * scale) / scale;
              const x = (at: number) => ((at - from) / (to - from)) * width;
              const base = height - 6,
                hour = 3_600_000,
                midnight = localDayBounds(p.day)[0];
              cx.fillStyle = c().line;
              cx.fillRect(0, base, width, 1);
              for (let at = midnight + (Math.floor((from - midnight) / hour) + 1) * hour; at < to; at += hour) {
                cx.fillRect(align(x(at)), base - 6, 1, 7);
              }
              // Keep the wash and the ink inside each real interval, including
              // one shorter than a single cut. Height carries no activity data.
              cx.fillStyle = c().accent;
              for (const intervals of [pale, strong]) {
                const alpha = intervals === pale ? 0.46 : 1;
                for (const [start, end] of intervals) {
                  const left = x(start),
                    span = x(end) - left;
                  const count = Math.max(1, Math.round(span / 3)),
                    pitch = span / count;
                  for (let i = 0; i < count; i++) {
                    const offset = (i + 0.5) * pitch,
                      at = left + offset;
                    const edge = Math.min(1, (Math.min(offset, span - offset) + 2) / 12);
                    const ridge = 10 + 5 * Math.sin(at / 13) + 3 * Math.sin(at / 5) + 2 * Math.cos(at);
                    const bottom = base + Math.round(1.5 * Math.cos(at / 10));
                    const top = bottom - Math.round(6 + ridge * edge);
                    const wash = Math.min(pitch, 1.5),
                      ink = Math.min(pitch, 1.25);
                    const shadeTop = Math.max(1, top - 4);
                    cx.globalAlpha = alpha * 0.32;
                    cx.fillRect(at - wash / 2, shadeTop, wash, bottom + 2 - shadeTop);
                    cx.globalAlpha = alpha;
                    cx.fillRect(at - ink / 2, top + (i % 3), ink, bottom - top - (i % 3));
                  }
                }
              }
              cx.globalAlpha = 1;
            }}
          />
          <Label size={scaled(13)} tone="muted">
            {time(periods().to!)}
          </Label>
        </Row>
      ) : null}
    </>
  );
}
