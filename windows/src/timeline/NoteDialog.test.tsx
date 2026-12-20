import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { validateRecord } from "../../../packages/record/index";
import { act } from "react";
import { api, RequestError } from "../api";
import { toDayKey } from "../dates";
import { byText, click, installDom, removeDom, render } from "../testing";
import { noteRecord, noteTimeProblem, type NoteRecord } from "./note";
import { expectCompositionBlocksSubmit } from "../ui/composition.testing";
import { NoteDialog } from "./NoteDialog";

beforeAll(installDom);
afterAll(removeDom);

const add = spyOn(api, "addNote");
afterEach(() => { add.mockReset(); });

function type(element: Element | null, value: string) {
  // happy-dom does not deliver the native input event to React's change plugin.
  const key = Object.keys(element!).find(name => name.startsWith("__reactProps"))!;
  const { onChange } = (element as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[key];
  return act(async () => onChange({ target: { value } }));
}

test("times are checked without scolding someone who is still typing", () => {
  const now = new Date(2026, 11, 16, 14, 0), at = (time: string, day = "2026-12-16") => ({ day, time });
  const problem = (start: ReturnType<typeof at>, end?: ReturnType<typeof at>) => noteTimeProblem({ title: "", text: "", start, end }, now);
  expect(problem(at("09:30"))).toBeUndefined();
  expect(problem(at(""))).toBe("incomplete");
  expect(problem(at("14:01"))).toBe("future");
  expect(problem(at("09:30"), at("09:29"))).toBe("backwards");
  expect(problem(at("23:50", "2026-12-15"), at("00:10"))).toBeUndefined();
});

test("a note with an end is a span in local time", () => {
  const record = noteRecord({ title: "  Meet \n the  librarian ", text: "About the tapes", start: { day: "2026-12-15", time: "09:30" }, end: { day: "2026-12-15", time: "10:05" } });
  expect(record).toMatchObject({ source: "manual.note", kind: "span", title: "Meet the librarian", body: "About the tapes", capture: { method: "manual" } });
  expect(new Date(record.t_start).getTime()).toBe(new Date(2026, 11, 15, 9, 30).getTime());
  expect(record.t_start).toMatch(/^2026-12-15T09:30:00[+-]\d\d:\d\d$/);
  expect(new Date(record.t_end!).getTime()).toBe(new Date(2026, 11, 15, 10, 5).getTime());
  expect(noteRecord({ title: "Walk", text: "", start: { day: "2026-12-15", time: "09:30" } })).not.toHaveProperty("t_end");
});

test("a failed save keeps the text, and trying again cannot add the note twice", async () => {
  const sent: NoteRecord[] = [];
  add.mockImplementation(async record => { sent.push(record); if (sent.length === 1) throw new RequestError(409); });
  let closed = 0, saved = 0;
  const view = await render(<NoteDialog day="2026-01-15" lang="en" close={() => { closed += 1; }} saved={() => { saved += 1; }} />);
  try {
    const dialog = view.container.querySelector("dialog")!;
    const save = () => byText(dialog, ".dialog-actions button", "Save") as HTMLButtonElement;
    expect(dialog.querySelector("[data-selected-day]")?.getAttribute("data-selected-day")).toBe("2026-01-15");
    expect(save().disabled).toBe(true);
    await type(dialog.querySelector(".note-text input"), "Pick up the tapes");
    await click(save());
    expect(dialog.textContent).toContain("An operation is in progress. Try again shortly.");
    expect(dialog.querySelector<HTMLInputElement>(".note-text input")?.value).toBe("Pick up the tapes");
    expect([closed, saved]).toEqual([0, 0]);
    await click(save());
    expect(sent.map(record => record.id)).toEqual([sent[0].id, sent[0].id]);
    expect([closed, saved]).toEqual([1, 1]);
  } finally { await view.unmount(); }
});

test("neither note field can submit while the IME is composing", async () => {
  add.mockResolvedValue(undefined);
  const view = await render(<NoteDialog day="2026-01-15" lang="en" close={() => {}} saved={() => {}} />);
  try {
    const form = view.container.querySelector("form.note") as HTMLFormElement;
    const title = form.querySelector<HTMLInputElement>(".note-text input")!;
    const details = form.querySelector("textarea")!;
    await type(title, "Sort the postcards");
    for (const field of [title, details]) {
      await expectCompositionBlocksSubmit(form, field);
      expect(add).not.toHaveBeenCalled();
    }
    await click(form.querySelector('[type="submit"]'));
    expect(add).toHaveBeenCalledTimes(1);
  } finally { await view.unmount(); }
});

test("the shared calendar selects a date and the clock accepts compact typing and arrow keys", async () => {
  const sent: NoteRecord[] = [];
  add.mockImplementation(async record => { sent.push(record); });
  const view = await render(<NoteDialog day="2026-01-15" lang="en" close={() => {}} saved={() => {}} />);
  try {
    await click(view.container.querySelector(".note-date"));
    const dialog = view.container.querySelector("dialog")!;
    expect(dialog.querySelector(".day-calendar")).not.toBeNull();
    await click(dialog.querySelector('[data-day="2026-01-14"]'));
    expect(dialog.querySelector(".day-calendar")).toBeNull();
    await type(dialog.querySelector(".note-text input"), "Visit the seed library");
    const clock = dialog.querySelector<HTMLInputElement>(".note-clock input")!;
    await act(async () => clock.focus());
    await type(clock, "0930");
    expect(clock.value).toBe("09:30");
    clock.setSelectionRange(3, 5);
    await act(async () => clock.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })));
    await click(byText(dialog, "button", "Save"));
    expect(sent[0]?.t_start).toStartWith("2026-01-14T09:31:00");
  } finally { await view.unmount(); }
});

test("a skipped local hour is explained and neither endpoint can save with it", async () => {
  const zone = process.env.TZ;
  process.env.TZ = "Europe/London";
  const view = await render(<NoteDialog day="2025-03-30" lang="en" close={() => {}} saved={() => {}} />);
  try {
    await type(view.container.querySelector(".note-text input"), "Open the seed library");
    const save = byText(view.container, "button", "Save") as HTMLButtonElement;
    const time = () => view.container.querySelectorAll(".note-clock input");
    await type(time()[0], "01:30");
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe("Enter a valid time, such as 09:30.");
    expect(save.disabled).toBe(true);
    await type(time()[0], "00:30");
    expect(save.disabled).toBe(false);
    await click(byText(view.container, "button", "Add end time"));
    await type(time()[1], "01:30");
    expect(save.disabled).toBe(true);
    await type(time()[1], "02:30");
    expect(save.disabled).toBe(false);
  } finally {
    await view.unmount();
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("a 200-emoji title saves and passes the hub record validator", async () => {
  const title = "🌱".repeat(200);
  const saved: NoteRecord[] = [];
  add.mockImplementation(async record => {
    expect(validateRecord({ ...record, device: "win-fixture" })).toEqual({ ok: true });
    saved.push(record);
  });
  const view = await render(<NoteDialog day="2025-01-15" lang="en" close={() => {}} saved={() => {}} />);
  try {
    const input = view.container.querySelector(".note-text input");
    const save = byText(view.container, "button", "Save") as HTMLButtonElement;
    await type(input, title + "🌱");
    expect(save.disabled).toBe(true);
    await type(input, title);
    expect(save.disabled).toBe(false);
    await click(save);
    expect(saved[0]?.title).toBe(title);
  } finally { await view.unmount(); }
});
