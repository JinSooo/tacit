import type { RecoverableRecording, RecoveryDay } from "../api";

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
