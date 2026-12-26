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

function sessionThread(item: TimelineItem) {
  return item.thread_id && !item.quiet && item.kind !== "focus" &&
    item.sources.some(source => AGENT_SESSION_SOURCES.has(source)) ? item.thread_id : undefined;
}

function continuesOvernight(a: TimelineItem, b: TimelineItem) {
  if (a.quiet || b.quiet || a.kind === "focus" || b.kind === "focus") return false;
  const same = !!a.thread_id && a.thread_id === b.thread_id;
  if (same && sessionThread(a) && sessionThread(b)) return true;
  if (a.thread_id && b.thread_id && !same) return false;
  if (same && a.sources.some(source => /\.(audio|wechat)$/.test(source) && b.sources.includes(source))) return true;
  return !!a.record_ids?.some(id => b.record_ids?.includes(id));
}

function addTail(index: Map<string, Set<number>>, key: string, i: number) {
  const bucket = index.get(key);
  if (bucket) bucket.add(i);
  else index.set(key, new Set([i]));
}

/** Only the compact reader groups items. Keep every member's canonical day for record actions. */
export function readingGroups(rows: ReadingRow[], day: string): ReadingGroup[] {
  const [from, to] = localDayBounds(day);
  const groups: ReadingGroup[] = [];
  // Index the last member, not the preview. Preserve findLast's creation order when two keys match.
  const runs = new Map<string, Set<number>>(), sessions = new Map<string, Set<number>>();
  const overnight = new Set<number>(), gap = 30 * 60_000;
  let section = -1;
  const ordered = rows.map(row => ({ row, start: Date.parse(row.item.t_start) })).sort((a, b) => a.start - b.start);
  for (const { row, start } of ordered) {
    const end = presenceEnd(row.item, start);
    const last = lastActivity(row.item, end);
    const part = start < from ? -1 : start < to ? 0 : 1;
    if (part !== section) {
      section = part;
      runs.clear();
      sessions.clear();
      overnight.clear();
      groups.forEach((group, i) => { if (start - group.lastPresence <= gap) overnight.add(i); });
    }
    const run = row.item.reading_group, thread = sessionThread(row.item);
    let join = -1;
    if (run) for (const i of runs.get(run) ?? []) join = Math.max(join, i);
    if (thread) for (const i of sessions.get(thread) ?? []) {
      if (i > join && start - groups[i]!.lastPresence <= gap) join = i;
    }
    for (const i of overnight) {
      if (start - groups[i]!.lastPresence > gap) overnight.delete(i);
      else if (i > join && continuesOvernight(groups[i]!.members.at(-1)!.item, row.item)) join = i;
    }
    const group = groups[join];
    if (group) {
      const previous = group.members.at(-1)!.item;
      if (previous.reading_group) runs.get(previous.reading_group)?.delete(join);
      if (previous.thread_id) sessions.get(previous.thread_id)?.delete(join);
      overnight.delete(join);
      group.members.push(row);
      group.lastPresence = Math.max(group.lastPresence, end);
      if (last >= group.lastActivity) {
        group.latest = row;
        group.lastActivity = last;
      }
    } else {
      join = groups.length;
      groups.push({ members: [row], latest: row, start, lastActivity: last, lastPresence: end });
    }
    if (run) addTail(runs, run, join);
    if (thread) addTail(sessions, thread, join);
  }
  return groups.filter(group => group.start < to && (group.start >= from || group.lastActivity > from ||
    Date.parse(group.members.at(-1)!.item.t_start) === from))
    .sort((a, b) => b.lastActivity - a.lastActivity || b.start - a.start);
}
