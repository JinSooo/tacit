import { splitSession, type SessionTurn } from "../../../packages/record/session-dialogue";
import type { HistoryRecord } from "../backendTypes";

type SpokenPart = SessionTurn & { at?: string };

/** The offsets are relative to a UTC hour. Only an intact original can vouch for the speakers and the clock. */
export function sessionReadback(record: HistoryRecord): { lead: string; turns: SpokenPart[] } {
  const raw = { lead: record.body, turns: [] };
  if (record.corrects || record.version_id != null && record.version_id !== record.id) return raw;
  const clock = record.context?.extra?.session_turn_ms;
  const parts = splitSession(record.body, clock);
  if (clock === undefined || !parts.turns.length) return parts;
  if (typeof clock !== "string") return raw;
  const start = Date.parse(record.t_start), end = Date.parse(record.t_end ?? record.t_start);
  const hour = Math.floor(start / 3_600_000) * 3_600_000;
  const times = clock.split(",").filter(part => part !== "-1").map(part => hour + Number(part));
  if (Math.floor(times[0] / 1000) !== Math.floor(start / 1000) ||
      Math.floor(times[times.length - 1] / 1000) !== Math.floor(end / 1000) ||
      times.some((time, index) => index > 0 && time < times[index - 1])) return raw;
  return { lead: "", turns: parts.turns.map((part, i) => ({ ...part, at: new Date(times[i]).toISOString() })) };
}
