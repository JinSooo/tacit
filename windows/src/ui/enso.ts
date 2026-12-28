// Bézier contours on a 100-unit grid. Open path for the nib, closed paths for the two silhouettes.
// The shared geometry fixture compares each curve to the master in IconArt.swift.
export const enso = {
  viewBox: "8 7.5 84 84",
  nib: 26,
  spine: "M35 78C25 74 18 63 18 51C18 33 32 20 50 20C68 20 82 32 82 52C82 70 69 83 52 89",
  landing: [35, 78],
  stroke: "M40 81C40 86 36 89 31 86C19 82 10 66 10 49C10 27 28 10 50 10C72 10 90 27 90 49C90 71 73 88 52 89C64 83 75 71 75 56C75 40 63 29 50 29C36 29 25 40 25 53C25 63 31 70 36 74C39 76 40 78 40 81Z",
  compact: "M40 80C40 87 36 89 30 85C18 78 10 65 10 49C10 27 28 10 50 10C72 10 90 27 90 49C90 71 73 89 53 89C53 88 53 86 55 85C64 78 71 69 71 55C71 41 62 31 50 31C37 31 28 40 28 52C28 62 32 68 37 72C40 75 40 78 40 80Z",
} as const;
