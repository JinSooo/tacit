// These 24-unit paths match SourceMark.swift and Android’s source marks.
const paths = {
  "wave": <>
    <path d="M2.4,10.6 a1.4,1.4 0 0,1 2.8,0 v2.8 a1.4,1.4 0 0,1 -2.8,0 Z" opacity={0.54} />
    <path d="M6.5,7.2 a1.4,1.4 0 0,1 2.8,0 v9.6 a1.4,1.4 0 0,1 -2.8,0 Z" opacity={0.80} />
    <path d="M10.6,4.4 a1.4,1.4 0 0,1 2.8,0 v15.2 a1.4,1.4 0 0,1 -2.8,0 Z" />
    <path d="M14.7,8.4 a1.4,1.4 0 0,1 2.8,0 v7.2 a1.4,1.4 0 0,1 -2.8,0 Z" opacity={0.80} />
    <path d="M18.8,11.0 a1.4,1.4 0 0,1 2.8,0 v2.0 a1.4,1.4 0 0,1 -2.8,0 Z" opacity={0.54} />
  </>,
  "phone-wave": <>
    <path d="M8.48,1 H15.52 A3.96,3.96 0 0,1 19.48,4.96 V19.04 A3.96,3.96 0 0,1 15.52,23 H8.48 A3.96,3.96 0 0,1 4.52,19.04 V4.96 A3.96,3.96
      0 0,1 8.48,1 Z M8.15,10.6525 a0.9625,0.9625 0 0,1 1.925,0 v2.695 a0.9625,0.9625 0 0,1 -1.925,0 Z M11.0375,7.9025
      a0.9625,0.9625 0 0,1 1.925,0 v8.195 a0.9625,0.9625 0 0,1 -1.925,0 Z M13.925,10.6525 a0.9625,0.9625 0 0,1 1.925,0 v2.695
      a0.9625,0.9625 0 0,1 -1.925,0 Z" fillRule="evenodd" />
  </>,
  "watch-wave": <>
    <path d="M9,0.5 H15 a2,2 0 0,1 2,2 V6.5 H7 V2.5 a2,2 0 0,1 2,-2 Z M7,17.5 H17 V21.5 a2,2 0 0,1 -2,2 H9 a2,2 0 0,1 -2,-2 Z" opacity={0.54} />
    <path d="M8,4.5 H16 a4,4 0 0,1 4,4 V15.5 a4,4 0 0,1 -4,4 H8 a4,4 0 0,1 -4,-4 V8.5 a4,4 0 0,1 4,-4 Z
      M7.5,10.5 a1,1 0 0,1 2,0 v3 a1,1 0 0,1 -2,0 Z M11,8.5 a1,1 0 0,1 2,0 v7 a1,1 0 0,1 -2,0 Z
      M14.5,10.5 a1,1 0 0,1 2,0 v3 a1,1 0 0,1 -2,0 Z" fillRule="evenodd" />
  </>,
  "pen": <>
    <path d="M12.85,7.45 L16.55,11.15 L9.2,18.5 Q8.75,18.92 8.2,19.05 L4.45,19.98 Q3.55,20.15 3.62,19.15 L4.55,15.4 Q4.68,14.85 5.1,14.4 Z" />
    <path d="M14.05,6.25 L16.0,4.3 Q17.85,2.45 19.7,4.3 Q21.55,6.15 19.7,8.0 L17.75,9.95 Z" />
    <path d="M13.25,18.6 h5.5 a1.05,1.05 0 0,1 0,2.1 h-5.5 a1.05,1.05 0 0,1 0,-2.1 Z" opacity={0.45} />
  </>,
  "fix": <>
    <path d="M4.35,5.0 h8.5 a1.15,1.15 0 0,1 0,2.3 h-8.5 a1.15,1.15 0 0,1 0,-2.3 Z" opacity={0.46} />
    <path d="M4.35,9.9 h5.1 a1.15,1.15 0 0,1 0,2.3 h-5.1 a1.15,1.15 0 0,1 0,-2.3 Z" opacity={0.46} />
    <path d="M17.1,9.1 Q18.5,7.7 19.9,9.1 Q21.3,10.5 19.9,11.9 L13.4,18.4 Q13.05,18.75 12.6,18.85 L9.8,19.55 Q9.05,19.7 9.15,18.9
      L9.85,16.1 Q9.95,15.65 10.3,15.3 Z" />
  </>,
  sparkle: <>
    <path d="M11.6 2.6Q12.35 6.95 13.45 8.65Q15.15 9.75 19.5 10.5Q15.15 11.25 13.45 12.35
      Q12.35 14.05 11.6 18.4Q10.85 14.05 9.75 12.35Q8.05 11.25 3.7 10.5Q8.05 9.75 9.75 8.65Q10.85 6.95 11.6 2.6Z" />
    <circle cx="18.7" cy="18.5" r="2.2" opacity={0.56} />
  </>,
  "app-window": <>
    <path d="M5.8,4 H18.2 A3.2,3.2 0 0,1 21.4,7.2 V16.8 A3.2,3.2 0 0,1 18.2,20 H5.8 A3.2,3.2 0 0,1 2.6,16.8 V7.2 A3.2,3.2 0 0,1 5.8,4 Z" opacity={0.16} />
    <path d="M2.6,7.2 Q2.6,4 5.8,4 H18.2 Q21.4,4 21.4,7.2 V9.6 H2.6 Z M6.4,5.95 a0.95,0.95 0 1,1 0,1.9 a0.95,0.95 0 1,1 0,-1.9 Z M9.6,5.95
      a0.95,0.95 0 1,1 0,1.9 a0.95,0.95 0 1,1 0,-1.9 Z" fillRule="evenodd" />
    <path d="M5.8,4 H18.2 A3.2,3.2 0 0,1 21.4,7.2 V16.8 A3.2,3.2 0 0,1 18.2,20 H5.8 A3.2,3.2 0 0,1 2.6,16.8 V7.2 A3.2,3.2 0 0,1 5.8,4 Z" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" />
  </>,
  "globe": <>
    <path d="M12,3.2 a8.8,8.8 0 1,1 0,17.6 a8.8,8.8 0 1,1 0,-17.6 Z" opacity={0.15} />
    <path d="M12,3.2 a8.8,8.8 0 1,1 0,17.6 a8.8,8.8 0 1,1 0,-17.6 Z" fill="none" stroke="currentColor" strokeWidth={2.0} strokeLinecap="round" strokeLinejoin="round" />
    <path d="M12,3.2 a4.1,8.8 0 1,1 0,17.6 a4.1,8.8 0 1,1 0,-17.6 Z M3.5,12 H20.5" fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
  </>,
  "squares-four": <>
    <path d="M5.4,3.4 h3.4 a2,2 0 0,1 2,2 v3.4 a2,2 0 0,1 -2,2 h-3.4 a2,2 0 0,1 -2,-2 v-3.4 a2,2 0 0,1 2,-2 Z M15.2,13.2 h3.4 a2,2 0 0,1
      2,2 v3.4 a2,2 0 0,1 -2,2 h-3.4 a2,2 0 0,1 -2,-2 v-3.4 a2,2 0 0,1 2,-2 Z" />
    <path d="M15.2,3.4 h3.4 a2,2 0 0,1 2,2 v3.4 a2,2 0 0,1 -2,2 h-3.4 a2,2 0 0,1 -2,-2 v-3.4 a2,2 0 0,1 2,-2 Z M5.4,13.2 h3.4 a2,2 0 0,1
      2,2 v3.4 a2,2 0 0,1 -2,2 h-3.4 a2,2 0 0,1 -2,-2 v-3.4 a2,2 0 0,1 2,-2 Z" opacity={0.52} />
  </>,
};

export type DrawnMark = keyof typeof paths;

export function isDrawnMark(glyph: string): glyph is DrawnMark { return Object.hasOwn(paths, glyph); }

export function SourceMark({ glyph, size }: { glyph: DrawnMark; size: number | string }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden>{paths[glyph]}</svg>;
}
