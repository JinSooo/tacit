import { afterAll, beforeAll, expect, setSystemTime, spyOn, test } from "bun:test";
import { act } from "react";
import type { TimelineItem, HistoryRecord, TaskEvidence, DecisionHistory } from "./backendTypes";
import { localDayBounds, shiftDay, toDayKey } from "./dates";
import { formatTime } from "./i18n";
import presence from "../../schema/fixtures/timeline-presence.json";
import searchExamples from "../../schema/fixtures/record-search-hits.json";
import decisions from "../../schema/fixtures/desktop-decision-review.json";
if (process.env.RA_WINDOWS_READER_TEST === "1") {
  await registerNavigationTests();
} else {
  // Other component tests replace the API module process-wide. Run the actual App against its demo backend in isolation.
  test("Windows detail navigation through the app", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, RA_WINDOWS_READER_TEST: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }, 60_000);
}

async function registerNavigationTests() {
  const { byText, click, deferred, installDom, removeDom, render, settle, waitForPage } = await import("./testing");
  // Give the Tokyo cases a concrete zone to restore. On Bun, deleting TZ can leave Date in the last selected zone.
  process.env.TZ ??= Intl.DateTimeFormat().resolvedOptions().timeZone;
  // The demo and the reader must also keep the same date throughout the suite.
  setSystemTime(new Date(2026, 5, 18, 18));
  afterAll(() => setSystemTime());
  const { default: App } = await import("./App");
  const { api, RequestError } = await import("./api");
  await import("./mock");

  beforeAll(installDom);
  afterAll(removeDom);

  const openDetailed = async (container: HTMLElement) => {
    await click(container.querySelector('.window-toolbar [aria-label="More"]'));
    await click(byText(document, ".menu-item", "All records for this day"));
    await waitForPage(container, ".timeline.is-detailed");
  };

  const openSettings = async (container: HTMLElement, selector = ".settings-entry") => {
    await click(container.querySelector(selector));
    await waitForPage(container, ".settings-groups, .settings-picker");
  };

  async function mount() {
    localStorage.clear();
    const view = await render(<App />);
    await settle();
    return view;
  }

  test("the demo returns the AI read history for an original, including an empty history", async () => {
    expect(await api.recordAgentReads("today-seed", 0)).toEqual({ reads: [], next_cursor: null });
  });

  test("navigation and day shortcuts respect the timeline and open dialogs", async () => {
    const { container, unmount } = await mount();
    const { toDayKey, shiftDay } = await import("./dates");
    const today = toDayKey();
    const date = () => container.querySelector(".date-button")?.getAttribute("aria-label");
    const press = (code: string, key = code) => act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, code, ctrlKey: true, bubbles: true, cancelable: true }));
    });
    try {
      const initial = date();
      await press("BracketLeft", "[");
      expect(date()).toContain(new Intl.DateTimeFormat("en", { dateStyle: "full" }).format(new Date(shiftDay(today, -1) + "T00:00:00")));
      await press("BracketRight", "]");
      expect(date()).toBe(initial);
      await press("BracketLeft", "[");
      await press("KeyT", "t");
      expect(date()).toBe(initial);

      await press("Digit2", "2");
      expect(container.querySelector('.sidebar button[aria-current="page"]')?.textContent).toContain("Search");
      await press("BracketLeft", "[");
      await press("Digit1", "1");
      expect(date()).toBe(initial);

      await press("KeyN", "n");
      expect(container.querySelector("dialog[open]")).not.toBeNull();
      await press("Digit2", "2");
      await press("BracketLeft", "[");
      expect(date()).toBe(initial);
      expect(container.querySelector("dialog[open]")).not.toBeNull();
    } finally { await unmount(); }
  });

  test("the title bar keeps only the sidebar toggle and offers zoom in its context menu", async () => {
    const { container, unmount } = await mount();
    const toggle = container.querySelector<HTMLButtonElement>(".toolbar-side .sidebar-toggle")!;
    const menu = async () => { await act(async () => {
      toggle.focus();
      toggle.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    }); };
    try {
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelectorAll(".toolbar-side button").length).toBe(1);
      await menu();
      await click(byText(document, ".menu-item", "Zoom in"));
      expect(document.activeElement).toBe(toggle);
      expect(localStorage.getItem("tacit.textSize")).toBe("17");
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "+", code: "Equal", ctrlKey: true })); });
      expect(localStorage.getItem("tacit.textSize")).toBe("19");
      await menu();
      await click(byText(document, ".menu-item", "Zoom out"));
      expect(localStorage.getItem("tacit.textSize")).toBe("17");
      await menu();
      await click(byText(document, ".menu-item", "Actual size"));
      expect(localStorage.getItem("tacit.textSize")).toBeNull();
    } finally { await unmount(); }
  });

  test("the simple timeline paints exact diary and draft intervals and keeps sparse text readable", async () => {
    const days = spyOn(api, "day").mockImplementation(async date => {
      const at = (time: string) => new Date(`${date}T${time}:00`).toISOString();
      const item = (title: string, start: string, end: string, active_seconds: number): TimelineItem => ({
        id: title, title, t_start: at(start), t_end: at(end), active_seconds, sources: ["codex.session"], record_ids: [],
      });
      const interval = (start: string, end: string) => ({ start: at(start), end: at(end) });
      return {
        date,
        detail: { items: [
          { ...item("Seed inventory", presence.t_start, presence.t_end, presence.active_seconds),
            active_intervals: presence.active_intervals.map(({ start, end }) => interval(start, end)) },
          { ...item("Legacy notes", "09:30", "10:30", 600), description: "Marked two shelves for donations." },
          { ...item("Empty intervals", "12:00", "12:10", 600), active_intervals: [] },
        ] },
        drafts: [{ ...item("Label the envelopes", "11:20", "11:50", 600), active_intervals: [interval("11:30", "11:40")] }],
      };
    });
    const { container, unmount } = await mount();
    try {
      const bars = [...container.querySelectorAll<HTMLElement>(".day-activity-strip b")];
      const date = days.mock.calls[0][0];
      const clock = (time: string) => formatTime(`${date}T${time}:00`, "en");
      const expected = [...presence.expected, { start: "11:30", end: "11:40" }];
      expect(bars.map(bar => bar.title)).toEqual(expected.map(({ start, end }) => clock(start) + "–" + clock(end)));
      expect(bars.map(bar => parseFloat(bar.style.left))).toEqual([0, 68.75, 93.75]);
      expect(bars.map(bar => parseFloat(bar.style.width))).toEqual([6.25, 6.25, 6.25]);
      expect(container.querySelector(".activities")?.textContent).toContain("Marked two shelves for donations.");
      expect(container.querySelector('.activity[data-draft="true"]')?.textContent).toContain("Label the envelopes");

      await openDetailed(container);
      expect(container.querySelector(".timeline.is-detailed")).not.toBeNull();
      expect(container.querySelector(".day-activity-strip")).toBeNull();
    } finally { days.mockRestore(); await unmount(); }
  });

  test("the device filter uses the registered names, keeping different Macs separate", async () => {
    const names = spyOn(api, "deviceSettings").mockImplementation(async () => ({
      hub_id: null, current_device_id: "win-zzzzzzzz", pairing: null, lan: { open: false, port: null, addrs: [] },
      devices: ["Study Mac", "Studio Mac", "Workstation"].map((name, index) => ({
        name, id: ["mac-aaaaaaaa", "mac-bbbbbbbb", "win-zzzzzzzz"][index], platform: index < 2 ? "mac" : "windows",
        role: "admin" as const, paired_at: "", last_seen: "", records: 1, pending_changes: 0,
      })),
    }));
    const days = spyOn(api, "day").mockImplementation(async date => ({
      date, detail: { items: ["mac-aaaaaaaa", "mac-bbbbbbbb", "win-zzzzzzzz"].map((device, i) => ({
        id: "segment-" + i, title: ["Sort seeds", "Label seeds", "Dry seeds"][i],
        t_start: date + "T1" + i + ":00:00Z", t_end: date + "T1" + i + ":30:00Z", active_seconds: 1800,
        sources: ["codex.session"], record_ids: ["seed-" + i], devices: [device],
      })) }, drafts: [],
    }));
    const { container, unmount } = await mount();
    try {
      await click(container.querySelector('.window-toolbar button[aria-label="Device"]'));
      const labels = [...document.querySelectorAll(".menu [role=menuitemradio]")].map(el => el.textContent);
      expect(labels.slice(1)).toEqual(["Study Mac", "Studio Mac", "Workstation"]);
      await click(byText(document, ".menu [role=menuitemradio]", "Studio Mac"));
      expect(container.querySelector(".activities")?.textContent).toContain("Label seeds");
      expect(container.querySelector(".activities")?.textContent).not.toContain("Sort seeds");
      expect(container.querySelector(".toolbar-filter[data-active=true]")?.textContent).toBe("Studio Mac");
    } finally { await unmount(); days.mockRestore(); names.mockRestore(); }
  });

  test("the simple timeline filters projected segments by device and hides the unscoped overview", async () => {
    const recovery = spyOn(api, "recoveryDay").mockImplementation(async () => ({
      scope: "local-PC", recordings: [], expiring: [expiringFailure()],
    }));
    const days = spyOn(api, "day").mockImplementation(async date => ({
      date,
      day_start: new Date(localDayBounds(date)[0]).toISOString(),
      day_end: new Date(localDayBounds(date)[1]).toISOString(),
      detail: {
        summary: "Combined activity from the computer and phone.",
        overview_closed: true,
        items: [
          { id: "computer", title: "Computer work", description: "Finished the desktop task.", t_start: `${date}T09:00:00Z`, t_end: `${date}T09:10:00Z`, active_seconds: 600, sources: ["codex.session"], record_ids: ["computer-record"], devices: ["win-computer"] },
          { id: "phone", title: "Phone recording", description: "Captured the field conversation.", t_start: `${date}T10:00:00Z`, t_end: `${date}T10:10:00Z`, active_seconds: 600, sources: ["android.audio"], record_ids: ["phone-record"], devices: ["android-phone"] },
        ],
      },
      drafts: [],
    }));
    const { container, unmount } = await mount();
    try {
      expect(container.querySelector(".overview")?.textContent).toContain("Combined activity");
      expect(byText(container, "button.notice", "Audio expires")).toBeDefined();
      await click(container.querySelector('.window-toolbar button[aria-label="Device"]'));
      await click(byText(document, ".menu [role=menuitemradio]", "Phone"));
      expect(byText(container, "button.notice", "Audio expires")).toBeUndefined();
      expect(container.querySelector(".overview")).toBeNull();
      expect(container.querySelector(".activities")?.textContent).toContain("Phone recording");
      expect(container.querySelector(".activities")?.textContent).not.toContain("Computer work");
    } finally { recovery.mockRestore(); days.mockRestore(); await unmount(); }
  });

  test("a shifted timeline activity uses its canonical date when corrected or deleted", async () => {
    const oldZone = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    const local = toDayKey();
    const canonical = shiftDay(local, -1);
    const activity: TimelineItem = {
      id: "late-seed-swap", title: "Late seed swap", description: "Confirmed the envelope labels.",
      t_start: canonical + "T23:30:00+08:00", t_end: local + "T00:10:00+08:00", active_seconds: 2400,
      sources: ["codex.session"], record_ids: ["seed-evidence"],
    };
    const days = spyOn(api, "day").mockImplementation(async date => ({
      date, day_start: date + "T00:00:00+08:00", day_end: shiftDay(date, 1) + "T00:00:00+08:00",
      detail: { summary: "Canonical overview", items: date === canonical ? [activity] : [] },
    }));
    const records = spyOn(api, "record").mockResolvedValue({
      id: "seed-evidence", title: "Seed evidence", t_start: activity.t_start, source: "codex.session", body: "The envelopes are labeled.",
    });
    const correct = spyOn(api, "correctSegment").mockResolvedValue({});
    const remove = spyOn(api, "deleteSegment").mockResolvedValue({ deleted: 1 });
    const { container, unmount } = await mount();
    try {
      // Pieced together from two canonical days, today has no overview until the day is over (as on the Mac).
      expect(container.querySelector(".overview")).toBeNull();
      await click(byText(container, ".activity-button", activity.title));
      await click(byText(container, ".activity-actions button", "Rewrite this activity"));
      await enterText(document.querySelector("dialog textarea")!, "Confirmed the seed packets.");
      await click(document.querySelector("dialog button[type=submit]"));
      const target = { date: canonical, id: activity.id, title: activity.title, description: activity.description!,
        t_start: activity.t_start, record_ids: activity.record_ids!, generation: 0 };
      expect(correct).toHaveBeenCalledWith(target, "Confirmed the seed packets.");
      await settle();
      await click(container.querySelector(".delete-activity"));
      await click(document.querySelector("dialog button[type=submit]"));
      expect(remove).toHaveBeenCalledWith(target);
    } finally {
      await unmount();
      for (const spy of [days, records, correct, remove]) spy.mockRestore();
      if (oldZone === undefined) delete process.env.TZ;
      else process.env.TZ = oldZone;
    }
  });

  test("a saved meeting stays visible until transcription finishes, without entering recovery", async () => {
    let done = false;
    const recovery = spyOn(api, "recoveryDay").mockImplementation(async () => ({
      scope: "fixture-PC", recordings: [], meetings: done ? [] : [
        { id: "fixture", start: "2026-01-01T09:00:00Z", end: null, phase: "recording" as const },
      ],
    }));
    const view = await mount();
    try {
      expect(view.container.querySelector(".meeting-progress")?.textContent).toContain("Meeting · Recording");
      done = true;
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await settle();
      expect(view.container.querySelector(".meeting-progress")).toBeNull();
    } finally { recovery.mockRestore(); await view.unmount(); }
  });

  test("recordings without a transcript wait behind the menu, and a failed one gets a line", async () => {
    const recording = (id: string, reason: "skipped" | "failed") => ({ id, reason, version: id, start: "2026-01-01T09:00:00Z", end: "2026-01-01T09:30:00Z",
      clips: [{ segment: { file: id + ".enc", track: "mic" as const, t_start: "2026-01-01T09:00:00Z", t_end: "2026-01-01T09:20:00Z", dbfs: -22 }, fingerprint: id }] });
    let recordings = [recording("not-recognized", "skipped")];
    const recovery = spyOn(api, "recoveryDay").mockImplementation(async () => ({ scope: "fixture-PC", recordings }));
    const view = await mount();
    try {
      expect(view.container.textContent).not.toContain("couldn’t be transcribed");
      await click(view.container.querySelector('.window-toolbar [aria-label="More"]'));
      await click(byText(document, ".menu-item", "Recordings not transcribed"));
      expect(document.querySelector("dialog")?.textContent).toContain("Voice not recognized");
      await click(byText(document, "dialog button", "Done"));
      recordings = [recording("failed", "failed")];
      await openDetailed(view.container);
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await settle();
      expect(byText(view.container, "button.notice", "1 recording couldn’t be transcribed")).toBeDefined();
    } finally { recovery.mockRestore(); await view.unmount(); }
  });

  function recording(id: string, day: string, reason: "failed" | "skipped") {
    const start = new Date(day + "T12:12:00").toISOString(), end = new Date(day + "T12:12:12").toISOString();
    return { id, version: id, start, end, reason, clips: [
      { segment: { file: id + ".enc", track: "mic" as const, t_start: start, t_end: end, dbfs: -22 }, fingerprint: id },
    ] };
  }

  function expiringFailure() {
    return { recording: recording("rescue", shiftDay(toDayKey(), -6), "failed"), deadline: Date.now() + 3600000 };
  }

  test("today opens only expiring failures from the correct day, with local playback and an explicit retry", async () => {
    const today = toDayKey(), earlier = shiftDay(today, -6);
    const skips = Array.from({ length: 100 }, (_, i) => recording("skip-" + i, today, "skipped"));
    const failed = recording("rescue", earlier, "failed");
    let due = [failed];
    const listings = spyOn(api, "recoveryDay").mockImplementation(async () => ({
      scope: "local-PC", recordings: skips, expiring: due.map(recording => ({ recording, deadline: Date.now() + 3600000 })),
    }));
    const play = spyOn(api, "playRecovery").mockRejectedValue("recovery_busy");
    const retry = spyOn(api, "retryRecovery").mockImplementation(async () => { due = []; });
    const { container, unmount } = await mount();
    try {
      const date = () => container.querySelector(".date-button")?.getAttribute("aria-label");
      const current = date();
      const notice = () => byText(container, "button.notice", "Audio expires");
      expect(notice()?.textContent).toContain("1 recording from Jun 12");
      await click(notice());
      expect(document.querySelector("dialog")?.textContent).toContain("Recordings not transcribed · Jun 12");
      expect(document.querySelectorAll(".recovery > li")).toHaveLength(1);
      expect(document.querySelector("dialog")?.textContent).not.toContain("Voice not recognized");
      expect(play).not.toHaveBeenCalled();
      expect(retry).not.toHaveBeenCalled();
      await click(document.querySelector('.recovery-row button[aria-label="Play"]'));
      expect(play).toHaveBeenCalledWith("local-PC", failed);
      await click(byText(document, ".recovery-row button", "Transcribe…"));
      expect(retry).not.toHaveBeenCalled();
      await click(byText(document, "dialog:last-of-type .button.primary", "Transcribe"));
      await settle();
      expect(retry).toHaveBeenCalledWith("local-PC", failed);
      expect(document.querySelector(".recovery-row")).toBeNull();
      await click(byText(document, "dialog button", "Done"));
      expect(date()).toBe(current);
      expect(listings.mock.calls.every(([date]) => date === today)).toBe(true);
      // Even a delayed inventory must not nag again. A different failure still deserves its own visit.
      due = [failed];
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await settle();
      expect(notice()).toBeUndefined();
      due = [failed, recording("new", earlier, "failed")];
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await settle();
      expect(notice()?.textContent).toContain("1 recording from Jun 12");
    } finally { await unmount(); listings.mockRestore(); play.mockRestore(); retry.mockRestore(); }
  });

  test("a new backend drops pending recovery confirmation and ignores late listings", async () => {
    const binding = await mockBindingStatus();
    const local = { scope: "local-PC", recordings: [], expiring: [expiringFailure()] };
    const late = deferred<typeof local>();
    let loading = false;
    const recovery = spyOn(api, "recoveryDay").mockImplementation(async () => loading ? late.promise : local);
    const retry = spyOn(api, "retryRecovery").mockImplementation(async () => {});
    const { container, unmount } = await mount();
    try {
      await click(byText(container, "button.notice", "Audio expires"));
      await click(byText(document, ".recovery-row button", "Transcribe…"));
      expect(byText(document, "dialog", "Transcribe this recording?")).toBeDefined();
      loading = true;
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await binding.emit(1);
      late.resolve(local);
      await settle();
      expect(document.querySelector("dialog")).toBeNull();
      expect(byText(container, "button.notice", "Audio expires")).toBeUndefined();
      expect(retry).not.toHaveBeenCalled();
    } finally {
      late.resolve(local);
      await unmount(); binding.restore(); recovery.mockRestore(); retry.mockRestore();
    }
  });

  test("clearing the viewer cache immediately removes sidebar projects while the next read is pending", async () => {
    const loadProjects = api.projects;
    let cleared = false;
    let finishRead!: (projects: Awaited<ReturnType<typeof loadProjects>>) => void;
    const rebuilding = new Promise<Awaited<ReturnType<typeof loadProjects>>>(resolve => { finishRead = resolve; });
    const projects = spyOn(api, "projects").mockImplementation(() => cleared ? rebuilding : loadProjects());
    const space = spyOn(api, "localSpace").mockImplementation(async (kind, reclaim) => {
      if (kind === "viewerCache" && reclaim) cleared = true;
      return { bytes: kind === "viewerCache" && !cleared ? 512 : 0, freedBytes: reclaim ? 512 : 0, incomplete: false };
    });
    const view = await mount();
    try {
      expect(view.container.querySelector(".project-nav")?.textContent).toContain("Seed Library");
      await openSettings(view.container, 'button[aria-label="Settings"]');
      await click(byText(view.container, ".settings-groups button", "General"));
      await click(byText(view.container, "button", "Free up space"));
      await click(byText(view.container, "button", "Clear cache"));
      expect(cleared).toBe(true);
      expect(projects.mock.calls.length).toBe(1);
      await click(view.container.querySelector(".settings-back"));
      expect(projects.mock.calls.length).toBeGreaterThan(1);
      expect(view.container.querySelector(".project-nav")).toBeNull();
    } finally {
      finishRead([]);
      await view.unmount();
      space.mockRestore();
      projects.mockRestore();
    }
  });

  async function enterText(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
    // happy-dom does not deliver the native input event to React's change plugin.
    const key = Object.keys(input).find(name => name.startsWith("__reactProps"))!;
    const { onChange } = (input as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[key];
    await act(async () => onChange({ target: { value } }));
  }

  function currentPage(container: HTMLElement) {
    return container.querySelector(".reader-layer:not([inert])") ?? container.querySelector("main")!;
  }

  async function mockBindingStatus() {
    const local = await api.status();
    let notify!: Parameters<typeof api.onStatus>[0];
    const subscription = spyOn(api, "onStatus").mockImplementation(async apply => {
      notify = apply;
      return () => {};
    });
    return {
      restore: () => subscription.mockRestore(),
      emit: (generation: number) => act(async () => notify({
        ...local, remote: { ...local.remote!, mode: generation ? "remote" : "local", generation },
      })),
    };
  }

  test("a backend change during settings forgets the old search and ignores a late reply", async () => {
    const binding = await mockBindingStatus();
    const searchRecords = api.searchRecords;
    const late = deferred<Awaited<ReturnType<typeof searchRecords>>>();
    const oldResult = await searchRecords("seed exchange");
    const reads = spyOn(api, "searchRecords").mockImplementation((query, cursor) =>
      query === "seed exchange" ? late.promise : searchRecords(query, cursor));
    const { container, unmount } = await mount();
    try {
      const search = () => byText(container, ".navigation button", "Search");
      await click(search());
      await enterText(currentPage(container).querySelector("input[type=search]")!, "seed exchange");
      await settle(260);
      expect(reads.mock.calls.map(([query]) => query)).toEqual(["seed exchange"]);
      await openSettings(container);
      await binding.emit(1);
      await click(container.querySelector(".settings-back"));

      expect(currentPage(container).querySelector(".timeline")).not.toBeNull();
      await click(search());
      const input = currentPage(container).querySelector<HTMLInputElement>("input[type=search]")!;
      expect(input.value).toBe("");
      late.resolve(oldResult);
      await binding.emit(0); // An older status can arrive after the new binding is active.
      expect(currentPage(container).querySelector("input[type=search]")).toBe(input);
      expect(currentPage(container).querySelector(".search-record")).toBeNull();
      expect(reads.mock.calls.map(([query]) => query)).toEqual(["seed exchange"]);
    } finally { late.resolve(oldResult); reads.mockRestore(); binding.restore(); await unmount(); }
  });

  test("a backend change discards open record navigation even when the new backend has the same record ID", async () => {
    const binding = await mockBindingStatus();
    const read = api.record;
    const late = deferred<Awaited<ReturnType<typeof read>>>();
    let waitForOldRead = false;
    const records = spyOn(api, "record").mockImplementation(id => waitForOldRead ? late.promise : read(id));
    const { container, unmount } = await mount();
    try {
      const origin = currentPage(container);
      await click(byText(origin, ".activity-button", "Settled the seed exchange"));
      const row = origin.querySelector(".record-row");
      const readCount = records.mock.calls.length;
      waitForOldRead = true;
      await click(row);
      expect(currentPage(container).querySelector(".record-page")).not.toBeNull();
      expect(records.mock.calls).toHaveLength(readCount + 1);
      const oldID = records.mock.calls.at(-1)![0];
      await openSettings(container);
      await binding.emit(1);
      waitForOldRead = false;
      await click(container.querySelector(".settings-back"));
      // Simulate an old correction reply that would otherwise cause a second lookup on the new backend.
      const original = await read(oldID);
      late.resolve({ ...original!, id: oldID, source: "manual.correction", corrects: "old-backend-original", title: "Old reply" });
      await settle();

      expect(currentPage(container).querySelector(".timeline")).not.toBeNull();
      expect(container.querySelector(".record-page")).toBeNull();
      expect(records.mock.calls).toHaveLength(readCount + 1);
      await click(byText(currentPage(container), ".activity-button", "Settled the seed exchange"));
      await click(currentPage(container).querySelector(".record-row"));
      expect(records.mock.calls.at(-1)?.[0]).toBe(oldID);
      expect(currentPage(container).querySelector(".record-page h2")?.textContent).toBe(original?.title);
    } finally { late.resolve(null); records.mockRestore(); binding.restore(); await unmount(); }
  });

  test("a reused project ID does not restore an old project route or accept its late context", async () => {
    const binding = await mockBindingStatus();
    const projectContext = api.projectContext;
    const late = deferred<Awaited<ReturnType<typeof projectContext>>>();
    let switching = false;
    const contexts = spyOn(api, "projectContext").mockImplementation(id => switching ? projectContext(id) : late.promise);
    const { container, unmount } = await mount();
    try {
      const project = () => byText(container, ".project-nav", "Seed Library");
      await click(project());
      const id = contexts.mock.calls[0][0];
      expect(currentPage(container).querySelector(".project-view")).not.toBeNull();
      await openSettings(container);
      await binding.emit(1);
      switching = true;
      await click(container.querySelector(".settings-back"));
      expect(currentPage(container).querySelector(".timeline")).not.toBeNull();
      expect(contexts.mock.calls.map(([projectId]) => projectId)).toEqual([id]);
      await click(project());
      expect(contexts.mock.calls.map(([projectId]) => projectId)).toEqual([id, id]);
      late.resolve([{ id: "old-task", title: "Old backend task" }]);
      await settle();
      expect(currentPage(container).querySelector(".project-task")?.textContent).toContain("Prepare the spring seed exchange");
      expect(currentPage(container).textContent).not.toContain("Old backend task");
    } finally { late.resolve([]); contexts.mockRestore(); binding.restore(); await unmount(); }
  });

  test("clearing the viewer cache discards detailed selection, expansions and saved scroll", async () => {
    const records = spyOn(api, "record");
    const space = spyOn(api, "localSpace").mockImplementation(async (kind, reclaim) => ({
      bytes: kind === "viewerCache" && !reclaim ? 512 : 0, freedBytes: reclaim ? 512 : 0, incomplete: false,
    }));
    const { container, unmount } = await mount();
    try {
      await openDetailed(container);
      await click(container.querySelector("[data-day-record]"));
      const origin = currentPage(container);
      expect(origin.querySelector(".history-inspector h2")).not.toBeNull();
      origin.scrollTop = 75;
      const readCount = records.mock.calls.length;
      await openSettings(container);
      await click(byText(container, ".settings-groups button", "General"));
      await click(byText(container, "button", "Free up space"));
      await click(byText(container, "button", "Clear cache"));
      expect(space.mock.calls).toContainEqual(["viewerCache", true]);
      await click(container.querySelector(".settings-back"));
      const fresh = currentPage(container);
      expect(fresh.querySelector(".timeline.is-detailed")).not.toBeNull();
      expect(Boolean(fresh.querySelector(".history-inspector"))).toBe(false);
      expect(fresh.querySelector(".history-segment-row[aria-expanded=true]")).toBeNull();
      expect(fresh.scrollTop).toBe(0);
      expect(records.mock.calls).toHaveLength(readCount);
    } finally { records.mockRestore(); space.mockRestore(); await unmount(); }
  });

  test("settings replace sidebar navigation and stop timeline polling until a fresh read", async () => {
    const day = api.day;
    const next = deferred<Awaited<ReturnType<typeof day>>>();
    let returning = false;
    const readDay = spyOn(api, "day").mockImplementation(date => returning ? next.promise : day(date));
    const { container, unmount } = await mount();
    try {
      const origin = currentPage(container);
      const activity = byText(origin, ".activity-button", "Settled the seed exchange");
      await click(activity);
      await click(byText(origin, ".background-records button", "more screen and browser"));
      origin.scrollTop = 75;
      await openSettings(container);
      expect(container.querySelectorAll("aside nav")).toHaveLength(1);
      expect(container.querySelector("aside .settings-groups")).not.toBeNull();
      expect(origin.hasAttribute("inert")).toBe(true);
      const callsBefore = readDay.mock.calls.length;
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(readDay.mock.calls).toHaveLength(callsBefore);

      returning = true;
      await click(container.querySelector(".settings-back"));
      expect(currentPage(container)).toBe(origin);
      // The page stays readable while it is read again.
      expect(byText(origin, ".activity-button", "Settled the seed exchange")?.getAttribute("aria-expanded")).toBe("true");
      expect(origin.scrollTop).toBe(75);
      next.resolve(await day(readDay.mock.calls.at(-1)![0]));
      await settle();
      expect(byText(origin, ".activity-button", "Settled the seed exchange")?.getAttribute("aria-expanded")).toBe("true");
      const background = origin.querySelector(".background-records button");
      expect(background?.getAttribute("aria-expanded")).toBe("true");
      await click(background);
      expect(background?.getAttribute("aria-expanded")).toBe("false");
    } finally { readDay.mockRestore(); await unmount(); }
  });

  test("changing the detailed day drops its selection even when the previous record still exists", async () => {
    const { container, unmount } = await mount();
    try {
      await openDetailed(container);
      await click(container.querySelector("[data-day-record]"));
      expect(currentPage(container).querySelector(".history-inspector h2")).not.toBeNull();
      await click(container.querySelector('button[aria-label="Previous day"]'));
      expect(currentPage(container).querySelector(".timeline.is-detailed")).not.toBeNull();
      expect(currentPage(container).querySelector(".history-inspector h2")).toBeNull();
      expect(currentPage(container).querySelector("[data-day-record][aria-current=true]")).toBeNull();
    } finally { await unmount(); }
  });

  test("settings round trip keeps a detailed record selection and restores the collapsed toolbar", async () => {
    const { container, unmount } = await mount();
    try {
      await openDetailed(container);
      await click(container.querySelector("[data-day-record]"));
      const title = currentPage(container).querySelector(".history-inspector h2")?.textContent;
      expect(title).toBeTruthy();
      await click(container.querySelector(".window-toolbar button"));
      await openSettings(container, ".window-toolbar .settings-entry");
      expect(container.querySelector(".settings-picker")).not.toBeNull();
      expect(container.querySelector("aside nav")).toBeNull();
      await click(container.querySelector(".window-toolbar .settings-back"));
      expect(container.querySelector('.shell[data-sidebar="collapsed"]')).not.toBeNull();
      const origin = currentPage(container);
      expect(origin.querySelector(".timeline.is-detailed")).not.toBeNull();
      expect(origin.querySelector(".history-inspector h2")?.textContent).toBe(title);
      expect(origin.querySelector("[data-day-record][aria-current=true]")).not.toBeNull();
    } finally { await unmount(); }
  });

  test("settings re-read search results and retire a deleted result without losing the search or expansion", async () => {
    const searchRecords = api.searchRecords;
    let removed = false;
    const reads = spyOn(api, "searchRecords").mockImplementation(async (query, cursor) => {
      const page = await searchRecords(query, cursor);
      return removed ? { ...page, records: [] } : page;
    });
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".navigation button", "Search"));
      const origin = currentPage(container);
      const input = origin.querySelector<HTMLInputElement>("input[type=search]")!;
      await enterText(input, "seed exchange");
      await settle(260);
      await click(byText(origin, ".activity-button", "Settled the seed exchange"));
      expect(origin.querySelector(".search-record")).not.toBeNull();
      await openSettings(container);
      removed = true;
      await click(container.querySelector(".settings-back"));
      expect(input.value).toBe("seed exchange");
      expect(byText(origin, ".activity-button", "Settled the seed exchange")?.getAttribute("aria-expanded")).toBe("true");
      expect(origin.querySelector(".search-record")).toBeNull();
    } finally { reads.mockRestore(); await unmount(); }
  });

  test("timeline record details have their own back step and preserve the expanded activity and reading position", async () => {
    const { container, unmount } = await mount();
    try {
      const activity = byText(container, ".activity-button", "Settled the seed exchange");
      await click(activity);
      await click(byText(container, ".background-records button", "more screen and browser"));
      const record = byText(container, ".record-row", "Seed exchange draft") as HTMLButtonElement;
      const origin = currentPage(container);
      origin.scrollTop = 75;
      record.focus();
      await click(record);

      const detail = currentPage(container);
      expect(detail === origin).toBe(false);
      expect(detail.querySelector("h2")?.textContent).toBe("Seed exchange draft");
      expect(detail.querySelector(".raw-body")?.textContent).toContain("Seeds · Check-in · Example");
      await click(byText(detail, "button", "Copy"));
      expect(await navigator.clipboard.readText()).toBe("Seeds\nCheck-in\nExample");

      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
      expect(currentPage(container) === origin).toBe(true);
      expect(origin.scrollTop).toBe(75);
      expect(activity?.getAttribute("aria-expanded")).toBe("true");
      expect(origin.querySelector(".background-records button")?.getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement === record).toBe(true);
    } finally { await unmount(); }
  });

  test("project facts read continuously and return to the open story", async () => {
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".project-nav", "Seed Library"));
      const origin = currentPage(container);
      const task = origin.querySelector(".project-task-button");
      expect(task?.getAttribute("aria-description")).toBe("Expand task history");
      await click(task);
      expect(task?.getAttribute("aria-description")).toBe("Collapse task history");
      const link = byText(origin, "button", "What AI remembers");
      await click(link);

      const facts = currentPage(container);
      expect(facts === origin).toBe(false);
      expect(facts.querySelector("h1")?.textContent).toBe("Prepare the spring seed exchange");
      expect(facts.querySelector(".task-project-tag")).toBeNull();
      expect(facts.querySelector(".task-detail-status")).toBeNull();
      expect(facts.querySelector(".task-detail-body")?.textContent).toContain("Organize the spring seed exchange at the library.");
      expect(facts.querySelector(".task-detail-body")?.textContent).toContain("The check-in form and packet labels are ready.");
      expect(facts.querySelector(".fact-row")?.textContent).toContain("sign go?");

      expect(facts.querySelector(".overview")?.textContent).toBe("The check-in form and seed packet labels are settled.");
      const evidenceLevel = byText(facts, "button", "Supporting records");
      await click(evidenceLevel);
      await click(byText(facts, ".evidence-row", "Seed exchange draft"));
      const supportingRecord = currentPage(container);
      expect(supportingRecord.querySelector("h2")?.textContent).toBe("Seed exchange draft");
      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
      expect(currentPage(container) === facts).toBe(true);
      expect(evidenceLevel?.getAttribute("aria-expanded")).toBe("true");
      await click(evidenceLevel);
      const evidence = facts.querySelector(".fact-actions button");
      await click(evidence);
      const record = facts.querySelector(".evidence-row");
      await click(record);
      const detail = currentPage(container);
      expect(detail.querySelector(".record-session")?.textContent).toContain("What should go on each seed packet?");
      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
      expect(currentPage(container) === facts).toBe(true);
      expect(evidence?.getAttribute("aria-expanded")).toBe("true");
      expect(facts.querySelector(".evidence-row") === record).toBe(true);
      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));

      expect(currentPage(container) === origin).toBe(true);
      expect(task?.getAttribute("aria-expanded")).toBe("true");
      expect(origin.querySelector(".story-updates .activity-button")).not.toBeNull();
      expect(byText(origin, "button", "What AI remembers") === link).toBe(true);
      await click(origin.querySelector(".story-updates .activity-button"));
      await click(origin.querySelector(".story-updates .record-row"));
      const storyRecord = currentPage(container);
      expect(storyRecord.querySelector(".record-session")?.textContent).toContain("What should go on each seed packet?");
      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
      expect(origin.querySelector(".story-updates .activity-button")?.getAttribute("aria-expanded")).toBe("true");
      origin.scrollTop = 40;
      await click(task);
      expect(origin.scrollTop).toBe(40);
      await click(task);
      expect(origin.scrollTop).toBe(40);
    } finally { await unmount(); }
  });

  test("the task header opens its linked project from the timeline", async () => {
    const { container, unmount } = await mount();
    try {
      const activity = byText(currentPage(container), ".activity-button", "Settled the seed exchange");
      await click(activity);
      await click(currentPage(container).querySelector(".record-row"));
      await click(byText(currentPage(container), "button", "Decisions and evidence"));
      await click(byText(currentPage(container), ".task-project-tag", "Seed Library"));

      expect(container.querySelector('.project-nav[aria-current="page"]')?.textContent).toBe("Seed Library");
      expect(currentPage(container).querySelector('.project-view[aria-label="Seed Library"]')).not.toBeNull();
      expect(container.querySelector('.window-toolbar button[aria-label="Back"]')).toBeNull();
    } finally { await unmount(); }
  });

  test("the decided row waits for a live history match and withdraws expanded wording on recheck", async () => {
    const load = api.taskDetail;
    const detail = spyOn(api, "taskDetail").mockImplementation(async id => ({
      ...await load(id),
      facts: [
        { id: "current", kind: "decision", text: "Pilot v1 will include three gardens.", evidence: ["now"], origin: "llm" },
        { id: "independent", kind: "decision", text: "Pilot v2 will include ten gardens.", evidence: ["elsewhere"], origin: "llm" },
      ],
    }));
    const checked = deferred<string[]>();
    const available = spyOn(api, "decisionHistoryLinks").mockReturnValue(checked.promise);
    const oldTime = "2026-11-23T09:00:00Z", newTime = "2026-11-26T09:00:00Z";
    const history = spyOn(api, "decisionHistory").mockResolvedValue({
      previous: { text: "Pilot v1 was going to include ten gardens.", at: oldTime, evidence: [
        { kind: "proposal", text: "Let's start Pilot v1 with ten gardens." },
        { kind: "confirmation", text: "Agreed." },
      ] },
      current: { at: newTime, evidence: [{ kind: "record", id: "now", text: "Make it three gardens.", next_offset: 19 }] },
    });
    const more = spyOn(api, "decisionHistoryOriginal").mockResolvedValue({
      id: "now", text: "\nThat's what we can cover.", next_offset: null,
    });
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".project-nav", "Seed Library"));
      const project = currentPage(container);
      await click(project.querySelector(".project-task-button"));
      await click(byText(project, "button", "What AI remembers"));
      const page = currentPage(container);
      expect(page.querySelector(".decision-history")).toBeNull();
      expect(history).not.toHaveBeenCalled();
      await act(async () => checked.resolve(["current"]));

      const row = byText(page, ".fact-row", "Pilot v1 will include three gardens.");
      expect(page.querySelectorAll(".decision-history")).toHaveLength(1);
      expect(row?.querySelector("blockquote")).toBeNull();
      await click(byText(row!, "button", "Previous decision"));
      expect(history.mock.calls.map(args => args[1])).toEqual(["current"]);
      expect([...row!.querySelectorAll("time")].map(time => time.dateTime)).toEqual([oldTime, newTime]);
      expect([...row!.querySelectorAll("blockquote")].map(quote => quote.textContent)).toEqual([
        "Let's start Pilot v1 with ten gardens.", "Agreed.", "Make it three gardens.",
      ]);
      expect(row!.textContent).toContain("Supporting record");
      expect(row!.textContent).not.toContain("Reason for the change");
      await click(byText(row!, "button", "Read more"));
      expect(more.mock.calls.map(args => args.slice(1))).toEqual([["current", "now", 19]]);
      expect(row!.textContent).toContain("That's what we can cover.");

      history.mockRejectedValue(new Error("withdrawn"));
      available.mockResolvedValue([]);
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(row!.querySelector(".decision-history")).toBeNull();
      expect(row!.textContent).not.toContain("Agreed.");
    } finally {
      checked.resolve([]);
      await unmount();
      detail.mockRestore(); available.mockRestore(); history.mockRestore(); more.mockRestore();
    }
  });

  test("the task header shows status without a project when the linked project is absent from the list", async () => {
    const load = api.taskDetail;
    const taskDetail = spyOn(api, "taskDetail").mockImplementation(async id => ({
      ...await load(id), project_id: "unknown-project", status: "paused",
    }));
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".project-nav", "Seed Library"));
      const project = currentPage(container);
      await click(project.querySelector(".project-task-button"));
      await click(byText(project, "button", "What AI remembers"));

      expect(currentPage(container).querySelector(".task-project-tag")).toBeNull();
      expect(currentPage(container).querySelector(".task-detail-status")?.textContent).toBe("Paused");
    } finally {
      await unmount();
      taskDetail.mockRestore();
    }
  });

  test("search activity details return to the same query and open result", async () => {
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".navigation button", "Search"));
      const origin = currentPage(container);
      const input = origin.querySelector<HTMLInputElement>("input[type=search]")!;
      await enterText(input, "seed exchange");
      await settle(260);
      const result = byText(origin, ".activity-button", "Settled the seed exchange");
      await click(result);
      // The session's title is its first question, which the turns below already show. The line only names the tool.
      await click(byText(origin, ".record-row", "Codex"));

      const detail = currentPage(container);
      expect(detail === origin).toBe(false);
      expect(detail.querySelector(".record-session")?.textContent).toContain("What should go on each seed packet?");
      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
      expect(currentPage(container) === origin).toBe(true);
      expect(input.value).toBe("seed exchange");
      expect(result?.getAttribute("aria-expanded")).toBe("true");
    } finally { await unmount(); }
  });

  test("a second search hit gets its own original, note date and way back to the input", async () => {
    const date = "2026-02-02";
    const rows = ["first", "second"].map((id, i) => ({
      id, title: `Garden ${id}`, source: "manual.note", t_start: `${date}T0${i + 7}:00:00`, body: `Garden map ${id}`,
    }));
    const search = spyOn(api, "searchRecords").mockResolvedValue({ records: rows, next_cursor: null });
    const location = spyOn(api, "timelineLocation").mockResolvedValue({ date, segment_id: null });
    const records = spyOn(api, "dayRecords").mockResolvedValue(rows);
    const record = spyOn(api, "record").mockImplementation(async id => rows.find(row => row.id === id) ?? null);
    const { container, unmount } = await mount();
    const shortcut = (code: string, shiftKey = false) => act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { code, ctrlKey: true, shiftKey, cancelable: true }));
    });
    try {
      await shortcut("KeyF");
      const input = currentPage(container).querySelector<HTMLInputElement>("input[type=search]")!;
      await enterText(input, "Garden");
      await settle(260);
      const hit = async (id: string) => {
        await click(byText(container, ".search-record", `Garden ${id}`));
        // The detailed day is a separate chunk on a cold search.
        await waitForPage(container, ".reader-layer:not([inert]) .raw-body");
      };
      await hit("first");
      expect(currentPage(container).querySelector(".raw-body")?.textContent).toBe("Garden map first");
      expect(container.querySelectorAll('.window-toolbar button[title*="Ctrl+["]')).toHaveLength(1);
      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
      expect(input.value).toBe("Garden");
      await hit("first");
      await shortcut("BracketLeft");
      expect(currentPage(container).querySelector("input[type=search]")).toBe(input);
      await hit("first");
      await click(container.querySelector('.window-toolbar [aria-label="More"]'));
      await click(byText(document, ".menu-item", "Show day in Simple view"));
      expect(currentPage(container).querySelector(".date-button")?.getAttribute("aria-label")).toContain("February 2, 2026");
      expect(currentPage(container).querySelector(".timeline.is-detailed")).toBeNull();
      await shortcut("KeyF");
      await hit("second");
      expect(currentPage(container).querySelector(".raw-body")?.textContent).toBe("Garden map second");
      await click(container.querySelector('.window-toolbar [aria-label="More"]'));
      expect(byText(document, ".menu-item", "Add note…")).toBeDefined();
      await click(container.querySelector('.window-toolbar [aria-label="More"]'));
      await shortcut("KeyF");
      expect(document.activeElement === input).toBe(true);
      await hit("first");
      await shortcut("KeyS", true);
      await click(container.querySelector('.window-toolbar button[aria-label="Search"]'));
      expect(document.activeElement === input).toBe(true);
      await hit("second");
      await shortcut("KeyN");
      expect(container.querySelector(".note-date")?.textContent).toContain("Feb");
      expect(container.querySelector(".note-date")?.textContent).toContain("2");
    } finally {
      await unmount();
      search.mockRestore(); location.mockRestore(); records.mockRestore(); record.mockRestore();
    }
  });

  test("a search original locates its own decision past the first five and opens later records only on request", async () => {
    const index = decisions.task as TaskEvidence;
    const first = index.facts!.find(fact => fact.id === "final")!;
    const others = Array.from({ length: 5 }, (_, i) => ({ ...first, id: "other-" + i, text: "Layout " + i, evidence: ["map"] }));
    const rows = decisions.task.records.map(row => ({ ...row, body: row.title + "种子袋" }));
    const search = spyOn(api, "searchRecords").mockResolvedValue({ records: rows.filter(row => ["draft", "change"].includes(row.id)), next_cursor: null });
    const location = spyOn(api, "timelineLocation").mockImplementation(async id => ({
      date: toDayKey(new Date(rows.find(row => row.id === id)!.t_start)), segment_id: null, thread_id: index.id,
    }));
    const day = spyOn(api, "dayRecords").mockResolvedValue(rows);
    const record = spyOn(api, "record").mockImplementation(async id => rows.find(row => row.id === id) ?? null);
    const detail = spyOn(api, "taskDetail").mockResolvedValue({ ...index, facts: [first, ...others] });
    const evidence = spyOn(api, "taskEvidence").mockResolvedValue(index);
    const links = spyOn(api, "decisionHistoryLinks").mockResolvedValue([first.id]);
    const history = spyOn(api, "decisionHistory").mockResolvedValue(decisions.history as DecisionHistory);
    const scroll = spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const { container, unmount } = await mount();
    const back = () => click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
    try {
      await click(byText(container, ".navigation button", "Search"));
      const origin = currentPage(container);
      await enterText(origin.querySelector<HTMLInputElement>("input[type=search]")!, "种子袋");
      await settle(265);
      for (const previous of [false, true]) {
        await click(byText(origin, ".search-record", previous ? "500" : "300"));
        const inspector = currentPage(container);
        expect(inspector.querySelector(".raw-body")?.textContent).toContain(previous ? "500" : "300");
        scroll.mockClear();
        await click(byText(inspector, ".record-task-links button", "Decisions and evidence"));
        const page = currentPage(container), row = byText(page, ".fact-row", first.text)!;
        expect(scroll).toHaveBeenCalled();
        expect(row.querySelector(".fact-actions .link")?.getAttribute("aria-expanded")).toBe("true");
        expect(row.querySelector(".decision-history button")?.getAttribute("aria-expanded")).toBe(String(previous));
        expect(page.querySelectorAll(".task-evidence")).toHaveLength(1);
        expect(row.querySelectorAll(".evidence-row")).toHaveLength(4);
        expect(row.textContent).not.toContain("100");
        expect(row.textContent).not.toContain("Done");
        if (previous) expect(row.querySelector("blockquote")?.textContent).toContain("500");
        else expect(history).not.toHaveBeenCalled();
        await click(byText(row, ".task-evidence button", "Show 1 more record"));
        const receipt = byText(row, ".evidence-row", "100")!;
        expect(row.querySelectorAll(".evidence-row")).toHaveLength(5);
        expect(row.textContent).not.toContain("同一时刻");
        expect(row.textContent).not.toContain("没有可靠时刻");
        await click(receipt);
        expect(currentPage(container).querySelector(".raw-body")?.textContent).toContain("只签收了 100 个");
        await back();
        expect(currentPage(container)).toBe(page);
        expect(page.querySelector(".task-evidence")?.textContent).toContain("只签收了 100 个");
        if (previous) {
          evidence.mockRejectedValue(new RequestError(403));
          links.mockResolvedValue([]);
          await act(async () => { window.dispatchEvent(new Event("focus")); });
          expect(page.querySelector(".task-evidence")).toBeNull();
          expect(page.textContent).not.toContain("只签收了");
          expect(page.textContent).not.toContain("500");
        } else {
          await click(byText(page, ".task-evidence button", "Collapse"));
          expect(page.textContent).not.toContain("只签收了");
        }
        await back();
        expect(currentPage(container)).toBe(inspector);
        await back();
        expect(currentPage(container)).toBe(origin);
      }
      expect(history).toHaveBeenCalledWith(index.id, first.id);
    } finally {
      await unmount();
      for (const spy of [search, location, day, record, detail, evidence, links, history, scroll]) spy.mockRestore();
    }
  });

  test("a search hit on a republished copy opens the original activity in the local timeline", async () => {
    const previousZone = process.env.TZ;
    process.env.TZ = "Asia/Tokyo";
    const today = toDayKey();
    const yesterday = shiftDay(today, -1);
    const old: TimelineItem = {
      id: "swap-labels", title: "Old label plan", t_start: yesterday + "T23:30:00+08:00",
      t_end: yesterday + "T23:30:00+08:00", sources: ["codex.session"], active_seconds: 0, record_ids: ["labels"],
    };
    const current = { ...old, title: "New label plan", t_start: today + "T00:30:00+09:00" };
    const search = spyOn(api, "timeline").mockResolvedValue({
      days: [{ date: today, items: [current] }], next_cursor: null,
    });
    const days = spyOn(api, "day").mockImplementation(async date => ({
      date, day_start: date + "T00:00:00+09:00", day_end: shiftDay(date, 1) + "T00:00:00+09:00",
      detail: { items: date === today ? [current] : date === yesterday ? [old] : [] },
    }));
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".navigation button", "Search"));
      await enterText(container.querySelector<HTMLInputElement>("input[type=search]")!, current.title);
      await settle(260);
      await click(byText(container, ".activity-button", current.title));
      await click(byText(container, ".activity-actions button", "Go to timeline"));
      const activity = byText(container, ".timeline .activity-button", old.title);
      expect(activity?.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelectorAll(".timeline .activity")).toHaveLength(1);
    } finally {
      await unmount();
      search.mockRestore();
      days.mockRestore();
      if (previousZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousZone;
    }
  });

  test("a search result opens the exact correction and scrolls to the separated body hit past line 40", async () => {
    const example = searchExamples[0];
    const t_start = "2026-02-02T09:00:00";
    const original: HistoryRecord = { id: "garden-note", title: "Garden note", source: "manual.note", t_start, body: "First draft." };
    const earlier = { ...original, id: "earlier-garden-note", corrects: original.id, source: "manual.correction",
      t_start: "2026-02-02T09:30:00", body: "·\n".repeat(45) + example.body };
    const latest = { ...earlier, id: "latest-garden-note", t_start: "2026-02-02T10:00:00", body: "Maple and Violet moved to a separate folder." };
    const search = spyOn(api, "searchRecords").mockResolvedValue({
      records: [{ ...earlier, body: undefined, search_snippet: example.snippet ?? undefined }], next_cursor: null,
    });
    const location = spyOn(api, "timelineLocation").mockResolvedValue({ date: "2026-02-02", segment_id: null });
    const record = spyOn(api, "record").mockResolvedValue({ ...original, corrections: [earlier, latest] });
    const day = spyOn(api, "dayRecords").mockResolvedValue([original]);
    const scrolled: Element[] = [];
    const scroll = spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { scrolled.push(this); });
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".navigation button", "Search"));
      await enterText(container.querySelector<HTMLInputElement>("input[type=search]")!, example.query);
      await settle(260);
      const result = container.querySelector(".search-record");
      expect(result?.querySelector("mark")?.textContent).toBe(example.snippet?.match);
      await click(result);
      expect(location).toHaveBeenCalledWith(earlier.id);
      expect(record).toHaveBeenCalledWith(original.id);
      const hit = container.querySelector(".raw-body mark");
      expect(hit?.textContent).toBe(example.rawMatch!);
      expect(hit?.parentElement?.textContent).toBe(earlier.body);
      expect(hit?.parentElement?.classList.contains("clipped")).toBe(false);
      expect(scrolled).toContain(hit!);

      await click(container.querySelector('button[aria-label="Hide details"]'));
      await click(container.querySelector("[data-day-record]"));
      expect(container.querySelector(".raw-body.clipped")?.textContent).toBe(latest.body);
      expect(container.querySelector(".raw-body mark")).toBeNull();
      expect(container.textContent).not.toContain(example.body);
    } finally {
      await unmount();
      for (const spy of [search, location, record, day, scroll]) spy.mockRestore();
    }
  });


  test("an open project original is withdrawn when the next live read loses access", async () => {
    const row = { id: "garden-packet", source: "manual.note", t_start: "2026-02-02T12:00:00Z" };
    const body = "Deliver the new seed trays on Tuesday.";
    let accessible = true;
    const list = spyOn(api, "projectEvidence").mockImplementation(async () => accessible ? [row] : []);
    const detail = spyOn(api, "projectEvidenceRecord").mockImplementation(async () =>
      accessible ? { ...row, title: "Seed tray delivery", body } : null);
    const task = spyOn(api, "timelineLocation").mockResolvedValue({ date: "2026-02-02", segment_id: null, thread_id: "seed-delivery" });
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".project-nav", "Seed Library"));
      const heading = byText(currentPage(container), "h2", "Newer original records");
      await click(heading?.parentElement?.querySelector("button"));
      const reader = currentPage(container);
      expect(detail).toHaveBeenCalledWith("seed-library", row.id);
      expect(reader.querySelector(".raw-body")?.textContent).toBe(body);
      expect(task).toHaveBeenCalledWith(row.id);
      expect(reader.querySelector(".record-task-links")?.textContent).toContain("Task history");
      expect(reader.querySelector(".record-task-links")?.textContent).toContain("Decisions and evidence");

      accessible = false;
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      await settle();
      expect(reader.textContent).toContain("Original records are unavailable");
      expect(reader.textContent).not.toContain(body);
      expect(reader.querySelector(".record-task-links")).toBeNull();
      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
      expect(currentPage(container).textContent).not.toContain("Newer original records");
    } finally {
      await unmount();
      detail.mockRestore();
      task.mockRestore();
      list.mockRestore();
    }
  });

  test("returning from task history and settings keeps the loaded earlier project days", async () => {
    const timeline = api.timeline;
    const paged = spyOn(api, "timeline").mockImplementation(async (filter, cursor) => {
      const page = await timeline(filter, cursor);
      if (!("project_id" in filter) || cursor) return page;
      return { days: page.days.slice(0, 1), next_cursor: page.days[0].date };
    });
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".project-nav", "Seed Library"));
      const project = currentPage(container);
      await click(byText(project, "button", "Load earlier days"));
      const dates = () => project.querySelectorAll(".project-section > .grouped-activities");
      expect(dates()).toHaveLength(2);
      const activity = byText(dates()[1], ".activity-button", "Settled the seed exchange");
      await click(activity);
      project.scrollTop = 190;
      await click(byText(dates()[1], "button", "Task history"));
      const story = currentPage(container);
      expect(story.querySelector("h1")?.textContent).toBe("Prepare the spring seed exchange");
      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
      expect(currentPage(container) === project).toBe(true);
      expect(dates()).toHaveLength(2);
      expect(project.scrollTop).toBe(190);
      expect(activity?.getAttribute("aria-expanded")).toBe("true");
      const callsBefore = paged.mock.calls.length;
      await openSettings(container);
      await click(container.querySelector(".settings-back"));
      expect(paged.mock.calls.slice(callsBefore).filter(([filter]) => "project_id" in filter)).toHaveLength(2);
      expect(dates()).toHaveLength(2);
      expect(project.scrollTop).toBe(190);
      expect(byText(dates()[1], ".activity-button", "Settled the seed exchange")?.getAttribute("aria-expanded")).toBe("true");
    } finally {
      await unmount();
      paged.mockRestore();
    }
  });

  test("deleting an individual record returns and withdraws the activity summary that cited it", async () => {
    const { container, unmount } = await mount();
    try {
      const activity = byText(container, ".activity-button", "Settled the seed exchange");
      await click(activity);
      const origin = currentPage(container);
      await click(origin.querySelector(".background-records button"));
      await click(byText(origin, ".record-row", "Seed exchange draft"));
      const detail = currentPage(container);
      expect(detail.querySelector("h2")?.textContent).toBe("Seed exchange draft");
      await click(detail.querySelector('button[aria-label="More"]'));
      await click(byText(document, "[role=menuitem]", "Delete…"));
      const dialog = detail.querySelector('dialog[aria-label="Delete this record?"]');
      await click(byText(dialog!, "button", "Delete"));

      expect(currentPage(container) === origin).toBe(true);
      expect(byText(origin, ".activity-button", "Settled the seed exchange")).toBeUndefined();
      expect(await api.record("today-screen")).toBeNull();
      expect((await api.record("today-seed"))?.body).toContain("What should go on each seed packet?");
    } finally { await unmount(); }
  });

  test("supporting records can open citations from a projected task", async () => {
    const evidence = spyOn(api, "taskEvidence").mockImplementation(id => api.taskDetail(id));
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".project-nav", "Seed Library"));
      const project = currentPage(container);
      await click(project.querySelector(".project-task-button"));
      await click(byText(project, "button", "What AI remembers"));
      const task = currentPage(container);
      await click(byText(task, "button", "Supporting records"));
      await click(task.querySelector(".task-evidence .evidence-row"));
      expect(currentPage(container).querySelector(".record-session")?.textContent).toContain("What should go on each seed packet?");
    } finally {
      await unmount();
      evidence.mockRestore();
    }
  });

  test("the project stays visible during a refresh and leaves when the refreshed list omits it", async () => {
    const original = api.projects;
    const refreshed = deferred<Awaited<ReturnType<typeof original>>>();
    let readingAgain = false;
    const projects = spyOn(api, "projects").mockImplementation(() => readingAgain ? refreshed.promise : original());
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".project-nav", "Seed Library"));
      const page = currentPage(container);
      readingAgain = true;
      await act(async () => window.dispatchEvent(new Event("focus")));
      expect(currentPage(container)).toBe(page);
      expect(page.querySelector(".project-task-button")).not.toBeNull();
      await act(async () => refreshed.resolve([]));
      expect(currentPage(container)).toBe(page);
      await settle(3_100);
      expect(currentPage(container).querySelector(".project-view")).toBeNull();
      expect(container.querySelector('.nav-row[aria-current="page"]')?.textContent).toContain("Timeline");
    } finally {
      refreshed.resolve([]);
      await unmount();
      projects.mockRestore();
    }
  });

  test("the project toolbar asks once before moving and sends one request", async () => {
    const result = deferred<Awaited<ReturnType<typeof api.mergeProject>>>();
    const merge = spyOn(api, "mergeProject").mockReturnValue(result.promise);
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".project-nav", "Seed Library"));
      await click(container.querySelector('.window-toolbar [aria-label="More"]'));
      await click(byText(document, "[role=menuitem]", "Move into another project"));
      const select = container.querySelector("dialog select")!;
      await act(async () => {
        select.value = select.options[1].value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await click(byText(container, "dialog button", "Continue"));
      expect(merge).not.toHaveBeenCalled();
      expect(container.querySelector("dialog p")?.textContent).toContain("will disappear from the project list");
      const form = container.querySelector("dialog form")!;
      await act(async () => {
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(merge.mock.calls).toEqual([["seed-library", select.value]]);
      await act(async () => result.resolve({ id: select.value, name: "Ceramics" }));
      expect(container.querySelector("dialog")).toBeNull();
    } finally {
      await unmount();
      merge.mockRestore();
    }
  });

  test("the Hub task-list adapter sends project and status filters", async () => {
    const listed = await api.threads({ project: "seed-library", status: "active" });
    expect(listed.threads.map(task => task.id)).toContain("seed-exchange");
  });

  test("a fact can be corrected and its replacement removed from the task", async () => {
    const { container, unmount } = await mount();
    try {
      await click(byText(container, ".project-nav", "Seed Library"));
      const project = currentPage(container);
      await click(project.querySelector(".project-task-button"));
      await click(byText(project, "button", "What AI remembers"));
      const facts = currentPage(container);
      const original = byText(facts, ".fact-row", "Put a completed example at the check-in table.");
      await click(byText(original!, "button", "This is wrong"));
      await enterText(facts.querySelector("dialog textarea")!, "Put two completed examples at the check-in table.");
      await click(byText(facts, "dialog button", "Correct"));
      expect(facts.querySelector("dialog")).toBeNull();
      expect(byText(facts, ".fact-row", "Put two completed examples at the check-in table.")).toBeDefined();
      expect(byText(facts, ".fact-row", "Put a completed example at the check-in table.")).toBeUndefined();
      const replacement = byText(facts, ".fact-row", "Put two completed examples at the check-in table.");
      await click(byText(replacement!, "button", "Doesn't belong here"));
      expect(facts.querySelector("dialog p")?.textContent).toContain("1 supporting record");
      await click(byText(facts, "dialog button", "Remove"));
      expect(byText(facts, ".fact-row", "Put two completed examples at the check-in table.")).toBeUndefined();

      await click(container.querySelector('.window-toolbar button[aria-label="Back"]'));
      expect(currentPage(container) === project).toBe(true);
      expect(project.querySelector(".project-task-button")?.getAttribute("aria-expanded")).toBe("true");
    } finally { await unmount(); }
  });
}
