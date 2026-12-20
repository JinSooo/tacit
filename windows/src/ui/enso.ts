// The mark of Tacit: one brush stroke, almost a circle. The same numbers as `Enso` on the Mac and on Android,
// on a 1024 × 1024 canvas with y pointing down. Shared geometry: schema/fixtures/enso-geometry.json.

type Stops = readonly (readonly [number, number])[];
type Point = readonly [number, number];
/** `weight` thickens small marks. `tailFloor` keeps the end from tapering to a point. `dryBrush` shows only on large ones. */
export interface EnsoStyle { weight?: number; tailFloor?: number; dryBrush?: boolean }

export const enso = {
  center: [520, 514], radius: 276, startAngle: 124, sweep: 344, tilt: -9, squash: .958,
  widths: [[0, 114], [.05, 118], [.16, 108], [.3, 92], [.42, 78], [.55, 82], [.68, 76], [.8, 58], [.9, 36], [1, 0]],
  drift: [[0, 4], [.3, 10], [.6, 4], [.85, -14], [1, -40]],
  dryStreaks: [[.44, .72, .975, .07], [.74, .8, 1, .055], [.22, .86, .985, .04]],
} as const;

const radians = (degrees: number) => degrees * Math.PI / 180;
const range = (steps: number) => Array.from({ length: steps + 1 }, (_, i) => i / steps);

function smooth(stops: Stops, t: number) {
  for (let i = 1; i < stops.length; i++) {
    const [from, a] = stops[i - 1], [to, b] = stops[i];
    if (t < from || t > to) continue;
    const u = to > from ? (t - from) / (to - from) : 0;
    return a + (b - a) * u * u * (3 - 2 * u);
  }
  return stops.at(-1)![1];
}

function point(t: number, offset: number): Point {
  const angle = radians(enso.startAngle + enso.sweep * t);
  const r = enso.radius + smooth(enso.drift, t) + offset + Math.sin(t * Math.PI * 5 + .7) * (1 - t);
  const x = r * Math.cos(angle), y = r * Math.sin(angle) * enso.squash;
  const cos = Math.cos(radians(enso.tilt)), sin = Math.sin(radians(enso.tilt));
  return [enso.center[0] + x * cos - y * sin, enso.center[1] + x * sin + y * cos];
}

/** The outline of the stroke, then the dry streaks to cut out of it. */
export function ensoOutlines({ weight = 1, tailFloor = 0, dryBrush = true }: EnsoStyle = {}): Point[][] {
  const heaviest = Math.max(...enso.widths.map(([, width]) => width));
  const length = radians(enso.sweep) * enso.radius;
  const base = (t: number) => Math.max(smooth(enso.widths, t), heaviest * tailFloor) * weight;
  // The brush comes down at an angle: the outer edge touches first.
  const half = (t: number, outer: boolean) => {
    const reach = base(0) / 2 / length * (outer ? .9 : 1.7);
    return base(t) / 2 * (t < reach ? Math.sqrt(Math.max(0, 1 - ((reach - t) / reach) ** 2)) : 1);
  };
  const steps = range(1100);
  const shapes = [[...steps.map(t => point(t, half(t, true))), ...steps.map(t => point(t, -half(t, false))).reverse()]];
  if (dryBrush) for (const [at, from, to, width] of enso.dryStreaks) {
    const sides = range(220).map(u => {
      const t = from + (to - from) * u, inner = half(t, false), w = half(t, true) + inner;
      const h = width * w * (to < 1 ? Math.sin(Math.PI * u) : Math.min(1, u * 2.2)) ** .9 / 2;
      return [point(t, -inner + w * at + h), point(t, -inner + w * at - h)] as const;
    });
    shapes.push([...sides.map(([a]) => a), ...sides.map(([, b]) => b).reverse()]);
  }
  return shapes;
}

const path = (points: Point[]) => "M" + points.map(([x, y]) => `${x.toFixed(1)} ${y.toFixed(1)}`).join("L");
export const ensoPath = (style?: EnsoStyle) => ensoOutlines(style).map(shape => path(shape) + "Z").join("");
/** The middle of the stroke, to uncover the mark along the way the brush went. */
export const ensoCourse = () => path(range(180).map(t => point(t, 0)));
