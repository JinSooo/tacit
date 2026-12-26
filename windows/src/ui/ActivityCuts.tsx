/** The enclosing interval sets the exact bounds. The cuts are a fixed print texture,
 * independent of sound or activity level. Even an interval narrower than one pitch
 * gets a short cut, clipped by its own SVG rather than stretching into a gap. */
export function ActivityCuts({ width, offset }: { width: number; offset: number }) {
  const count = Math.max(1, Math.round(width / 3));
  const pitch = width / count;
  let wash = "", ink = "";
  for (let i = 0; i < count; i++) {
    const x = (i + .5) * pitch;
    const at = offset + x;
    const edge = Math.min(1, (Math.min(x, width - x) + 2) / 12);
    const ridge = 10 + 5 * Math.sin(at / 13) + 3 * Math.sin(at / 5) + 2 * Math.cos(at);
    const bottom = 26 + Math.round(1.5 * Math.cos(at / 10));
    const top = bottom - Math.round(6 + ridge * edge);
    const line = "M" + x.toFixed(3) + " ";
    wash += line + Math.max(1, top - 4) + "V" + (bottom + 2);
    ink += line + (top + i % 3) + "V" + bottom;
  }
  return <svg viewBox={`0 0 ${width} 32`} preserveAspectRatio="none" width="100%" height="100%"
    aria-hidden focusable="false" stroke="currentColor" fill="none" overflow="hidden">
    <path d={wash} strokeWidth="1.5" opacity=".32" />
    <path d={ink} strokeWidth="1.25" />
  </svg>;
}
