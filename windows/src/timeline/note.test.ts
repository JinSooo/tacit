import { test, expect } from "bun:test";
import { validateRecord } from "../../../packages/record/index";
import { noteRecord, noteTimeProblem, noteTitleTooLong, parseNoteClock } from "./note";

test("real local clock values and incomplete input remain distinct", () => {
  const at = (time: string, day = "2026-12-16") => ({ day, time });
  const now = new Date(2026, 11, 16, 14, 0);
  const problem = (start: ReturnType<typeof at>, end?: ReturnType<typeof at>) =>
    noteTimeProblem({ title: "", text: "", start, end }, now);
  expect(parseNoteClock("930")).toBeUndefined();
  expect(parseNoteClock("9：30")).toBe("09:30");
  expect(parseNoteClock("0945")).toBe("09:45");
  expect(problem(at(""))).toBe("incomplete");
  expect(problem(at("2400"))).toBe("invalid");
  expect(problem(at("14:01"))).toBe("future");
  expect(problem(at("09:30"), at("09:29"))).toBe("backwards");
  expect(problem(at("23:50", "2026-12-15"), at("00:10"))).toBeUndefined();
});

test("a skipped local hour is invalid for either endpoint", () => {
  const zone = process.env.TZ;
  try {
    process.env.TZ = "Europe/London";
    const at = (time: string) => ({ day: "2025-03-30", time });
    const start = { start: at("00:30"), text: "", title: "Sample" };
    const now = new Date(2025, 3, 1);
    expect(noteTimeProblem({ ...start, start: at("01:30") }, now)).toBe("invalid");
    expect(noteTimeProblem({ ...start, end: at("01:30") }, now)).toBe("invalid");
    expect(noteTimeProblem({ ...start, end: at("02:30") }, now)).toBeUndefined();
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("a normalized title, local span and a two hundred emoji event pass the hub validator", () => {
  const start = { day: "2026-01-03", time: "09:30" },
    end = { ...start, time: "10:05" };
  const draft = { title: "  Set  up\n the tables", text: "Display", start };
  const span = noteRecord({ ...draft, end });
  expect(span).toMatchObject({
    title: "Set up the tables",
    kind: "span",
    source: "manual.note",
    body: "Display",
    capture: { method: "manual" },
  });
  expect(span.t_start).toMatch(/^2026-01-03T09:30:00[+-]\d\d:\d\d$/);
  expect(new Date(span.t_end!).getTime()).toBe(new Date(2026, 0, 3, 10, 5).getTime());
  const title = "🌱".repeat(200);
  expect(noteTitleTooLong(title)).toBe(false);
  expect(noteTitleTooLong(title + "🌱")).toBe(true);
  const event = noteRecord({ ...draft, title });
  expect(event).not.toHaveProperty("t_end");
  for (const record of [span, event])
    expect(validateRecord({ ...record, device: "win-fixture" })).toEqual({ ok: true });
});
