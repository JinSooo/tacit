import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { byText, click, installDom, removeDom, render, settle } from "./testing";
import type { ConversationDetail as Detail, HistoryRecord } from "./backendTypes";

let reply: Detail | null | "error" = null;
const requested: string[] = [];
const storedRecords = new Map<string, HistoryRecord>();
mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    conversation: async (id: string) => { requested.push(id); if (reply === "error") throw new Error("down"); return reply; },
    icon: async () => null,
    record: async (id: string) => storedRecords.get(id) ?? null,
  },
}));
const { ActivityRecords, OriginalRecords } = await import("./ActivityRecords");
const { RecordInspector } = await import("./RecordInspector");

beforeAll(installDom);
afterAll(removeDom);

const record = (id: string, start: string, body: string, source = "windows.audio"): HistoryRecord => ({
  id, source, title: "Conversation", body, t_start: start, t_end: start, device: "win-test0001", sensitivity: "normal",
});
const stored = "[10:02:11] 我：Let’s review the plan tomorrow.\n[10:02:19] 对方：I will bring the slides.";
storedRecords.set("r1", record("r1", "2026-11-28T10:02:00+08:00", stored));
const detail = (overrides: Partial<Detail> = {}): Detail => ({
  id: "r1", record_ids: ["r1"], start: "2026-11-28T10:02:00+08:00", end: "2026-11-28T10:04:00+08:00", app: null, state: "ready",
  title: "Release review", summary: "They agreed to review the plan tomorrow.", points: ["Review tomorrow", "Slides ready"],
  turns: [{ at: "2026-11-28T10:02:11+08:00", speaker: "Me", text: "Let’s review the plan tomorrow." }, { at: "2026-11-28T10:02:19+08:00", speaker: "Speaker", text: "I will bring the slides." }],
  records: [{ id: "r1", t_start: "2026-11-28T10:02:00+08:00", t_end: null, body: stored }], ...overrides,
});

test("a conversation opens as its summary and cleaned-up transcript, with the stored text folded away", async () => {
  reply = detail();
  requested.length = 0;
  const view = await render(<RecordInspector id="r1" lang="en" deleted={() => {}} />);
  await settle(30);
  const text = view.container.textContent ?? "";
  expect(text).toContain("They agreed to review the plan tomorrow.");
  expect(view.container.querySelectorAll(".conversation-points li").length).toBe(2);
  expect([...view.container.querySelectorAll(".turn-speaker")].map(e => e.textContent)).toEqual(["Me", "Speaker"]);
  expect(text.indexOf("They agreed")).toBeLessThan(text.indexOf("Let’s review the plan tomorrow."));
  // The raw transcript is behind the "Original text" disclosure: closed at first, and shown in English markers.
  expect(view.container.querySelector(".raw-body")).toBeNull();
  await click(byText(view.container, "button", "Original text"));
  expect(view.container.querySelector(".raw-body")?.textContent).toContain("Me：Let’s review");
  expect(view.container.querySelector(".raw-body")?.textContent).toContain("Speaker：I will bring");
  await click(byText(view.container, "button", "Copy"));
  expect(await navigator.clipboard.readText()).toBe(stored);
  expect(requested).toEqual(["r1"]);
  await view.unmount();
});

test("the released viewer reads point text with or without optional source fields", async () => {
  for (const sources of [undefined, [[{ record_id: "r1", revision_id: "r1", line_index: 1 }], []]]) {
    const base = detail();
    reply = JSON.parse(JSON.stringify({ ...base, point_sources: sources,
      records: base.records?.map(record => sources ? { ...record, revision_id: record.id } : record) })) as Detail;
    const view = await render(<RecordInspector id="r1" lang="en" deleted={() => {}} />);
    await settle(30);
    expect([...view.container.querySelectorAll(".conversation-points li")].map(item => item.textContent))
      .toEqual(["Review tomorrow", "Slides ready"]);
    await view.unmount();
  }
});

test("before the summary exists the transcript is still readable, with no placeholder text", async () => {
  reply = detail({ state: "waiting", title: null, summary: null, points: [] });
  const view = await render(<RecordInspector id="r1" lang="en" deleted={() => {}} />);
  await settle(30);
  expect(view.container.querySelector(".conversation-summary")).toBeNull();
  expect(view.container.querySelectorAll(".turn").length).toBe(2);
  await view.unmount();
});

test("if the conversation cannot be read the stored records are shown instead", async () => {
  for (const failing of ["error", null] as const) {
    reply = failing;
    const view = await render(<RecordInspector id="r1" lang="en" deleted={() => {}} />);
    await settle(30);
    expect(view.container.querySelector(".conversation")).toBeNull();
    expect(view.container.querySelector(".raw-body")?.textContent).toContain("I will bring the slides.");
    await view.unmount();
  }
});

test("a segment with multiple conversations offers a detail link for each without loading transcripts", async () => {
  requested.length = 0;
  const opened: string[] = [];
  const view = await render(<OriginalRecords lang="en" open={id => opened.push(id)} records={[
    record("r1", "2026-11-28T10:02:00+08:00", stored), record("r2", "2026-11-28T12:30:00+08:00", stored),
  ]} />);
  const rows = view.container.querySelectorAll(".record-row");
  expect(rows).toHaveLength(2);
  for (const row of rows) await click(row);
  expect(opened).toEqual(["r1", "r2"]);
  expect(requested).toEqual([]);
  await view.unmount();
});

test("non-conversation records keep their rows", async () => {
  const view = await render(<OriginalRecords lang="en" open={() => {}} records={[record("n1", "2026-11-28T09:00:00+08:00", "buy seeds", "manual.note")]} />);
  await settle(10);
  expect(view.container.querySelector(".conversation")).toBeNull();
  expect(view.container.querySelectorAll(".record-row").length).toBe(1);
  await view.unmount();
});

test("an expanded draft puts newer original records first, folds background records, and skips private records", async () => {
  for (const record of [
    { id: "old", title: "Reserve a shelf", body: "Library confirmed the shelf.", source: "codex.session", t_start: "2026-11-28T09:00:00" },
    { id: "hidden", title: "Private note", body: "An unrelated reminder.", source: "manual.note", t_start: "2026-11-28T09:30:00", sensitivity: "private" as const },
    { id: "new", title: "Check in with Jess", body: "Jess will bring labels.", source: "windows.audio", t_start: "2026-11-28T10:00:00" },
    { id: "screen", title: "Open calendar", body: "Library calendar", source: "windows.screen", t_start: "2026-11-28T10:05:00" },
  ]) storedRecords.set(record.id, record);
  requested.length = 0;
  const ids = ["old", "hidden", "new", "screen"];
  const view = await render(<ActivityRecords day="2026-11-28" draft lang="en" changed={() => {}} openRecord={() => {}} item={{
    id: "draft", title: "Plan a seed swap", t_start: "2026-11-28T09:00:00", t_end: "2026-11-28T10:05:00",
    active_seconds: 0, sources: ["codex.session", "windows.audio"], record_ids: ids,
  }} />);
  await settle();
  const titles = () => [...view.container.querySelectorAll(".nested-record-title")].map(row => row.textContent);
  expect(titles()).toEqual(["Check in with Jess", "Reserve a shelf"]);
  expect(view.container.textContent).not.toContain("Private note");
  expect(requested).toEqual([]);
  await click(view.container.querySelector(".background-records button"));
  expect(titles()).toEqual(["Check in with Jess", "Reserve a shelf", "Open calendar"]);
  await view.unmount();
  storedRecords.clear();
});
