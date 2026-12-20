import { useId, useMemo } from "react";
import { ensoCourse, ensoOutlines, ensoPath } from "./enso";

/** The mark in ink. With `duration` (seconds) the brush writes it once, unless motion is reduced. */
export function EnsoMark({ size, duration, delay = 0 }: { size: number; duration?: number; delay?: number }) {
  const mask = useId();
  const { view, d } = useMemo(() => {
    const style = size <= 32 ? { weight: 1.45, tailFloor: .3, dryBrush: false } : {};
    const outline = ensoOutlines(style)[0], xs = outline.map(([x]) => x), ys = outline.map(([, y]) => y);
    const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
    const side = 1.06 * Math.max(right - left, bottom - top);
    return { view: [(left + right - side) / 2, (top + bottom - side) / 2, side, side].map(n => n.toFixed(1)).join(" "), d: ensoPath(style) };
  }, [size]);
  const course = useMemo(() => duration === undefined ? undefined : ensoCourse(), [duration]);
  return <svg className="enso" width={size} height={size} viewBox={view} aria-hidden focusable="false">
    {course && <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024">
      <path className="enso-brush" d={course} pathLength={1} style={{ animationDuration: `${duration}s`, animationDelay: `${delay}s` }} />
    </mask>}
    <path d={d} fillRule="evenodd" mask={course && `url(#${mask})`} />
  </svg>;
}
