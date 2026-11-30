import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { byText, click, installDom, removeDom, render, settle } from "./testing";

const overnight = {
  id: "overnight", source: "codex.session", title: "Late seed list session", body: "body",
  t_start: "2026-01-11T23:50:00", t_end: "2026-01-12T00:20:00", device: "win-sample01",
};
const morning = { id: "morning", source: "codex.session", title: "Morning check", body: "The seed jars have new labels.", t_start: "2026-01-12T09:00:00", t_end: "2026-01-12T09:10:00", device: "win-sample01" };

mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    // The day list only holds records that start on that day.
    dayRecords: async () => [morning],
    historyGroups: async () => ({
      segments: [{ id: "labels", thread: { id: "task", title: "Label the seed jars", brief: "Labeled the spring seeds." },
        record_ids: ["morning"], apps: [{ source: "codex.session" }] }],
      conversations: [],
    }),
    record: async (id: string) => ({ overnight, morning }[id as "overnight"] ?? null),
    icon: async () => null,
  },
}));
const { DetailedDay } = await import("./DetailedDay");

beforeAll(() => {
  installDom();
  Element.prototype.scrollIntoView = () => {};
});
afterAll(removeDom);

test("a record that started before midnight but belongs to this day's timeline can be found and opened", async () => {
  const view = await render(<DetailedDay day="2026-01-12" lang="en" omitted={[]} focusRecord="overnight" changed={() => {}} />);
  await settle(50);
  const row = [...view.container.querySelectorAll(".history-members .record-row")].find(button => button.textContent?.includes("Late seed list session"));
  expect(row).toBeDefined();
  expect(row?.getAttribute("aria-current")).toBe("true");
  expect(view.container.textContent).toContain("Label the seed jars");
  await view.unmount();
});

test("a detailed activity shows its summary before reading any of its original records", async () => {
  const view = await render(<DetailedDay day="2026-01-12" lang="en" omitted={["morning"]}
    changed={() => {}} header={<p>Overview of the seed library</p>} />);
  await settle();
  expect(view.container.querySelector(".day-contents")?.firstElementChild?.classList.contains("detail-stats")).toBe(true);
  const activity = byText(view.container, ".history-segment-row", "Label the seed jars");
  await click(activity);
  expect(activity?.getAttribute("aria-expanded")).toBe("true");
  const inspector = view.container.querySelector(".history-inspector")!;
  expect(inspector.querySelector("h2")?.textContent).toBe("Label the seed jars");
  expect(inspector.textContent).toContain("Labeled the spring seeds.");
  expect(inspector.textContent).not.toContain(morning.body);
  const member = byText(view.container, ".history-members button", "Morning check");
  expect(member?.textContent).toContain("Not on timeline");
  await click(member);
  await settle();
  expect(member?.getAttribute("aria-current")).toBe("true");
  expect(view.container.querySelector(".history-inspector .raw-body")?.textContent).toBe(morning.body);
  await click(byText(view.container, ".inspector-back", "Label the seed jars"));
  expect(activity?.getAttribute("aria-expanded")).toBe("true");
  expect(view.container.querySelector(".history-inspector h2")?.textContent).toBe("Label the seed jars");
  await view.unmount();
});

test("without a focus, records from the previous day do not appear in the list", async () => {
  const view = await render(<DetailedDay day="2026-01-12" lang="en" omitted={[]} changed={() => {}} />);
  await settle(50);
  expect(view.container.textContent).not.toContain("Late seed list session");
  await view.unmount();
});
