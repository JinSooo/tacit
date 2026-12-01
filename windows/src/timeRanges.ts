export type TimeRange = [start: number, end: number];

/** Clip to the visible window and merge overlapping or touching intervals. */
export function unionRanges(ranges: TimeRange[], [from, to]: TimeRange): TimeRange[] {
  const clipped = ranges.map(([start, end]): TimeRange => [Math.max(start, from), Math.min(end, to)])
    .filter(([start, end]) => end > start)
    .sort(([a], [b]) => a - b);
  const union: TimeRange[] = [];
  for (const [start, end] of clipped) {
    const last = union.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else union.push([start, end]);
  }
  return union;
}
