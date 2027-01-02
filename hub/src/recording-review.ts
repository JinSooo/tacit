import { backupRecordings } from "./backup-recordings.ts";
import type { Originals } from "./backup-originals.ts";

// Evidence belongs to one in-memory inspection. Never accept a proof from
// the renderer, a synced file, or a previous invocation of the verifier.
type Identity = { token: string; bytes: number };
type Readback = { kind: "index" | "read_here"; token: string };
type Restore = {
  kind: "independent_restore";
  // Selection tokens are scoped to one encrypted store. Bind the result
  // to the exact inspected source after comparing its timing and audio.
  matched: Identity | undefined;
  inspection: symbol;
  // An independent restore must be able to survive both a storage failure
  // and propagation of a deletion from any of the other copies.
  storage: string;
  deletionGroup: string;
  usableKey: boolean;
  decoded: boolean;
  withdrawalsCurrent: boolean;
};
type Observation = Readback | Restore;

export function reviewRecordingCopies(
  items: Iterable<{ recording: Identity; keptOutsideWorkingSet: boolean; copies: readonly Observation[] }>,
  inspection: symbol,
) {
  const eligible: Identity[] = [];
  let inspected = 0, checked = 0;
  for (const { recording, keptOutsideWorkingSet, copies } of items) {
    inspected++;
    const restored: Restore[] = [];
    let read = false;
    for (const copy of copies) {
      if (copy.kind !== "independent_restore") {
        if (copy.kind === "read_here" && copy.token === recording.token) read = true;
        continue;
      }
      if (copy.matched !== recording || copy.inspection !== inspection ||
          !copy.decoded || !copy.usableKey || !copy.withdrawalsCurrent ||
          !copy.storage || !copy.deletionGroup) continue;
      read = true;
      if (keptOutsideWorkingSet && restored.some(other =>
          other.storage !== copy.storage && other.deletionGroup !== copy.deletionGroup)) {
        eligible.push(recording);
        break;
      }
      restored.push(copy);
    }
    if (read) checked++;
  }
  return { inspected, checked, eligible };
}

// The current verifier inspects ONE selected recovery point. It never
// examines or modifies the recorder's live retention / working set. Even
// reading every object from a synced folder proves only this one read.
export function recordingReview(index: Originals, source: "folder" | "file" | "cloud") {
  if (!index.counts.recordings) return {};
  const groups = backupRecordings(index);
  const review = reviewRecordingCopies(groups.map(({ choice }) => ({
    recording: choice, keptOutsideWorkingSet: false,
    copies: [{ kind: source === "cloud" ? "index" : "read_here", token: choice.token }],
  })), Symbol());
  // Keep the per-recording list local. No tokens, dates of recordings,
  // filesystem paths, device names or keys in the diagnostic result.
  return { recording_review: {
    source, checked_at: new Date().toISOString(), days: new Set(groups.map(x => x.choice.day)).size,
    inspected: review.inspected, checked: review.checked, eligible: review.eligible.length,
  } };
}
