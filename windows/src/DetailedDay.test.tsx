import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import type { HistoryGroups, HistoryRecord, StatusSnapshot } from "./backendTypes";
import type { LocatedItem } from "./localTimeline";
import { byText, click, installDom, readStyles, removeDom, render, settle } from "./testing";

test("the final clock on a narrow timeline leaves room for its neighbour, including AM/PM", async () => {
  const { tickIntervals } = await import("./DayLanes");
  for (const lang of ["zh", "en"] as const) {
    for (const [width, hours] of [[388, 10], [280, 24], [510, 25], [824, 8], [310, 0.5]]) {
      const span = hours * 3_600_000;
      const { major, minor, inset } = tickIntervals(span, width, lang);
      const lastGap = width * major / span - inset;
      const clockWidth = lang === "en" ? 62 : major >= 3_600_000 ? 20 : 38;
      expect(lastGap).toBeGreaterThanOrEqual(clockWidth + 8);
      expect(major % minor).toBe(0);
    }
  }
});

const day = "2026-01-12";
const computer = "win-example", phone = "android-example";
const record = (id: string, time: string, overrides: Partial<HistoryRecord> = {}): HistoryRecord => ({
  id, title: "Firefox · Seed calendar", source: "windows.screen", device: computer, body: "Seed schedule.",
  t_start: day + "T" + time + ":00", context: { app: "firefox.exe" }, ...overrides,
});
const first = record("first", "10:00");
const same = record("same", "10:01", { sensitivity: "private" });
const separated = record("separated", "10:07");
const morning = record("morning", "09:00", { source: "codex.session", title: "Morning check", context: null });
const android = record("android", "10:06", { source: "android.audio", device: phone, title: "Phone", context: null });
const noGroup = record("overnight", "00:00", { title: "Late seed list session", source: "codex.session", t_start: "2026-01-11T23:50:00" });
const seedThread = { id: "task", title: "Label the seed jars", brief: "Unrelated task brief", project_name: "Seed library",
  project_id: "seed", status: "done" };
const mainGroup = { id: "labels", start_ms: Date.parse(first.t_start), thread: seedThread, active_seconds: 120,
  record_ids: [first.id, same.id, separated.id, android.id], apps: [{ source: first.source, app: first.context!.app, name: "Firefox",
    records: 3, seconds: 120 }, { source: android.source, records: 1, seconds: 0 }] };

const chat = Array.from({ length: 49 }, (_, i) => record(`chat-${String(i).padStart(2, "0")}`, `11:${String(i).padStart(2, "0")}`, {
  source: "windows.wechat", title: "WeChat · Seed circle · Robin", body: `Seed message ${i}`, context: { chat: "Seed circle", extra: { sender: "Robin" } },
}));
const minor = ["07:00", "08:00", "10:12", "10:15", "10:20"].map((time, i) => record("minor-" + i, time));
let fail = false;
const fetched = mock(async (id: string) => [first, same, separated, android, morning, noGroup, ...chat, ...minor].find(record => record.id === id) ?? null);
mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    dayRecords: async (date: string) => {
      if (fail) throw new Error("offline");
      const list = date === "2026-01-13" ? chat : date === "2026-01-14" ? minor : [first, same, separated, android, morning];
      return list.map(({ body, ...summary }) => ({ ...summary, t_start: summary.t_start.replace(day, date) }));
    },
    historyGroups: async (date: string): Promise<HistoryGroups> => ({
      segments: date === "2026-01-13" ? [{ id: "chat", start_ms: Date.parse(date + "T11:00:00"), thread: null,
        record_ids: chat.map(record => record.id), apps: [{ source: "windows.wechat" }] }]
        : date === day ? [mainGroup] : [],
      conversations: [],
    }),
    day: async (date: string) => ({
      date, day_start: new Date(date + "T00:00:00").toISOString(), day_end: new Date(date + "T24:00:00").toISOString(),
      detail: { summary: "The whole day from both devices.", items: [
        { id: "desk", title: "Desktop activity", t_start: date + "T09:00:00", t_end: date + "T09:01:00",
          active_seconds: 60, record_ids: [first.id], sources: [first.source], devices: [computer] },
        { id: "mobile", title: "Mobile activity", t_start: date + "T10:00:00", t_end: date + "T10:02:00",
          active_seconds: 120, record_ids: [android.id], sources: [android.source], devices: [phone] },
        { id: "legacy", title: "Legacy activity", t_start: date + "T11:00:00", t_end: date + "T11:01:00",
          active_seconds: 60, record_ids: ["legacy-record"], sources: [first.source] },
      ] },
    }),
    deviceSettings: async () => ({ devices: [] }),
    record: fetched,
    icon: async () => null,
    recordQuote: async () => null,
    quoteMarks: async () => [],
  },
}));
const { DetailedDay } = await import("./DetailedDay");
const { SegmentActionsProvider } = await import("./timeline/SegmentActions");

beforeAll(() => {
  installDom();
  Element.prototype.scrollIntoView = () => {};
});
afterAll(removeDom);

const noop = () => {};
function Page(props: Partial<React.ComponentProps<typeof DetailedDay>>) {
  const [device, setDevice] = useState<string>();
  return <DetailedDay day={day} lang="en" omitted={[]} changed={noop} {...props} device={device} setDevice={setDevice} />;
}
const press = (element: EventTarget, key: string) => act(async () => {
  element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
});

test("a mixed block explains that it includes private records", async () => {
  const view = await render(<Page />);
  try {
    await settle();
    const badge = view.container.querySelector('.history-segment-row[data-day-segment="labels"] .record-badge[role="img"][title]');
    expect(badge?.getAttribute("aria-label")).toBe("Includes private records");
    expect(badge?.getAttribute("title")).toBe("Includes private records");
  } finally { await view.unmount(); }
});

test("one click opens a single original, including a search hit across midnight", async () => {
  const view = await render(<Page focusRecord="overnight" />);
  try {
    const hit = view.container.querySelector('[data-day-record="overnight"]')!;
    expect(hit.getAttribute("aria-current")).toBe("true");
    expect(hit.hasAttribute("aria-expanded")).toBe(false);
    await click(byText(view.container, ".history-segment-row", "Codex"));
    await settle();
    expect(view.container.querySelector(".raw-body")?.textContent).toBe(morning.body);
  } finally { await view.unmount(); }
});

test("the last hit leaves space for the full inspector and long subtitles stay in their own column", async () => {
  const style = document.createElement("style");
  style.textContent = await readStyles();
  document.head.append(style);
  const view = await render(<section className="reading-column timeline is-detailed"><Page focusRecord="overnight" /></section>);
  try {
    await settle();
    const page = view.container.querySelector(".timeline")!;
    const inspector = getComputedStyle(page.querySelector(".history-inspector")!);
    // At maximum scroll, space below the sticky grid displaces its heading by the same amount.
    const column = getComputedStyle(page);
    const bottom = parseFloat(column.paddingBottom || column.paddingBlock.split(" ").at(-1)!);
    expect(bottom).toBeLessThanOrEqual(parseFloat(inspector.top));
    const subtitle = getComputedStyle(page.querySelector(".history-subtitle")!);
    expect(subtitle.display).not.toBe("inline");
    expect(subtitle.textOverflow).toBe("ellipsis");
  } finally {
    style.remove();
    await view.unmount();
  }
});

test("a search hit is centered again once if the hours drawn later leave it clipped, unless the reader moved on", async () => {
  const original = { observer: globalThis.IntersectionObserver, scroll: Element.prototype.scrollIntoView };
  const reports: ((ratio: number) => Promise<void>)[] = [];
  const margins: (string | undefined)[] = [];
  class Intersection {
    connected = true;
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      margins.push(options?.rootMargin);
      reports.push(ratio => act(async () => {
        if (this.connected) callback([{ intersectionRatio: ratio } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }));
    }
    observe() {}
    disconnect() { this.connected = false; }
  }
  globalThis.IntersectionObserver = Intersection as unknown as typeof IntersectionObserver;
  const centered: Element[] = [];
  Element.prototype.scrollIntoView = function (this: Element) { centered.push(this); };
  try {
    // Shift and a click on the page are not scrolling, so the one correction still comes, as on the Mac.
    const kept = new Set(["none", "shift", "page click"]);
    for (const interrupt of ["none", "shift", "page click", "wheel", "page down", "pick"] as const) {
      centered.length = reports.length = 0;
      const view = await render(<Page focusRecord="overnight" />);
      try {
        const hit = view.container.querySelector('[data-day-record="overnight"]')!;
        expect(centered).toEqual([hit]);
        // The bottom 8 px count as clipped, as the Mac's measurement does.
        expect(margins.at(-1)).toBe("0px 0px -8px 0px");
        await reports[0](1);
        if (interrupt === "shift") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Shift", bubbles: true }));
        if (interrupt === "page click") {
          view.container.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
          view.container.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
        }
        if (interrupt === "wheel") window.dispatchEvent(new WheelEvent("wheel", { deltaY: 40 }));
        if (interrupt === "page down") window.dispatchEvent(new KeyboardEvent("keydown", { key: "PageDown", bubbles: true }));
        if (interrupt === "pick") await click(byText(view.container, ".history-segment-row", "Codex"));
        await reports[0](0.6);
        await reports[0](0.4);
        expect(centered.filter(element => element === hit)).toHaveLength(kept.has(interrupt) ? 2 : 1);
      } finally { await view.unmount(); }
    }
  } finally {
    globalThis.IntersectionObserver = original.observer;
    Element.prototype.scrollIntoView = original.scroll;
  }
});

test("opening a stacked inspector reveals it above the list and Escape returns to the original row", async () => {
  const style = document.createElement("style");
  // The DOM test runner has no container layout. Use the narrow grid placement.
  style.textContent = ".detailed-day.has-inspector > .history-inspector { grid-row-start: 1; }";
  document.head.append(style);
  const original = Element.prototype.scrollIntoView;
  const revealed: Element[] = [];
  Element.prototype.scrollIntoView = function (this: Element) { revealed.push(this); };
  const view = await render(<Page />);
  try {
    const row = byText(view.container, ".history-segment-row", seedThread.title) as HTMLButtonElement;
    row.focus();
    await press(row, "Enter");
    const inspector = view.container.querySelector<HTMLElement>(".history-inspector");
    expect(inspector).not.toBeNull();
    expect(revealed.at(-1) === inspector).toBe(true);
    // Tab should continue into the open details, not advance the offscreen list.
    expect(document.activeElement === inspector).toBe(true);
    await press(inspector!, "Escape");
    expect(view.container.querySelector(".history-inspector")).toBeNull();
    expect(document.activeElement).toBe(row);
    expect(revealed.at(-1) === row).toBe(true);
  } finally {
    Element.prototype.scrollIntoView = original;
    style.remove();
    await view.unmount();
  }
});

test("a narrow inspector can wrap its date, time and active duration without an orphan separator", async () => {
  for (const lang of ["zh", "en"] as const) {
    const view = await render(<Page lang={lang} />);
    try {
      await click(byText(view.container, ".history-segment-row", seedThread.title));
      const date = view.container.querySelector(".day-inspector-date")!;
      expect([...date.children].map(part => part.textContent)).toEqual([
        expect.stringMatching(lang === "zh" ? /1 月 12 日/ : /Jan 12/),
        expect.stringContaining("10:00"),
        expect.stringContaining(lang === "zh" ? "活跃" : "active for"),
      ]);
      expect([...date.childNodes].filter(node => node.nodeType === 3 && node.textContent?.trim())).toHaveLength(0);
    } finally { await view.unmount(); }
  }
});

test("inspector lists intersecting reviewed activities with existing controls and per-app usage", async () => {
  const item: LocatedItem = { id: "review", title: "Review the spring labels", description: "Two boxes got fresh labels.",
    canonicalDate: day, t_start: first.t_start, t_end: same.t_start, active_seconds: 60,
    sources: [first.source], record_ids: [first.id], thread_id: "task" };
  const task = mock(() => {}), project = mock(() => {});
  const view = await render(<SegmentActionsProvider allowed generation={1} lang="en" changed={noop}>
    <Page reviewed={[item, { ...item, id: "other", title: "Another activity", record_ids: ["unrelated"] }]} openTask={task} openProject={project} />
  </SegmentActionsProvider>);
  try {
    await click(byText(view.container, ".history-segment-row", seedThread.title));
    const inspector = view.container.querySelector(".history-inspector")!;
    expect(inspector.querySelector("h2")?.textContent).toBe(item.title);
    expect(inspector.textContent).toContain(item.description!);
    expect(inspector.textContent).toContain("Done");
    expect(inspector.textContent).not.toContain(seedThread.brief);
    expect(inspector.textContent).not.toContain("Another activity");
    expect([...inspector.querySelectorAll(".segment-inspector-apps li")].map(row => row.textContent)).toEqual(["Firefox2 min", "Phone recording1 record"]);
    expect(inspector.textContent).toContain("Remove from summaries…");
    expect(inspector.textContent).toContain("Delete this activity…");
    await click(byText(inspector, "button", "Seed library"));
    await click(byText(inspector, "button", "Task history"));
    expect(project).toHaveBeenCalledWith("seed");
    expect(task).toHaveBeenCalledWith("task");
    await click(byText(inspector, "button", "Rewrite this activity…"));
    expect(document.querySelector("dialog")?.textContent).toContain(item.title);
  } finally { await view.unmount(); }
});

test("arrow keys follow the visible rows while Return and Space open the picked row", async () => {
  const view = await render(<Page />);
  try {
    const main = byText(view.container, ".history-segment-row", seedThread.title) as HTMLButtonElement;
    main.focus();
    await press(main, "Enter");
    expect(main.getAttribute("aria-expanded")).toBe("true");
    const members = [...view.container.querySelectorAll<HTMLButtonElement>(".history-member-row")];
    expect(members.map(row => row.dataset.dayRecord)).toEqual(["separated", "android", "same"]);
    expect(members.at(-1)?.textContent).toContain("2 records");
    await press(main, "ArrowDown");
    expect(document.activeElement).toBe(members[0]);
    expect(members[0].getAttribute("aria-current")).toBe("true");
    expect(view.container.querySelector(".raw-body")?.textContent).toBe(separated.body);
    await press(members[0], "ArrowUp");
    expect(document.activeElement).toBe(main);
    expect(view.container.querySelector(".history-inspector h2")?.textContent).toBe(seedThread.title);
    await press(main, " ");
    expect(view.container.querySelectorAll(".history-member-row")).toHaveLength(0);
    await press(main, "Escape");
    expect(view.container.querySelector(".history-inspector")).toBeNull();
    expect(document.activeElement).toBe(main);
  } finally { await view.unmount(); }
});

test("device and source filters remain independent and can be cleared together", async () => {
  const view = await render(<Page />);
  try {
    const query = (selector: string) => view.container.querySelector<HTMLElement>(selector);
    await click(byText(view.container, ".lane-labels button", "Conversation"));
    await click(query('button[aria-label="Device"]'));
    await click(byText(document, ".menu [role=menuitemradio]", "Windows PC"));
    expect(view.container.textContent).toContain("No records match the filters");
    expect(query(".lane-plot")).toBeTruthy();
    await click(byText(view.container, "button", "Clear both"));
    expect(query(".history-segment-row")).toBeTruthy();
    expect(query(".history-filter-chips")).toBeNull();
    const plot = query(".lane-plot")!;
    plot.focus();
    await press(plot, "+");
    expect(query('button[aria-label="Show whole day"]')).toBeTruthy();
    await press(plot, "Home");
    expect(query('button[aria-label="Show whole day"]')).toBeNull();
  } finally { await view.unmount(); }
});

test("a focused chat reads a 40-message excerpt around the hit, then expands on request", async () => {
  const view = await render(<Page day="2026-01-13" focusRecord="chat-48" />);
  try {
    await settle();
    const list = view.container.querySelector(".history-chat")!;
    expect(list.querySelectorAll(".chat-line")).toHaveLength(40);
    expect(list.querySelector(".chat-line")?.textContent).toContain("Seed message 9");
    expect(list.querySelector(".chat-line[aria-current]")?.textContent).toContain("Seed message 48");
    await click(byText(list, "button", "Show all 49 messages"));
    expect(list.querySelectorAll(".chat-line")).toHaveLength(49);
    await click(byText(list, "button", "Collapse"));
    expect(list.querySelectorAll(".chat-line")).toHaveLength(40);
    expect(list.querySelector(".chat-line[aria-current]")?.textContent).toContain("Seed message 48");
  } finally { await view.unmount(); }
});

test("clicking the chart opens a minor group, highlights the exact record and keeps its source filter", async () => {
  const view = await render(<Page day="2026-01-14" />);
  try {
    const fold = view.container.querySelector<HTMLButtonElement>(".history-minor-row")!;
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    fold.focus();
    await press(fold, "Enter");
    expect(view.container.querySelectorAll(".history-segment-row")).toHaveLength(5);
    await press(fold, " ");
    await click(byText(view.container, ".lane-labels button", "Screen"));
    const canvas = view.container.querySelector("canvas")!;
    canvas.getBoundingClientRect = () => new DOMRect(0, 0, 600, 40);
    canvas.setPointerCapture = () => {};
    await act(async () => {
      canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 0, clientY: 27 }));
    });
    const tooltip = view.container.querySelector('[role="tooltip"]')!;
    expect(tooltip.textContent).toContain("Screen");
    expect(tooltip.textContent).toContain("07:00");
    expect(tooltip.textContent).toContain("Seed calendar");
    await act(async () => {
      canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 290, clientY: 3 }));
    });
    expect(tooltip.textContent).toMatch(/^0?8:5\d AM$/);
    await act(async () => {
      for (const type of ["pointerdown", "pointerup"]) {
        canvas.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX: 0, clientY: 27, button: 0 }));
      }
    });
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(view.container.querySelector('[data-day-record="minor-0"]')?.getAttribute("aria-current")).toBe("true");
    expect(document.activeElement?.getAttribute("data-day-record")).toBe("minor-0");
    expect(view.container.querySelector(".lane-labels button")?.getAttribute("aria-pressed")).toBe("true");
  } finally { await view.unmount(); }
});

test("a failed history read shows Retry and Report and reloads after recovery", async () => {
  fail = true;
  const view = await render(<Page />);
  try {
    const failure = view.container.querySelector('[role="alert"]')!;
    expect(failure.textContent).toContain("Report");
    expect(view.container.querySelector(".history-segment-row")).toBeNull();
    fail = false;
    await click(byText(failure, "button", "Retry"));
    expect(view.container.querySelector(".history-segment-row")).not.toBeNull();
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
  } finally { fail = false; await view.unmount(); }
});

test("the compact and detailed timeline share the selected device when switching days", async () => {
  const { Timeline } = await import("./timeline/Timeline");
  function Reader() {
    const [date, setDay] = useState(day), [detailed, setDetailed] = useState(false);
    return <Timeline day={date} today="2026-01-15" setDay={setDay} detailed={detailed} setDetailed={setDetailed}
      lang="en" projects={[]} snapshot={{ hub: { state: "running" } } as StatusSnapshot} go={noop}
      statusError={false} onProjectChange={noop} canManage={false} openTask={noop} openRecord={noop} />;
  }
  const view = await render(<Reader />);
  try {
    const text = () => view.container.textContent ?? "";
    const query = (selector: string) => view.container.querySelector(selector);
    await click(query('button[aria-label="Device"]'));
    await click(byText(document, ".menu [role=menuitemradio]", "Windows PC"));
    expect(text()).toContain("Desktop activity");
    expect(text()).toContain("Legacy activity");
    expect(text()).not.toContain("Mobile activity");
    expect(query(".overview")).toBeNull();
    await click(byText(view.container, "button.link", "All records for this day"));
    expect(query(".is-detailed")).toBeTruthy();
    expect(query(".toolbar-filter[data-active=true]")?.textContent).toBe("Windows PC");
    expect(query(".overview")).toBeNull();
    await click(query('button[aria-label="Next day"]'));
    expect(query(".history-segment-row strong")?.textContent).toBe("Seed circle");
    expect(query(".toolbar-filter[data-active=true]")?.textContent).toBe("Windows PC");
    await click(query('button[aria-label="Back to Simple"]'));
    expect(text()).toContain("Desktop activity");
    expect(text()).toContain("Legacy activity");
    expect(text()).not.toContain("Mobile activity");
    expect(query(".overview")).toBeNull();
  } finally { await view.unmount(); }
});
