import type { HubDB } from "./db.ts";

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

/** 只读时间列，不加载正文。活动片段的外包区间含空档，不能拿它当活跃时长。 */
export function recordSpans(hub: HubDB, ids: string[], from = -Infinity, to = Infinity): [number, number][] {
  const rows = hub.db.prepare("SELECT t_start_ms,t_end FROM records WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids)) as { t_start_ms: number; t_end: string | null }[];
  return rows.flatMap(r => {
    const end = Math.max(r.t_start_ms, Date.parse(r.t_end ?? "") || r.t_start_ms);
    return r.t_start_ms < to && end >= from ? [[Math.max(from,r.t_start_ms), Math.min(to,end)] as [number,number]] : [];
  });
}
