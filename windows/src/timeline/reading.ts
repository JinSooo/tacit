import { AGENT_SESSION_SOURCES } from "../../../packages/record/agent-tools";
import type { TimelineItem } from "../backendTypes";
import { localDayBounds } from "../dates";
import type { LocatedItem } from "../localTimeline";

export type ReadingRow = { item: LocatedItem; draft: boolean; key: string };
export type ReadingGroup = {
  members: ReadingRow[];
  latest: ReadingRow;
  start: number;
  lastActivity: number;
  lastPresence: number;
};

function presenceEnd(item: TimelineItem, start: number) {
  if (item.active_intervals) {
    return item.active_intervals.reduce((last, interval) => Math.max(last, Date.parse(interval.end) || start), start);
  }
  return item.active_seconds > 0 ? Math.max(start, Date.parse(item.t_end) || start) : start;
}

// A cited reply affects reading order, never time spent or the gap before the next segment.
export function lastActivity(item: TimelineItem, end = presenceEnd(item, Date.parse(item.t_start))) {
  return item.evidence?.reduce((last, quote) => quote.source.endsWith(".session")
    ? Math.max(last, Date.parse(quote.at) || last) : last, end) ?? end;
}

const hasSession = (item: TimelineItem) => item.sources.some(source => AGENT_SESSION_SOURCES.has(source));

function continues(a: TimelineItem, b: TimelineItem, midnight: boolean) {
  if (a.quiet || b.quiet || a.kind === "focus" || b.kind === "focus") return false;
  const same = !!a.thread_id && a.thread_id === b.thread_id;
  if (same && hasSession(a) && hasSession(b)) return true;
  if (!midnight || a.thread_id && b.thread_id && !same) return false;
  if (same && a.sources.some(source => /\.(audio|wechat)$/.test(source) && b.sources.includes(source))) return true;
  return !!a.record_ids?.some(id => b.record_ids?.includes(id));
}

/** Only the compact reader groups items. Keep every member's canonical day for record actions. */
export function readingGroups(rows: ReadingRow[], day: string): ReadingGroup[] {
  const [from, to] = localDayBounds(day);
  const groups: ReadingGroup[] = [];
  // Once the gap exceeds 30 minutes, no later start can rejoin this group.
  let recent: ReadingGroup[] = [];
  for (const row of rows.toSorted((a, b) => Date.parse(a.item.t_start) - Date.parse(b.item.t_start))) {
    const start = Date.parse(row.item.t_start);
    const end = presenceEnd(row.item, start);
    const last = lastActivity(row.item, end);
    recent = recent.filter(candidate => start - candidate.lastPresence <= 30 * 60_000);
    const group = recent.findLast(candidate => {
      const previous = candidate.members.at(-1)!.item;
      const earlier = Date.parse(previous.t_start);
      return continues(previous, row.item, earlier < from && start >= from || earlier < to && start >= to);
    });
    if (group) {
      group.members.push(row);
      group.lastPresence = Math.max(group.lastPresence, end);
      if (last >= group.lastActivity) {
        group.latest = row;
        group.lastActivity = last;
      }
    } else {
      const created = { members: [row], latest: row, start, lastActivity: last, lastPresence: end };
      groups.push(created);
      if (!row.item.quiet && row.item.kind !== "focus") recent.push(created);
    }
  }
  return groups.filter(group => group.start < to && (group.start >= from || group.lastActivity > from ||
    Date.parse(group.members.at(-1)!.item.t_start) === from))
    .sort((a, b) => b.lastActivity - a.lastActivity || b.start - a.start);
}
