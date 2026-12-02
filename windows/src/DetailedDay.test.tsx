import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { byText, click, installDom, removeDom, render, settle } from "./testing";

const overnight = {
  id: "overnight", source: "codex.session", title: "Late seed list session", body: "body",
  t_start: "2026-01-11T23:50:00", t_end: "2026-01-12T00:20:00", device: "win-sample01",
};
const morning = { id: "morning", source: "codex.session", title: "Morning check", body: "The seed jars have new labels.", t_start: "2026-01-12T09:00:00", t_end: "2026-01-12T09:10:00", device: "win-sample01" };
const screen = { id: "screen", source: "windows.screen", title: "Firefox · Seed calendar", body: "",
  t_start: "2026-01-12T14:30:00", device: "win-sample02", context: { app: "firefox.exe" } };

mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    // The day list only holds records that start on that day.
    dayRecords: async (day: string) => day === "2026-01-13" ? [
      { ...morning, t_start: "2026-01-13T10:02:00", t_end: "2026-01-13T10:08:00" },
      { ...screen, t_start: "2026-01-13T10:00:00", t_end: "2026-01-13T10:12:00" },
    ] : [morning, screen],
    historyGroups: async (day: string) => day === "2026-01-13" ? {
      segments: [{ id: "mixed", thread: null, record_ids: ["screen", "morning"],
        apps: [{ source: screen.source, app: screen.context.app, name: "Firefox" }, { source: morning.source }] }],
      conversations: [],
    } : ({
      segments: [{ id: "labels", thread: { id: "task", title: "Label the seed jars", brief: "Labeled the spring seeds.", project_name: "Seed library" },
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
  expect(view.container.querySelector(".day-contents")?.firstElementChild?.querySelector(".detail-stats")).not.toBeNull();
  const activity = byText(view.container, ".history-segment-row", "Label the seed jars");
  expect(activity?.querySelector(".history-project")?.textContent).toBe("Seed library");
  expect(activity?.querySelector(".history-apps")?.textContent).toBe("Codex10 min");
  expect(activity?.textContent).not.toContain("Labeled the spring seeds.");
  const screenRow = byText(view.container, ".history-segment-row", "Firefox");
  expect(screenRow?.querySelector("strong")?.textContent).toBe("Firefox");
  expect(screenRow?.querySelector(".history-subtitle")?.textContent).toBe("Seed calendar");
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

test("source, device and time filters work together with keyboard-accessible zoom and reset", async () => {
  const view = await render(<DetailedDay day="2026-01-12" lang="en" omitted={[]} changed={() => {}} />);
  const find = <T extends HTMLElement = HTMLElement,>(selector: string) => view.container.querySelector<T>(selector)!;
  const rows = () => [...view.container.querySelectorAll(".history-segment-row strong")].map(row => row.textContent);
  const change = (select: HTMLSelectElement, value: string) => act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const press = (element: HTMLElement, key: string) => act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
  await settle();
  expect(rows()).toEqual(["Firefox", "Label the seed jars"]);
  await click(byText(view.container, ".lane-labels button", "AI tools"));
  expect(rows()).toEqual(["Label the seed jars"]);
  await click(find('button[aria-label="Clear filter: AI tools"]'));
  expect(rows()).toHaveLength(2);

  const menu = find<HTMLDetailsElement>(".history-filter-menu");
  menu.open = true;
  await change(find('select[aria-label="Device"]'), "win-sample02");
  expect(rows()).toEqual(["Firefox"]);
  const range = find<HTMLSelectElement>(".history-filters label:last-child select");
  const start = Date.parse("2026-01-12T09:00:00");
  await change(range, `${start},${start + 3_600_000}`);
  expect(rows()).toEqual([]);
  expect(view.container.textContent).toContain("No records match the filters");
  await press(range, "Escape");
  expect(menu.open).toBe(false);
  expect(document.activeElement).toBe(find(".history-filter-toggle"));
  await click(find(".history-filter-chip"));
  expect(rows()).toEqual(["Firefox"]);

  const plot = find(".lane-plot");
  plot.focus();
  await press(plot, "+");
  expect(find('button[aria-label="Show whole day"]')).not.toBeNull();
  await press(plot, "Home");
  expect(find('button[aria-label="Show whole day"]')).toBeNull();
  await view.unmount();
});

test("without a focus, records from the previous day do not appear in the list", async () => {
  const view = await render(<DetailedDay day="2026-01-12" lang="en" omitted={[]} changed={() => {}} />);
  await settle(50);
  expect(view.container.textContent).not.toContain("Late seed list session");
  await view.unmount();
});

test("the detailed row and its inspector show only apps from the selected device", async () => {
  const view = await render(<DetailedDay day="2026-01-13" lang="en" omitted={[]} changed={() => {}} />);
  try {
    await settle();
    const row = () => view.container.querySelector<HTMLButtonElement>(".history-segment-row")!;
    const inspector = () => view.container.querySelector<HTMLElement>(".history-inspector")!;
    await click(row());
    expect(row().querySelector(".history-marker [role=img]")?.getAttribute("aria-label")).toBe("Firefox");
    expect(inspector().querySelectorAll(".segment-inspector-apps li")).toHaveLength(2);
    const device = view.container.querySelector<HTMLSelectElement>('select[aria-label="Device"]')!;
    await act(async () => {
      device.value = morning.device;
      device.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(row().querySelector("strong")?.textContent).toBe("Codex");
    expect(row().querySelector(".history-marker [role=img]")?.getAttribute("aria-label")).toBe("Codex");
    expect(row().textContent).not.toContain("Seed calendar");
    expect(inspector().querySelector("h2")?.textContent).toBe("Codex");
    expect(inspector().querySelector(".segment-inspector-apps")?.textContent).toBe("Codex");
    expect(inspector().textContent).not.toContain("Firefox");
    await click(byText(view.container, ".history-filter-chip", morning.device));
    expect(inspector().querySelectorAll(".segment-inspector-apps li")).toHaveLength(2);
  } finally { await view.unmount(); }
});
