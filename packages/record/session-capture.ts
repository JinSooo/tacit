import { AGENT_SESSION_SOURCES } from "./agent-tools.ts";

/** A pair is [off, on) in Unix milliseconds. A trailing off time keeps that reader stopped. */
export type SessionPauses = Record<string, number[]>;

export function sessionPauses(env: NodeJS.ProcessEnv = process.env): SessionPauses {
  const raw = env.RA_SESSION_PAUSES;
  if (raw === undefined) return {};
  const pauses = JSON.parse(raw);
  if (!pauses || typeof pauses !== "object" || Array.isArray(pauses)
    || Object.entries(pauses).some(([source, times]) => !AGENT_SESSION_SOURCES.has(source) || !Array.isArray(times)
      || times.some((time, i) => !Number.isSafeInteger(time) || time < 0 || i && time < times[i - 1]))) {
    throw new Error("Invalid session recording preferences");
  }
  return pauses;
}

export function sessionPaused(pauses: SessionPauses, source: string, at?: number) {
  const times = pauses[source];
  if (!times) return false;
  if (at === undefined) return times.length % 2 === 1;
  for (let i = times.length - 1; i >= 0; i--) if (at >= times[i]!) return i % 2 === 0;
  return false;
}

export const scanStates = ["found", "waiting", "unrecognized", "unavailable", "no_transcript"] as const;
export type SessionScan = Record<string, typeof scanStates[number]>;
