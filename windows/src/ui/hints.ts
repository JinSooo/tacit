import { preference, remember } from "../appearance";

/** A hint is shown in at most three runs of the app, and never again once someone has done what it says. */
export type Hint = "timeline" | "conversation";
const limit = 3,
  done = -1;
const key = (hint: Hint) => `tacit.hint.${hint}`;
const before = new Map<Hint, number>();

function earlierRuns(hint: Hint) {
  if (!before.has(hint)) before.set(hint, Number(preference(key(hint))) || 0);
  return before.get(hint)!;
}

export function hintWanted(hint: Hint) {
  const runs = earlierRuns(hint);
  return preference(key(hint)) !== String(done) && runs >= 0 && runs < limit;
}
/** Call when the hint is on screen. Seeing it again in the same run does not count. */
export function hintSeen(hint: Hint) {
  if (hintWanted(hint)) remember(key(hint), String(earlierRuns(hint) + 1));
}
export const completeHint = (hint: Hint) => remember(key(hint), String(done));
