import { createHash } from "node:crypto";
import { capturePrefix } from "./capture-prefix.ts";

// Shared by the agent-sessions plugin and the runner that stores its delivery receipts.
export const PENDING_BYTES = 32 * 1024 * 1024;
export const PENDING_MESSAGES = 20_000;
export const receiptHash = (session: string, hash: string) =>
  createHash("sha256").update(JSON.stringify([session, hash])).digest("hex");

/** Recovery adds a hash and hour to the same session name. Old, non-recovery
 * references can contain the unabridged name. Both must address the same hour. */
export function recoverySessionName(id: string) {
  if (id.length <= 430) return id;
  const points = [...id];
  if (points.length <= 430) return id;
  const head = capturePrefix(id, points.slice(0, 397).join("").length);
  return head + "~" + createHash("sha256").update(JSON.stringify(id)).digest("hex").slice(0, 32);
}

// A quoted "[AI] ..." inside a message must never be treated as a separate turn.
// Use speaker-boundary ordinals rather than character offsets: redaction changes lengths.
export const turnBoundary = /\n\n(?=\[(?:我|AI)\] )/g;
export function appendTurnClock(clock: number[], at: number, rendered: string) {
  clock.push(Math.trunc(at));
  for (const _ of rendered.matchAll(turnBoundary)) clock.push(-1);
}
