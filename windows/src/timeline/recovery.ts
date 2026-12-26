import type { RecoverableRecording, RecoveryDay } from "../api";
import { localDayBounds, toDayKey } from "../dates";

/** Clips with speech, without counting twice what the microphone and the meeting recorded at the same time. */
export function speechSeconds({ clips }: Pick<RecoverableRecording, "clips">) {
  let total = 0, until = -Infinity;
  for (const [from, to] of clips.map(({ segment }) => [Date.parse(segment.t_start), Date.parse(segment.t_end)]).filter(([from, to]) => to > from).sort(([a], [b]) => a - b)) {
    total += Math.max(0, to - Math.max(from, until));
    until = Math.max(until, to);
  }
  return total / 1000;
}

/** A door, a cough, one "mm": not worth listing. They are only counted. */
const WORTH_LISTING = 3;
export function listed(day?: RecoveryDay) {
  const recordings = (day?.recordings ?? []).filter(recording => speechSeconds(recording) >= WORTH_LISTING);
  return { recordings, brief: (day?.recordings.length ?? 0) - recordings.length };
}

/** The sheet stays on the local start date the reader opened, even if a different
 * day's recording becomes the most urgent during a refresh. Never mix in skips. */
export type RecoveryTarget = { day: string; ids: ReadonlySet<string>; deadline: number };

export function expiringOn(day: RecoveryDay, today: string, now: number, viewed: ReadonlySet<string>) {
  const [start, end] = localDayBounds(today);
  if (now < start || now >= end || !day.expiring?.length) return;
  const shown = new Set([...day.recordings.map(r => r.id), ...(day.meetings ?? []).map(m => m.id), ...viewed]);
  const due = day.expiring.filter(({ recording: r, deadline }) => r.reason === "failed" && deadline > now
    && !shown.has(r.id) && Date.parse(r.start) < start && speechSeconds(r) >= WORTH_LISTING);
  if (!due.length) return;
  const first = due.reduce((a, b) => a.deadline <= b.deadline ? a : b);
  const date = toDayKey(new Date(first.recording.start));
  const ids = new Set(due.filter(({ recording }) => toDayKey(new Date(recording.start)) === date).map(r => r.recording.id));
  return { day: date, ids, deadline: first.deadline };
}

export function forTarget(day: RecoveryDay, target: RecoveryTarget, now: number): RecoveryDay {
  const recordings = (day.expiring ?? []).filter(({ recording, deadline }) =>
    deadline > now && recording.reason === "failed" && target.ids.has(recording.id)
    && toDayKey(new Date(recording.start)) === target.day).map(item => item.recording);
  return { scope: day.scope, recordings };
}
