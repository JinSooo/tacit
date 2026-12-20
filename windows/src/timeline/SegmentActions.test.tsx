import { expectCompositionBlocksSubmit } from "../ui/composition.testing";
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { act } from "react";
import rules from "../../../schema/fixtures/timeline-segment-actions.json";
import { api, RequestError } from "../api";
import type { DayView, TimelineItem } from "../backendTypes";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";
import { SegmentActionRow, SegmentActionsProvider, segmentTarget, updatedTarget, useSegmentActions } from "./SegmentActions";

beforeAll(installDom);
afterAll(removeDom);
const spies: { mockRestore: () => void }[] = [];
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore(); });

const date = "2026-12-09";
const item = (over: Partial<TimelineItem> = {}): TimelineItem => ({
  id: "nursery", title: "Nursery visit", description: "Looked at two rooms.", t_start: `${date}T15:00:00Z`, t_end: `${date}T15:30:00Z`,
  active_seconds: 1800, sources: ["manual.note"], record_ids: ["one", "two"], ...over,
});
const page = (items: TimelineItem[]): DayView => ({ date, detail: { items }, drafts: [] });

function Rows({ items }: { items: TimelineItem[] }) {
  const { offer, hidden } = useSegmentActions();
  return <>{items.filter(item => !hidden(item, date)).map(item => <div key={item.id} className="row">{item.title}
    <SegmentActionRow target={offer(item, date)} lang="en" /></div>)}</>;
}
async function mount(items: TimelineItem[], { allowed = true, generation = 3 } = {}) {
  let changes = 0;
  const node = (generation: number) => <SegmentActionsProvider generation={generation} allowed={allowed} lang="en" changed={() => { changes++; }}><Rows items={items} /></SegmentActionsProvider>;
  const view = await render(node(generation));
  return {
    ...view, changes: () => changes, rows: () => view.container.querySelectorAll(".row").length,
    switchTo: (next: number) => act(async () => view.rerender(node(next))),
    dialog: () => document.querySelector("dialog"), confirm: () => click(document.querySelector("dialog button[type=submit]")),
    start: (label: string) => click(byText(view.container, "button", label)),
  };
}
async function type(text: string) {
  const field = document.querySelector("dialog textarea")!;
  const key = Object.keys(field).find(name => name.startsWith("__reactProps"))!;
  await act(async () => (field as unknown as Record<string, { onChange: (event: unknown) => void }>)[key].onChange({ target: { value: text } }));
}

test("shared confirmations: what is offered is exactly what the backend checks", () => {
  for (const { id, date, confirm, current, status } of rules.confirmation as unknown as {
    id: string; date: string; confirm: { id: string; t_start: string; record_ids: string[] }; current: (TimelineItem & { kind: string })[]; status: number;
  }[]) {
    const shown = { ...item(), ...confirm, title: "Nursery", description: "" };
    const target = segmentTarget(shown, date, 0);
    if (!target) continue;
    const drafts = current.filter(entry => entry.kind !== "formal").map(({ kind: _, ...entry }) => ({ ...item({ title: "Nursery", description: "" }), ...entry }));
    const items = current.filter(entry => entry.kind === "formal").map(({ kind: _, ...entry }) => ({ ...item({ title: "Nursery", description: "" }), ...entry }));
    const updated = updatedTarget(target, { date, detail: { items }, drafts });
    // A refused confirmation is only offered again for one segment that still holds everything confirmed before.
    if (updated) expect(target.record_ids.every(member => updated.record_ids.includes(member)), id).toBe(true);
    if (status === 200 && updated) expect(updated.id, id).not.toBe(target.id);
  }
});

test("only a segment with a start and distinct originals, shown where changes are allowed, can be changed", async () => {
  expect(segmentTarget(item({ record_ids: [] }), date, 0)).toBeUndefined();
  expect(segmentTarget(item({ record_ids: ["one", "one"] }), date, 0)).toBeUndefined();
  expect(segmentTarget(item({ t_start: "" }), date, 0)).toBeUndefined();
  expect(segmentTarget(item({ kind: "focus" }), date, 0)).toBeUndefined();
  const view = await mount([item()], { allowed: false });
  expect(view.container.querySelector(".activity-actions")).toBeNull();
  await view.unmount();
});

test("deleting leaves the page at once and comes back with the reason when it is refused", async () => {
  const answer = deferred<{ deleted: number }>();
  const remove = spyOn(api, "deleteSegment").mockReturnValue(answer.promise);
  spies.push(remove);
  const view = await mount([item()]);
  try {
    await view.start("Delete this activity");
    expect(view.dialog()?.textContent).toContain("all 2 records");
    await view.confirm();
    expect(view.dialog()).toBeNull();
    expect(view.rows()).toBe(0);
    expect(remove).toHaveBeenCalledWith({ date, id: "nursery", title: "Nursery visit", description: "Looked at two rooms.", t_start: item().t_start, record_ids: ["one", "two"], generation: 3 });
    await act(async () => answer.reject(new RequestError(429)));
    expect(view.rows()).toBe(1);
    expect(view.container.querySelector(".toast")?.textContent).toContain("deletion limit");
  } finally { await view.unmount(); }
});

test("a segment that changed meanwhile has to be confirmed again before anything is deleted", async () => {
  const grown = item({ description: "Looked at three rooms.", record_ids: ["one", "two", "three"] });
  const remove = spyOn(api, "deleteSegment").mockRejectedValueOnce(new RequestError(409)).mockResolvedValue({ deleted: 3 });
  spies.push(remove, spyOn(api, "day").mockResolvedValue(page([grown])));
  const view = await mount([item()]);
  try {
    await view.start("Delete this activity");
    await view.confirm();
    await settle();
    expect(view.dialog()?.textContent).toContain("This activity changed");
    expect(view.dialog()?.textContent).toContain("all 3 records");
    expect(remove).toHaveBeenCalledTimes(1);
    await view.confirm();
    expect(remove.mock.calls[1][0].record_ids).toEqual(["one", "two", "three"]);
  } finally { await view.unmount(); }
});

test("a split segment cannot be confirmed again", async () => {
  spies.push(spyOn(api, "deleteSegment").mockRejectedValue(new RequestError(409)),
    spyOn(api, "day").mockResolvedValue(page([item({ record_ids: ["one"] }), item({ id: "other", record_ids: ["two"] })])));
  const view = await mount([item()]);
  try {
    await view.start("Delete this activity");
    await view.confirm();
    await settle();
    expect(view.dialog()).toBeNull();
    expect(view.container.querySelector(".toast")?.textContent).toContain("could no longer be found");
  } finally { await view.unmount(); }
});

test("rewriting keeps the typed words when the segment changed, and reads it again before it saves", async () => {
  const correct = spyOn(api, "correctSegment").mockRejectedValueOnce(new RequestError(409)).mockResolvedValue({});
  spies.push(correct, spyOn(api, "day").mockRejectedValueOnce(new RequestError(0)).mockResolvedValue(page([item({ description: "Looked at three rooms." })])));
  const view = await mount([item()]);
  try {
    await view.start("Rewrite this activity");
    expect(document.querySelector<HTMLButtonElement>("dialog button[type=submit]")?.disabled).toBe(true);
    await type("Chose the sunny room.");
    await view.confirm();
    expect(view.dialog()?.querySelector("[type=submit]")?.textContent).toBe("Retry");
    await view.confirm();
    expect(view.dialog()?.textContent).toContain("Looked at three rooms.");
    expect(view.dialog()?.querySelector("textarea")?.value).toBe("Chose the sunny room.");
    await view.confirm();
    expect(correct.mock.calls.at(-1)).toEqual([expect.objectContaining({ description: "Looked at three rooms." }), "Chose the sunny room."]);
    expect(view.dialog()).toBeNull();
  } finally { await view.unmount(); }
});

test("switching to another backend cancels an open confirmation", async () => {
  const view = await mount([item()]);
  try {
    await view.start("Remove from summaries");
    expect(view.dialog()).not.toBeNull();
    await view.switchTo(4);
    expect(view.dialog()).toBeNull();
    expect(view.container.querySelector(".toast")?.textContent).toContain("connection changed");
  } finally { await view.unmount(); }
});

test("rewrite explains invalid text and shows that a valid edit is saving", async () => {
  const reply = deferred<void>();
  const correct = spyOn(api, "correctSegment").mockReturnValue(reply.promise);
  spies.push(correct);
  const view = await mount([item()]);
  try {
    await view.start("Rewrite this activity");
    for (const text of ["Two\nlines", "a".repeat(161)]) {
      await type(text);
      await view.confirm();
      expect(view.dialog()?.querySelector("[role=alert]")?.textContent).toContain("160 characters");
      expect(correct).not.toHaveBeenCalled();
    }
    await type("One valid line");
    const input = view.dialog()!.querySelector("textarea")!;
    await expectCompositionBlocksSubmit(input.form!, input);
    expect(correct).not.toHaveBeenCalled();
    await view.confirm();
    expect(view.dialog()?.querySelector("button[type=submit]")?.textContent).toBe("Saving…");
    await act(async () => reply.resolve());
    expect(view.dialog()).toBeNull();
  } finally { await view.unmount(); }
});
