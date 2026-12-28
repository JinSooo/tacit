import { type CSSProperties, useId, useState } from "react";
import etch from "../assets/tacit-etch.json";
import { enso } from "./enso";
import { canAnimate } from "./motion";

/** The mark in ink. With `duration` (seconds) the brush writes it once, unless motion is reduced. */
export function EnsoMark({ size, duration, delay = 0, join = false }: { size: number; duration?: number; delay?: number; join?: boolean }) {
  const mask = useId();
  const [canWrite] = useState(() => !!duration && canAnimate());
  const write = canWrite && !!duration;
  return <svg className="enso" width={size} height={size} viewBox={enso.viewBox} aria-hidden focusable="false">
    {join && write && <InkDrops />}
    {write && <mask id={mask} maskUnits="userSpaceOnUse" x="0" y="0" width="100" height="100">
      <path className="enso-brush" d={enso.spine} strokeWidth={enso.nib} strokeLinecap="round" pathLength={1}
        style={{ "--nib": enso.nib, animationDuration: `${duration}s`, animationDelay: `${delay}s` } as CSSProperties} />
    </mask>}
    <g mask={write ? `url(#${mask})` : undefined}>
      {size >= 48
        ? <image href={new URL("../assets/tacit.svg", import.meta.url).href} x="8" y="7.5" width="84" height="84" />
        : <path fillRule="evenodd" d={size <= 32 ? enso.compact + etch.compact : enso.stroke + etch.standard} />}
    </g>
  </svg>;
}

/** Only two vector shapes go through the small alpha filter, never the page underneath. */
function InkDrops() {
  const id = useId();
  return <g className="enso-drops" transform={`translate(${enso.landing.join(" ")}) scale(.1)`}>
    <defs>
      <filter id={id} filterUnits="userSpaceOnUse" x="-184" y="-212" width="372" height="324">
        <feGaussianBlur stdDeviation="12" />
        <feColorMatrix values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 18 -8" />
      </filter>
    </defs>
    <g filter={`url(#${id})`}>
      <circle r="54" />
      <circle r="36" />
    </g>
  </g>;
}

/** Kept outside the text and outside the brush mask. */
export function InkSpecks() {
  const [show] = useState(canAnimate);
  return show ? <span className="ink-specks" aria-hidden><i /><i /><i /></span> : null;
}
