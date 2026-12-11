/** 合并重叠或首尾相接的正时长区间，保留空档。 */
export function unionSpans(spans: [number, number][]): [number, number][] {
  const sorted = spans.filter(([s,e]) => e > s).sort((a,b) => a[0]-b[0]);
  const union: [number, number][] = [];
  for (const [start, end] of sorted) {
    const last = union.at(-1);
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else union.push([start, end]);
  }
  return union;
}

/** 区间并集的总秒数：重叠的时段只算一次，瞬时事件不计时长。 */
export function unionSeconds(spans: [number, number][]): number {
  const total = unionSpans(spans).reduce((ms, [start, end]) => ms + (end - start), 0);
  return Math.round(total / 1000);
}
