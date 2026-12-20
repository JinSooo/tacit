import { ulid, toLocalIso } from "../../../packages/record/identity";

/** A local date and the visible clock text, which may still be incomplete. */
export interface NoteMoment { day: string; time: string }
export interface NoteDraft { title: string; text: string; start: NoteMoment; end?: NoteMoment }

export function parseNoteClock(text: string) {
  const input = text.trim().replace("：", ":");
  if (!/^([0-9]{4}|[0-9]{1,2}:[0-9]{2})$/.test(input)) return undefined;
  const digits = input.replace(":", "").padStart(4, "0");
  const hour = digits.slice(0, 2), minute = digits.slice(2);
  if (Number(hour) >= 24 || Number(minute) >= 60) return undefined;
  return hour + ":" + minute;
}

export const noteInstant = ({ day, time }: NoteMoment) => new Date(`${day}T${parseNoteClock(time) ?? "invalid"}:00`);
const clockMatches = (date: Date, { day, time }: NoteMoment) =>
  toLocalIso(date).startsWith(`${day}T${parseNoteClock(time)}:`);

const characters = new Intl.Segmenter();
export const noteTitleTooLong = (title: string) => Array.from(characters.segment(title)).length > 200;

export const noteTitle = (title: string) => title.split(/\s+/u).filter(Boolean).join(" ");

/** Why the times cannot be saved. `incomplete` is no mistake yet, so nothing is said about it. */
export function noteTimeProblem({ start, end }: NoteDraft, now = new Date()): "incomplete" | "invalid" | "future" | "backwards" | undefined {
  const from = noteInstant(start), to = end && noteInstant(end);
  if (Number.isNaN(from.getTime()) || to && Number.isNaN(to.getTime())) return (Number.isNaN(from.getTime()) ? start.time : end?.time ?? "").length < 4 ? "incomplete" : "invalid";
  if (!clockMatches(from, start) || end && to && !clockMatches(to, end)) return "invalid";
  if (from > now) return "future";
  return to && to < from ? "backwards" : undefined;
}

/** The record for `POST /v1/records`. The device is filled in by the app, which knows it. */
export function noteRecord({ title, text, start, end }: NoteDraft, now = Date.now()) {
  return {
    id: ulid(now), schema: 1, source: "manual.note", kind: end ? "span" : "event", sensitivity: "normal", capture: { method: "manual" },
    t_start: toLocalIso(noteInstant(start)), ...end && { t_end: toLocalIso(noteInstant(end)) }, title: noteTitle(title), body: text,
  } as const;
}
export type NoteRecord = ReturnType<typeof noteRecord>;
