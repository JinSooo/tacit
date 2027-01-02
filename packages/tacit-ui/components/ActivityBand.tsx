import { Canvas, pixelRatio } from "nsh";
import { preference } from "./display";

type Intervals = readonly (readonly [number, number])[];

/** The Mac day engraving. Both desktop readers and the last hour use the
 * same cuts as ActivityEngraving in Palette.swift (also used by the widget).
 * Width encodes time. The ridge is deterministic texture, not loudness. */
export function ActivityBand(p: {
  periods: { from: number; to?: number; pale?: Intervals; strong: Intervals };
  height?: number;
  accent: string;
  line: string;
  description: string;
}) {
  return (
    <Canvas
      style={{ height: p.height ?? 32, flex: 1 }}
      accessibilityLabel={p.description}
      draw={(cx, { width, height }) => {
        const { pale = [], strong, from, to } = p.periods;
        if (!to || to <= from || width <= 0 || height <= 0) return;
        const scale = pixelRatio(),
          center = height * 0.62;
        const align = (v: number) => Math.round(v * scale) / scale;
        const x = (at: number) => ((at - from) / (to - from)) * width;
        const wash = preference("mac.increaseContrast") === "true" ? 0.65 : 0.34;
        cx.fillStyle = p.line;
        cx.fillRect(0, align(center), width, 1 / scale);
        cx.fillStyle = p.accent;
        for (const intervals of [pale, strong]) {
          const strength = intervals === pale ? 0.44 : 1;
          for (const [start, end] of intervals) {
            const left = Math.max(0, x(start)),
              right = Math.min(width, x(end));
            if (right <= left) continue;
            const count = Math.max(1, Math.round((right - left) / 3));
            const step = (right - left) / count;
            for (let i = 0; i < count; i++) {
              const at = left + (i + 0.5) * step;
              const cut = Math.min(step, scale >= 2 && i % 3 !== 1 ? 1.5 : 1);
              const origin = Math.min(right - cut, Math.max(left, align(at - cut / 2)));
              const taper = Math.min(1, (at - left) / 9, (right - at) / 15);
              const ridge =
                0.64 + 0.18 * Math.sin(at * 0.075) + 0.11 * Math.sin(at * 0.24) + 0.07 * Math.cos(at * 0.83);
              const top = center * (0.36 + taper * (ridge - 0.16) * 0.76);
              const bottom =
                (height - center) * (0.25 + taper * (0.37 + 0.13 * Math.sin(at * 0.16) + 0.12 * Math.cos(at * 0.82)));
              const core = 0.7 + 0.18 * Math.sin(at * 0.46);
              cx.globalAlpha = strength * wash;
              cx.fillRect(origin, center - top, cut, top + bottom);
              cx.globalAlpha = strength;
              cx.fillRect(origin, center - top * core, cut, top * core + bottom * 0.44);
            }
          }
        }
        cx.globalAlpha = 1;
      }}
    />
  );
}
