import { afterAll, beforeAll, expect, setSystemTime, spyOn, test } from "bun:test";
import { act } from "react";
import type { DayView, DistillRequest, TimelineItem } from "../backendTypes";
import progress from "../../../schema/fixtures/timeline-organize-now.json";

if (process.env.RA_WINDOW_TIMELINE_TEST === "1") {
  await register();
} else {
  test("Windows timeline parity through the app", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, RA_WINDOW_TIMELINE_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }, 60_000);
}

async function register() {
  const { click, byText, deferred, installDom, removeDom, render, settle, waitForPage } = await import("../testing");
  const { toDayKey, localDayBounds, shiftDay } = await import("../dates");
  const { default: App } = await import("../App");
  const { api } = await import("../api");
  const { CaptureMenu, captureNotice } = await import("../CaptureFooter");
  const { DayHeader } = await import("./DayHeader");
  const { DetailedDay } = await import("../DetailedDay");
  const { ChatExcerpt } = await import("../day/ChatExcerpt");
  const { FirstRead } = await import("./FirstRead");
  const { WeekReview } = await import("./WeekReview");
  const { searchSourceName } = await import("../SourceIcons");
  const { readLocalTimeline } = await import("../localTimeline");
  const { SegmentRow } = await import("./SegmentRow");
  const { InkOverview } = await import("./InkOverview");
  const { useOrganize, OrganizeButton, coversDraft, isOrganizingNow } = await import("./organize");
  setSystemTime(new Date(2026, 5, 18, 18));
  const bridge = await import("../mock");

  beforeAll(() => {
    installDom();
  });
  afterAll(() => { removeDom(); setSystemTime(); });

  const press = (code: string, extra?: KeyboardEventInit) =>
    act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code, key: code, ctrlKey: true, cancelable: true, ...extra })); });
  const item = (day: string, title = "Seed inventory"): TimelineItem => ({
    id: title, title, t_start: day + "T13:06:00", t_end: day + "T13:18:00", active_seconds: 720,
    sources: ["manual.note"], record_ids: [],
  });

  test("the sidebar and timeline share one status read on open and get a fresh one on focus", async () => {
    // Old drafts without bounds may independently need the service time zone after the day loads.
    const zone = spyOn(api, "hubTimeZone").mockResolvedValue(undefined);
    const calls = spyOn(bridge, "mockCommand");
    const statusReads = () => calls.mock.calls.filter(([name, args]) => name === "hub_request" && args?.path === "/v1/status");
    const view = await render(<App />);
    try {
      await settle();
      expect(statusReads()).toHaveLength(1);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await settle();
      expect(statusReads()).toHaveLength(2);
    } finally { await view.unmount(); calls.mockRestore(); zone.mockRestore(); }
  });

  test("refocusing during the opening status read picks up the new count without another focus", async () => {
    const opening = deferred<void>();
    const zone = spyOn(api, "hubTimeZone").mockResolvedValue(undefined);
    const shown = spyOn(api, "readsShown").mockResolvedValue(null);
    const command = bridge.mockCommand;
    let reads = 0;
    const calls = spyOn(bridge, "mockCommand").mockImplementation((name, args) => {
      if (name !== "hub_request" || args?.path !== "/v1/status") return command(name, args);
      if (++reads === 1) return opening.promise.then(() => ({ status: 200, body: { agent_reads_today: 2 } }));
      return { status: 200, body: { agent_reads_today: 7 } };
    });
    const view = await render(<App />);
    try {
      await settle();
      expect(reads).toBe(1);
      for (let i = 0; i < 2; i++) await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(reads).toBe(1);
      await act(async () => opening.resolve());
      await settle();
      expect(view.container.querySelector(".reads-today")?.textContent).toBe("7 AI reads today");
      expect(reads).toBe(2);
    } finally {
      await view.unmount();
      calls.mockRestore();
      shown.mockRestore();
      zone.mockRestore();
    }
  });

  test("a pending status read cannot delay or replace the next refresh", async () => {
    const earlier = deferred<{ status: number; body: unknown }>();
    const calls = spyOn(bridge, "mockCommand").mockReturnValueOnce(earlier.promise)
      .mockReturnValueOnce({ status: 200, body: { timezone: { current: "Asia/Tokyo" } } });
    try {
      const first = api.serviceStatus();
      await Promise.resolve();
      const next = api.serviceStatus();
      expect(next).not.toBe(first);
      expect((await next).timezone?.current).toBe("Asia/Tokyo");
      earlier.resolve({ status: 503, body: {} });
      await expect(first).rejects.toMatchObject({ status: 503 });
    } finally { calls.mockRestore(); }
  });

  test("sidebar round trips keep a page's expanded segment, reading position and search filter", async () => {
    localStorage.clear();
    const view = await render(<App />);
    try {
      await settle();
      const active = () => view.container.querySelector<HTMLElement>("[data-reader-active] .reader-layer")!;
      const nav = (title: string) => click(byText(view.container, ".navigation button", title));
      const timeline = active();
      const row = timeline.querySelector(".activity-button")!;
      await click(row);
      timeline.scrollTop = 95;
      await nav("Search");
      const search = active();
      const source = search.querySelector<HTMLSelectElement>('select[aria-label="Source"]')!;
      const option = [...source.options].find(option => option.value);
      expect(option).toBeDefined();
      await act(async () => { source.value = option!.value; source.dispatchEvent(new Event("change", { bubbles: true })); });
      await nav("Timeline");
      expect(active()).toBe(timeline);
      expect(row.getAttribute("aria-expanded")).toBe("true");
      expect(timeline.scrollTop).toBe(95);
      await nav("Search");
      expect(active()).toBe(search);
      expect(source.value).toBe(option!.value);
      expect(document.title).toBe("Search");

      await click(view.container.querySelector('button[aria-label="Settings"]'));
      await waitForPage(view.container, ".settings-groups, .settings-picker");
      expect(document.title).toBe("Settings");
      expect(byText(view.container, ".settings-back", "Back to Search")).toBeDefined();
      await press("KeyS", { shiftKey: true });
      expect(view.container.querySelector('button[aria-label="Show sidebar"]')).not.toBeNull();
      const categories = view.container.querySelector('button[aria-label="Settings categories"]');
      await click(categories);
      expect(document.querySelector('[role="menu"][aria-label="Settings categories"]')).not.toBeNull();
      await click(categories);
      await click(view.container.querySelector('button[aria-label="Back to Search"]'));
      expect(document.title).toBe("Search");
      await press("KeyS", { shiftKey: true });
      await nav("Timeline");
      await click(byText(timeline, ".activity-button", "Settled the seed exchange"));
      await click(byText(timeline, ".activity-actions button", "Task history"));
      const detail = view.container.querySelector("[data-reader-active] .reader-layer:not([inert])");
      expect(detail?.classList.contains("reader-layer")).toBe(true);
      expect(document.title).toBe("Task history");
      await nav("Search");
      await nav("Timeline");
      expect(detail?.hasAttribute("inert")).toBe(false);
      expect(document.title).toBe("Task history");
    } finally { await view.unmount(); }
  });

  test("remote recovery removes the privacy and pause-menu deletion entry points", async () => {
    const original = await api.status();
    const status = spyOn(api, "status").mockResolvedValue({
      ...original, remote: { ...original.remote, mode: "local", recovery: "switch" } as NonNullable<typeof original.remote>,
    });
    localStorage.clear();
    const view = await render(<App />);
    try {
      await settle();
      await click(view.container.querySelector('button[aria-label="Pause recording"]'));
      expect(byText(view.container, '[role="menuitem"]', "Delete recent records…")).toBeUndefined();
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      await click(view.container.querySelector('button[aria-label="Settings"]'));
      await waitForPage(view.container, ".settings-groups, .settings-picker");
      await click(byText(view.container, ".settings-groups button", "Privacy"));
      expect(byText(view.container, "button", "Delete recent records…")).toBeUndefined();
    } finally { status.mockRestore(); await view.unmount(); }
  });

  test("the recent deletion notice survives selecting the same page or day and clears when either changes", async () => {
    localStorage.clear();
    const preview = spyOn(api, "previewRecentDeletion").mockResolvedValue({
      count: 3, minutes: 15, from: "2026-06-18T17:45:00", to: "2026-06-18T18:00:00", selection: " fixture",
    });
    const remove = spyOn(api, "forgetRecent").mockResolvedValue({ deleted: 3 });
    const today = toDayKey(), yesterday = shiftDay(today, -1);
    const reads = spyOn(api, "day").mockImplementation(async day => day === today || day === yesterday
      ? { date: day, detail: { items: [item(day)] } } : null);
    const view = await render(<App />);
    const nav = (title: string) => click(byText(view.container, ".navigation button", title));
    const notice = () => view.container.querySelector(".timeline-deleted");
    const deleteRecent = async () => {
      await click(view.container.querySelector('button[aria-label="Pause recording"]'));
      await click(byText(document, "[role=menuitem]", "Delete recent records…"));
      await click(byText(view.container, "dialog button", "Delete permanently"));
      expect(notice()?.textContent).toContain("3 records deleted");
    };
    const pickWeekDay = async (day: string) => {
      await click(view.container.querySelector('button[aria-label="More"]'));
      await click(byText(document, "[role=menuitem]", "Week in review…"));
      await click(byText(view.container, ".week button", day));
    };
    try {
      await deleteRecent();
      await nav("Timeline");
      await pickWeekDay("Today");
      expect(notice()).not.toBeNull();
      await nav("Search");
      await nav("Timeline");
      expect(notice()).toBeNull();

      await deleteRecent();
      await pickWeekDay("Yesterday");
      expect(notice()).toBeNull();
    } finally { await view.unmount(); preview.mockRestore(); remove.mockRestore(); reads.mockRestore(); }
  });

  test("a continued AI thread opens in chronological order on both days", async () => {
    localStorage.clear();
    const today = toDayKey(), yesterday = shiftDay(today, -1);
    const part = (date: string, title: string, start: string, end: string) => ({
      ...item(date, title), sources: ["codex.session"], thread_id: "garden",
      t_start: date + "T" + start + ":00", t_end: date + "T" + end + ":00",
      record_ids: [title], description: "Long details about the seed packets.",
    });
    const before = part(yesterday, "Count the packets", "23:40", "23:59");
    const after = part(today, "Inventory complete", "00:01", "00:15");
    const read = spyOn(api, "day").mockImplementation(async date => ({ date,
      detail: { items: date === today ? [after] : date === yesterday ? [before] : [] } }));
    const view = await render(<App />);
    try {
      await settle();
      const rows = () => [...view.container.querySelectorAll(".timeline-content .activity-button")];
      expect(rows()).toHaveLength(1);
      expect(rows()[0].textContent).toContain("From yesterday");
      expect(rows()[0].textContent).toContain(after.title);
      expect(rows()[0].textContent).not.toContain(after.description);
      await click(rows()[0]);
      expect(rows().slice(1).map(button => button.querySelector(".activity-title")?.textContent)).toEqual([before.title, after.title]);
      await click(rows()[0]);
      expect(rows()).toHaveLength(1);
      await click(view.container.querySelector('button[aria-label="Previous day"]'));
      await settle();
      expect(rows()[0].textContent).toContain("2 parts");
      expect(rows()[0].textContent).toContain("Next day");
      expect(rows()[0].textContent).toContain(after.description);
    } finally { read.mockRestore(); await view.unmount(); }
  });

  test("a blank day distinguishes a pending records check, an error, no records and records without activities", async () => {
    const day = shiftDay(toDayKey(), -1);
    const [start, end] = localDayBounds(day);
    const from = new Date(start).toISOString(), to = new Date(end - 1).toISOString();
    const pending = deferred<{ status: number; body: unknown }>();
    const command = bridge.mockCommand;
    let probes = 0, days = 0;
    const calls = spyOn(bridge, "mockCommand").mockImplementation((name, args) => {
      if (name === "hub_request" && args?.path === "/v1/days/" + day) {
        days++;
        return { status: 200, body: { date: day, day_start: from, day_end: new Date(end).toISOString(), detail: { items: [] } } };
      }
      const query = args?.query as Record<string, string> | undefined;
      if (name === "hub_request" && args?.path === "/v1/records" && query?.limit === "1" && query.from === from && query.to === to) {
        probes++;
        if (probes === 1) return pending.promise;
        if (probes === 2) return { status: 200, body: { records: [] } };
        if (probes === 3) throw "timed_out";
        return { status: 200, body: { records: [{ t_start: from }] } };
      }
      return command(name, args);
    });
    const view = await render(<App />);
    const header = () => view.container.querySelector(".timeline-header")!;
    const retry = () => click(byText(header(), ".load-failed button", "Retry"));
    try {
      await click(view.container.querySelector('button[aria-label="Previous day"]'));
      await settle(380);
      expect(probes).toBe(1);
      expect(header().querySelector('[aria-label="Loading timeline…"]')).toBeTruthy();
      const dayReads = days;
      await act(async () => pending.resolve({ status: 503, body: { error: "fixture_detail" } }));
      expect(header().textContent).toContain("The background service encountered an error");
      expect(header().textContent).not.toContain("fixture_detail");
      expect(header().querySelector(".loading")).toBeNull();
      await retry();
      expect(days).toBe(dayReads);
      expect(header().textContent).toContain("No records for this day");
      expect(header().querySelector(".empty-day-steps")).toBeTruthy();
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      expect(header().textContent).toContain("The background service didn't respond");
      expect(header().textContent).not.toContain("No records for this day");
      await retry();
      expect(probes).toBe(4);
      expect(header().textContent).toContain("This day has records but no activity summaries yet.");
      expect(header().querySelector(".load-failed")).toBeNull();
      expect(header().querySelector(".empty-day-steps")).toBeNull();
      await click(byText(view.container, ".timeline-footer button", "All records for this day"));
      await waitForPage(view.container, ".timeline.is-detailed");
      expect(view.container.querySelector(".timeline.is-detailed")).toBeTruthy();
    } finally { await view.unmount(); calls.mockRestore(); }
  });

  test("Ctrl+R updates a failed empty reviewed day in place", async () => {
    const day = toDayKey();
    const [start, end] = localDayBounds(day);
    const response: DayView = { date: day, day_start: new Date(start).toISOString(), day_end: new Date(end).toISOString(),
      detail: { items: [] }, failed: true };
    const reads = spyOn(api, "day").mockImplementation(async key => key === day ? response : null);
    const view = await render(<App />);
    try {
      await settle();
      expect(byText(view.container, ".load-failed", "Last summary failed")).toBeUndefined();
      response.detail!.cutoff = new Date(start + 3_600_000).toISOString();
      await press("KeyR");
      await settle();
      expect(byText(view.container, ".load-failed", "Last summary failed")).toBeDefined();
      expect(byText(view.container, ".load-failed button", "Report")).toBeDefined();
      const before = reads.mock.calls.length;
      response.failed = false;
      await press("KeyR");
      await settle();
      expect(reads.mock.calls.length).toBeGreaterThan(before);
      expect(byText(view.container, ".load-failed", "Last summary failed")).toBeUndefined();
    } finally { reads.mockRestore(); await view.unmount(); }
  });

  test("an unfinished current day withholds its overview until closure even when it has polished work", async () => {
    const date = toDayKey(), [start, end] = localDayBounds(date);
    const page: DayView = { date, day_start: new Date(start).toISOString(), day_end: new Date(end).toISOString(),
      detail: { summary: "Inventory reviewed", items: [item(date)] } };
    const read = (now: number) => readLocalTimeline(date, {
      readDay: async key => key === date ? page : null, readTimeZone: async () => undefined, now,
    });
    expect((await read(start + 1))?.overview).toBeUndefined();
    expect((await read(start + 1))?.rows).toHaveLength(1);
    page.detail!.overview_closed = true;
    expect((await read(start + 1))?.overview).toBe("Inventory reviewed");
    page.detail!.overview_closed = false;
    expect((await read(end))?.overview).toBe("Inventory reviewed");
    page.day_start = new Date(start - 3_600_000).toISOString();
    expect((await read(start + 1))?.overviewLines).toEqual([]);
  });

  test("source filters use names and qualify recording only when both computers are present", () => {
    expect(searchSourceName("windows.audio", "en")).toBe("Recording");
    const both = new Set(["mac.audio", "windows.audio"]);
    expect(searchSourceName("mac.audio", "en", both)).toBe("Recording, Mac");
    expect(searchSourceName("windows.audio", "zh", both)).toBe("录音，Windows");
    expect(searchSourceName("cursor.session", "en")).toBe("Cursor");
    expect(searchSourceName("trae.session", "en")).toBe("TRAE");
    expect(searchSourceName("t3_code.session", "en")).toBe("T3 Code");
    expect(searchSourceName("plugin.ext_seed_box", "en", undefined, [{ id: "ext-seed-box", name: "Seed box", running: false, enabled: true }])).toBe("Seed box");
  });

  test("ink effects are triggered by a visible draft becoming polished and a same-day overview change", async () => {
    const day = toDayKey(), row = item(day);
    const tree = (draft: boolean, text?: string, date = day) => <>
      <InkOverview day={date} text={text} unfiltered loaded stale={false} />
      <ol><SegmentRow day={date} item={row} lang="en" draft={draft} open={false} toggle={() => {}} /></ol>
    </>;
    const view = await render(tree(true));
    try {
      expect(view.container.querySelector("[data-polish], .ink-glyph")).toBeNull();
      await act(async () => view.rerender(tree(false, "Sorted seeds.")));
      expect(view.container.querySelector("[data-polish]")).not.toBeNull();
      expect(view.container.querySelector(".ink-glyph")).not.toBeNull();
      await act(async () => view.rerender(tree(false, "Checked the labels.", shiftDay(day, -1))));
      expect(view.container.querySelector(".ink-glyph")).toBeNull();
    } finally { await view.unmount(); }
  });

  test("ink finishes on leaving the viewport and reduced motion still fades the updated text", async () => {
    const day = toDayKey(), row = item(day);
    const tree = (draft: boolean, text: string) => <>
      <InkOverview day={day} text={text} unfiltered loaded stale={false} />
      <ol><SegmentRow day={day} item={row} lang="en" draft={draft} open={false} toggle={() => {}} /></ol>
    </>;
    const original = globalThis.IntersectionObserver;
    const observers = new Map<Element, (isIntersecting: boolean) => void>();
    class Intersection {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        observers.set(target, isIntersecting => this.callback([{ target, isIntersecting } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver));
      }
      disconnect() {}
    }
    globalThis.IntersectionObserver = Intersection as unknown as typeof IntersectionObserver;
    const match = spyOn(window, "matchMedia").mockImplementation(() => ({ matches: true } as MediaQueryList));
    const view = await render(tree(true, "Before counting."));
    try {
      await act(async () => view.rerender(tree(false, "Sorted seeds.")));
      const overview = view.container.querySelector(".ink-overview")!;
      const activity = view.container.querySelector(".activity")!;
      expect(overview.querySelector(".ink-current")?.textContent).toBe("Sorted seeds.");
      expect(overview.querySelector(".ink-previous")?.textContent).toBe("Before counting.");
      expect(overview.querySelector(".ink-glyph")).toBeNull();
      expect(activity.hasAttribute("data-polish")).toBe(true);
      await act(async () => {
        for (const target of [overview, activity]) observers.get(target)?.(false);
      });
      expect(overview.hasAttribute("data-writing")).toBe(false);
      expect(overview.textContent).toBe("Sorted seeds.");
      expect(activity.hasAttribute("data-polish")).toBe(false);
      await act(async () => {
        for (const target of [overview, activity]) observers.get(target)?.(true);
      });
      expect(view.container.querySelector("[data-polish], [data-writing]")).toBeNull();
      await act(async () => view.rerender(tree(false, "Labelled boxes.")));
      expect(overview.hasAttribute("data-writing")).toBe(true);
      await settle(175);
      expect(overview.hasAttribute("data-writing")).toBe(false);
      const css = await Bun.file(new URL("../styles/timeline.css", import.meta.url)).text();
      expect(css).toContain("animation: ink-fade-in 150ms");
      expect(css).toContain("animation: ink-fade-out 150ms");
    } finally {
      await view.unmount();
      match.mockRestore();
      globalThis.IntersectionObserver = original;
    }
  });

  test("a collapsed toolbar only offers available recording actions and names a connection error", async () => {
    const snapshot = await api.status();
    const off = { ...snapshot, paused: false, settings: { ...snapshot.settings, audio: false, agentSessions: false,
      screen: false, ocr: false, browser: false, wechat: false } };
    const view = await render(<CaptureMenu snapshot={off} lang="en" pause={() => {}} deleteRecent={() => {}}
      label="Not recording" icon="Not recording" />);
    try {
      await click(view.container.querySelector("button"));
      expect(document.querySelector("[role=menu]")?.textContent).toBe("Delete recent records…");
      expect(captureNotice({ snapshot, connectionInterrupted: true, pause: () => {} }, "en"))
        .toEqual({ text: "Connection interrupted", attention: true });
    } finally { await view.unmount(); }
  });

  test("the calendar keeps last-read activity dots while it reopens and revalidates", async () => {
    const today = toDayKey();
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const active = spyOn(api, "activeDays").mockResolvedValueOnce({ dates: [today], time_zone: zone }).mockImplementation(() => new Promise(() => {}));
    const view = await render(<DayHeader day={today} today={today} lang="en" ready pick={() => {}} />);
    try {
      const toggle = view.container.querySelector(".date-button");
      const day = () => document.querySelector(`[data-day="${today}"]`);
      await click(toggle);
      expect(day()?.getAttribute("aria-label")).toEndWith(", has activity");
      await click(toggle);
      await click(toggle);
      expect(active).toHaveBeenCalledTimes(2);
      expect(day()?.getAttribute("aria-label")).toEndWith(", has activity");
    } finally { active.mockRestore(); await view.unmount(); }
  });

  test("week review takes the projected summary and uses earliest reviewed titles on an open day", async () => {
    const today = toDayKey(), yesterday = shiftDay(today, -1);
    const early = item(today, "First seed count");
    const late = { ...item(today, "Later seed count"), t_start: today + "T14:00:00" };
    const read = spyOn(api, "day").mockImplementation(async date => date === today
      ? { date, detail: { items: [late, early] }, drafts: [item(today, "Unreviewed draft")] }
      : date === yesterday ? { date, detail: { items: [{ ...item(yesterday), description: "Projected seed inventory." }] } } : null);
    const view = await render(<WeekReview day={today} today={today} lang="en" close={() => {}} pick={() => {}} />);
    try {
      await settle();
      const rows = [...view.container.querySelectorAll(".week button")].map(row => row.textContent);
      expect(rows).toEqual(["YesterdayProjected seed inventory.", "TodayFirst seed count · Later seed count"]);
    } finally { read.mockRestore(); await view.unmount(); }
  });

  test("Detailed day names Browser, gives original badges and closes its inspector with Ctrl+Alt+I", async () => {
    const date = toDayKey();
    const records = [
      { id: "first", title: "Seed library", source: "windows.browser", t_start: date + "T13:00:00", t_end: date + "T13:02:00",
        capture: { method: "ocr" }, sensitivity: "private" as const },
      { id: "second", title: "Seed library", source: "windows.browser", t_start: date + "T13:09:00", t_end: date + "T13:15:00", redactions: 1 },
      { id: "note", title: "Label the shelf", source: "manual.note", t_start: date + "T14:05:00" },
    ];
    const day = spyOn(api, "dayRecords").mockResolvedValue(records);
    const groups = spyOn(api, "historyGroups").mockResolvedValue({
      segments: [{ id: "garden", start_ms: Date.parse(records[0].t_start), record_ids: ["first", "second"], thread: null,
        apps: [{ source: "windows.browser" }] }], conversations: [],
    });
    const view = await render(<DetailedDay day={date} lang="en" omitted={["first"]} changed={() => {}} setDevice={() => {}} header={stats => stats} />);
    try {
      await settle();
      expect(view.container.querySelector('[title="Active time counts overlapping records only once"]')).not.toBeNull();
      expect(byText(view.container, ".lane-labels button", "Browser")).not.toBeUndefined();
      const row = view.container.querySelector('[data-day-segment="garden"]');
      expect(row?.querySelector('[title="Expand 2 original records"]')).not.toBeNull();
      await click(row);
      expect(row?.querySelector('[title="Collapse original records"]')).not.toBeNull();
      const members = view.container.querySelector(".history-members")!;
      expect(members.textContent).toContain("Screen text");
      expect(members.textContent).toContain("Secrets hidden");
      expect(members.querySelector('[aria-label="Private"]')?.getAttribute("title")).toContain("AI tools can’t read");
      expect(members.querySelector('[title*="daily timeline reached"]')).not.toBeNull();
      expect(view.container.querySelector(".has-inspector")).not.toBeNull();
      await press("KeyI", { altKey: true });
      expect(view.container.querySelector(".has-inspector")).toBeNull();
    } finally { day.mockRestore(); groups.mockRestore(); await view.unmount(); }
  });

  test("private messages in a Detailed timeline chat carry the privacy lock", async () => {
    const message = { id: "fake-message", source: "windows.wechat", title: "Seed circle", t_start: toDayKey() + "T12:30:00",
      body: "A seed library message", sensitivity: "private" as const, context: { chat: "Seed circle" } };
    const read = spyOn(api, "record").mockResolvedValue(message);
    const view = await render(<ChatExcerpt records={[message]} lang="en" revision={0} row={() => undefined} open={() => {}} keepVisible={() => {}} />);
    try {
      await settle();
      expect(view.container.querySelector('.chat-line [aria-label="Private"]')).not.toBeNull();
    } finally { read.mockRestore(); await view.unmount(); }
  });

  test("the first-read line waits for the setup animation and retires after opening the request", async () => {
    const original = globalThis.IntersectionObserver;
    Reflect.deleteProperty(globalThis, "IntersectionObserver");
    localStorage.removeItem("tacit.firstAgentRead");
    const audit = spyOn(api, "agentReads").mockResolvedValue([
      { id: "first-read", at: new Date().toISOString(), kind: "get", tool: "codex", args: {}, result_ids: [], ok: true },
    ]);
    const node = (celebrating: boolean, reading = true) => <div className="timeline-header">
      {reading && <FirstRead count={1} yields={celebrating} lang="en" open={() => {}} />}
      {celebrating && <div className="setup-done">Set up</div>}
    </div>;
    const view = await render(node(true));
    try {
      await settle();
      expect(view.container.querySelector(".first-read")).toBeNull();
      await act(async () => view.rerender(node(false)));
      await settle();
      expect(view.container.querySelector(".first-read")).not.toBeNull();
      await click(byText(view.container, "button", "View the request"));
      await act(async () => view.rerender(node(false, false)));
      await act(async () => view.rerender(node(false)));
      expect(view.container.querySelector(".first-read")).toBeNull();
    } finally { globalThis.IntersectionObserver = original; audit.mockRestore(); await view.unmount(); }
  });

  test("only a manual request disables Organize now and it covers drafts through the click", () => {
    for (const sample of progress.cases) {
      const request = { id: "fixture", kind: sample.kind, status: sample.status, created_at: progress.createdAt } as DistillRequest;
      expect(isOrganizingNow(request)).toBe(sample.busy);
      expect(progress.starts.map((start, index) => coversDraft(request, start, index === progress.starts.length - 1))).toEqual(sample.drafts);
    }
  });

  test("a queued catch-up lets me click and the new request takes over before the next poll", async () => {
    const auto: DistillRequest = { id: "auto", kind: "regen_days", status: "queued" };
    const manual: DistillRequest = { id: "manual", kind: "organize_now", status: "queued", created_at: progress.createdAt };
    const requests = spyOn(api, "requests").mockResolvedValue([auto, manual]);
    const ask = spyOn(api, "organizeNow").mockResolvedValue({ request: manual, already_organizing: false, cooldown: null });
    function Organizer() {
      const state = useOrganize({ enabled: true, lang: "zh", changed() {}, activeRequest: auto });
      return <><OrganizeButton state={state} filtered lang="zh" /><output>{state.manual?.id}</output></>;
    }
    const view = await render(<Organizer />);
    try {
      const button = view.container.querySelector("button")!;
      expect(button.disabled).toBe(false);
      await click(button);
      await settle();
      expect(ask).toHaveBeenCalledTimes(1);
      expect(button.disabled).toBe(true);
      expect(button.textContent).toBe("正在整理…");
      expect(view.container.querySelector("output")?.textContent).toBe("manual");
    } finally { requests.mockRestore(); ask.mockRestore(); await view.unmount(); }
  });

  test("a resumed organizing request clears its unfinished notice after those drafts succeed", async () => {
    const now = Date.now();
    const request = { id: "organize-1", status: "running" as const, kind: "organize_now" as const, created_at: new Date(now).toISOString() };
    const requests = spyOn(api, "requests").mockResolvedValue([{ ...request, status: "done", unfinished_drafts: 1 }]);
    const reread = spyOn({ changed() {} }, "changed");
    function Reading({ drafts }: { drafts: number[] }) {
      const organize = useOrganize({ enabled: true, lang: "en", changed: reread, activeRequest: request, drafts });
      return <><OrganizeButton state={organize} filtered lang="en" /><p>{organize.notice?.text}</p></>;
    }
    const view = await render(<Reading drafts={[now - 5000]} />);
    try {
      await settle();
      expect(view.container.textContent).toContain("Organize all drafts");
      expect(view.container.textContent).toContain("1 draft wasn’t organized");
      expect(reread).toHaveBeenCalled();
      await act(async () => view.rerender(<Reading drafts={[now + 1000]} />));
      expect(view.container.textContent).not.toContain("1 draft wasn’t organized");
    } finally { requests.mockRestore(); await view.unmount(); }
  });
}
