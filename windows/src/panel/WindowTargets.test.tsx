import { afterEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { byText, click, deferred, render, settle, waitForPage } from "../testing";
import { ReaderState } from "../ReaderState";
import type { StatusSnapshot } from "../backendTypes";
import type { WindowTarget } from "./target";
import { localDay, shiftDay, toDayKey } from "../dates";

const global = globalThis as typeof globalThis & { isTauri?: boolean };
global.isTauri = true;
const { default: App } = await import("../App");
const { default: PanelApp } = await import("./PanelApp");
const { mockCommand } = await import("../mock");
const { frontPage } = await import("../settings/testing");
const { SegmentCutProvider } = await import("../segment-delete/SegmentCutSheet");
const { setResourceWindowVisible, useResource } = await import("../useResource");
const { api } = await import("../api");
const { noteDiagnosticButton } = await import("../report/actions");

function readerCommand(command: string, args: unknown) {
  if (["take_window_target", "take_agent_link", "set_reader_title"].includes(command)) return null;
  return mockCommand(command, args);
}

afterEach(() => clearMocks());

test("first-run restore can diagnose and retry startup without starting capture or losing the chosen backup", async () => {
  const original = mockCommand("get_status", {}) as StatusSnapshot;
  const message = "The background service couldn't open the database.";
  let snapshot: StatusSnapshot = { ...original, paused: true, initialHistoryChoice: true, hub: { state: "failed", message } };
  const calls: string[] = [];
  let attempts = 0;
  const change = (hub: StatusSnapshot["hub"]) => act(async () => {
    snapshot = { ...snapshot, hub };
    await emit("status-changed", snapshot);
  });
  mockIPC((command, args) => {
    switch (command) {
      case "get_status": return snapshot;
      case "settings_pick_backup_destination": return "C:\\Example\\Backup";
      case "settings_list_backup_points": return [{ id: "sample", created_at: "2026-02-10T13:12:00Z", sealed: true }];
      case "open_logs_folder": calls.push("logs"); return;
      case "prepare_backend_again":
        calls.push("retry");
        if (++attempts === 1) throw "fixture_command_error";
        return;
      case "settings_restore_local_backup": calls.push("restore"); return { database: { records: 3 } };
      case "settings_finish_initial_history_choice": calls.push("start"); return original;
      case "set_recording_pause": calls.push("pause change"); return snapshot;
      default: return readerCommand(command, args);
    }
  }, { shouldMockEvents: true });
  const view = await render(<App />);
  const button = (text: string) => byText(view.container, "dialog button", text) as HTMLButtonElement;
  const choose = async () => {
    await click(button("Restore from backup…"));
    await click(byText(view.container, '[role="menuitem"]', "Choose backup folder…"));
    const key = view.container.querySelector<HTMLInputElement>('input[aria-label="Paste key"]')!;
    expect(key.value).toBe("");
    await act(async () => {
      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(paste, "clipboardData", { value: { getData: () => "sample-key" } });
      key.dispatchEvent(paste);
    });
    return key;
  };
  try {
    await choose();
    expect(view.container.querySelector('dialog [role="alert"]')?.textContent).toContain(message);
    expect(view.container.textContent).not.toContain("Preparing the background service");
    expect(button("Start without restoring")).toBeUndefined();
    expect(view.container.querySelector("dialog")?.getAttribute("closedby")).toBe("none");
    await click(button("Open log folder"));
    await click(button("Back to welcome"));
    expect(view.container.querySelector(".restore-welcome[open]")).toBeTruthy();
    expect(calls).toEqual(["logs"]);
    const key = await choose();
    await click(button("Prepare again"));
    expect(view.container.textContent).toContain("Try again");
    expect(view.container.textContent).not.toContain("fixture_command_error");
    await click(button("Prepare again"));
    expect(calls).toEqual(["logs", "retry", "retry"]);
    await change({ state: "starting" });
    expect(view.container.textContent).toContain("Preparing the background service");
    expect(button("Restore").disabled).toBe(true);
    expect(button("Start without restoring").disabled).toBe(true);
    await change({ state: "running" });
    expect(view.container.textContent).not.toContain(message);
    expect(key.isConnected && key.value).toBe("sample-key");
    expect(button("Restore").disabled).toBe(false);
    expect(button("Start without restoring").disabled).toBe(false);
    await click(button("Restore"));
    expect(view.container.textContent).toContain("Restored 3 records.");
    expect(calls).toEqual(["logs", "retry", "retry", "restore"]);
    await click(button("Start recording"));
    expect(calls.at(-1)).toBe("start");
    expect(view.container.querySelector(".welcome-surface")).toBeNull();
  } finally { await view.unmount(); }
});

test("a live demotion explains view access in AI and on the remote service, even while directly connected", async () => {
  localStorage.clear();
  const original = mockCommand("get_status", {}) as StatusSnapshot;
  const remote = { ...original.remote!, mode: "remote" as const, generation: 3, role: "admin",
    hub_name: "Study PC", channel: { kind: "direct" as const, origin: "https://fixture.invalid" } };
  let snapshot = { ...original, remote };
  mockIPC((command, args) => command === "get_status" ? snapshot : readerCommand(command, args), { shouldMockEvents: true });
  const view = await render(<App />);
  const page = () => frontPage(view.container);
  const button = (text: string) => byText(page(), "button", text) as HTMLButtonElement;
  const changeRole = (role: string) => act(async () => {
    snapshot = { ...original, remote: { ...remote, role } };
    await emit("status-changed", snapshot);
  });
  try {
    await click(view.container.querySelector('button[aria-label="Settings"]'));
    await click(byText(view.container, ".settings-groups button", "AI"));
    expect(button("Change service…")).toBeDefined();
    await changeRole("view");
    expect(page().textContent?.match(/view access only/g)).toHaveLength(1);
    expect(page().textContent).not.toContain("Connect directly");
    expect(button("Change service…")).toBeUndefined();
    await click(button("Open Background service"));
    expect(page().textContent).toContain("Direct connection");
    expect(page().textContent).toContain("new management invite");
    expect(page().textContent).not.toContain("Connect directly");
    expect(button("Set up models").disabled).toBe(true);
    await changeRole("admin");
    expect(button("Set up models").disabled).toBe(false);
    expect(page().textContent).not.toContain("new management invite");
    await click(button("Set up models"));
    expect(button("Test connection")).toBeDefined();
    await changeRole("view");
    expect(button("Test connection")).toBeUndefined();
    expect(page().textContent).toContain("view access only");
    expect(page().textContent).not.toContain("Connect directly");
  } finally { await view.unmount(); }
});

test("the reader and the tray both lead to re-pairing when the remote rejects this computer", async () => {
  const original = mockCommand("get_status", {}) as StatusSnapshot;
  const revoked = { ...original, hub: { state: "failed", message: "Fixture authentication failed" },
    remote: { ...original.remote, mode: "remote", role: "admin", generation: 3, frozen: true,
      retained: [], channel: { kind: "offline" } } };
  let fromTray = false;
  mockIPC((command, args) => {
    if (command === "get_status") return revoked;
    if (command === "take_window_target" && fromTray) return { page: "backend" };
    return readerCommand(command, args);
  }, { shouldMockEvents: true });
  for (fromTray of [false, true]) {
    const view = await render(<App />);
    try {
      await settle();
      if (!fromTray) {
        expect(view.container.textContent).toContain("This computer’s pairing is no longer valid");
        await click(byText(view.container, "button", "Open Background service"));
      }
      await click(byText(view.container, "button", "Pair again"));
      expect(view.container.querySelector("input[type=password]")).toBeTruthy();
    } finally { await view.unmount(); }
  }
});

test("an unavailable backend fills both panel sections with the failure and its reason", async () => {
  mockIPC((command, args) => command === "get_status"
    ? { ...mockCommand(command, args) as StatusSnapshot, hub: { state: "failed", message: "Fixture backend stopped" } }
    : mockCommand(command, args), { shouldMockEvents: true });
  const view = await render(<PanelApp />);
  try {
    expect(view.container.querySelector(".panel-skeleton")).toBeNull();
    expect(byText(view.container, ".panel-current small", "Couldn't load current activity.")?.getAttribute("title")).toBe("Fixture backend stopped");
    expect(byText(view.container, ".panel-problem", "Couldn't load recent records")?.getAttribute("title")).toBe("Fixture backend stopped");
  } finally {
    await view.unmount();
  }
});

test("the panel confirms deletion only after cached records are off the screen", async () => {
  const now = Date.now();
  let data: object | null = {
    day: toDayKey(), now, timeline: null, reads: 0, pending: 0,
    recent: [{ id: "fixture-map", title: "Draw a map", source: "manual.note", t_start: new Date(now - 300_000).toISOString() }],
  };
  mockIPC((command, args) => {
    if (command === "panel_cached_reads") return { epoch: 1, data };
    if (command === "hub_request") return new Promise(() => {});
    if (command === "panel_audio_level") return 0;
    if (command === "panel_fit") return null;
    return mockCommand(command, args);
  }, { shouldMockEvents: true });
  const view = await render(<PanelApp />);
  const confirmations: string[] = [];
  const stop = await listen<string>("segment-cut-withdrawn", ({ payload }) => {
    expect(byText(view.container, ".panel-recent button", "Draw a map")).toBeUndefined();
    confirmations.push(payload);
  });
  try {
    expect(byText(view.container, ".panel-recent button", "Draw a map")).toBeDefined();
    data = null;
    await act(async () => emit("panel-cache-invalidated", { ticket: "fixture-withdrawal" }));
    expect(byText(view.container, ".panel-recent button", "Draw a map")).toBeUndefined();
    expect(view.container.querySelector(".panel-skeleton")).not.toBeNull();
    expect(confirmations).toEqual(["fixture-withdrawal"]);
  } finally {
    stop();
    await view.unmount();
  }
});

test("the reader confirms deletion only after old content is off the screen", async () => {
  mockIPC(() => undefined, { shouldMockEvents: true });
  let kept = true;
  const read = () => kept ? Promise.resolve("Draw a map") : new Promise<string>(() => {});
  function Reader() {
    const { data } = useResource("fixture", read);
    return <div>{data}</div>;
  }
  const view = await render(
    <SegmentCutProvider allowed={false} generation={0} lang="en" refresh={() => {}}>
      <Reader />
    </SegmentCutProvider>,
  );
  const confirmations: string[] = [];
  const stop = await listen<string>("segment-cut-withdrawn", ({ payload }) => {
    expect(view.container.textContent).not.toContain("Draw a map");
    confirmations.push(payload);
  });
  try {
    expect(view.container.textContent).toContain("Draw a map");
    kept = false;
    await act(async () => emit("segment-cut-withdraw", { all: true, roots: [], origins: [], ticket: "fixture-reader" }));
    expect(confirmations).toEqual(["fixture-reader"]);
  } finally {
    stop();
    await view.unmount();
  }
});

test("tray actions open the selected date, check updates twice in General and close only the reader", async () => {
  let target: WindowTarget | null = null;
  let checks = 0, closes = 0, statusReads = 0;
  mockIPC((command, args) => {
    if (command === "take_window_target") {
      const next = target;
      target = null;
      return next;
    }
    if (command === "take_agent_link" || command === "panel_fit" || command === "set_reader_title") return null;
    if (command === "reads_shown") return null;
    if (command === "check_update") { checks++; return mockCommand(command, args); }
    if (command === "close_reader_window") { closes++; return null; }
    if (command === "get_status") statusReads++;
    return mockCommand(command, args);
  }, { shouldMockEvents: true });
  const view = await render(<App />);
  const open = async (next: WindowTarget) => {
    target = next;
    await act(async () => emit("window-target"));
    await settle();
  };
  try {
    const today = toDayKey();
    const date = shiftDay(today, -1);
    await open({ page: "record", id: "fixture-record", date });
    await waitForPage(view.container, ".timeline .detailed-day");
    expect(view.container.querySelector(".date-button")?.getAttribute("aria-label"))
      .toContain(new Intl.DateTimeFormat("en", { dateStyle: "full" }).format(localDay(date)));
    expect(view.container.querySelector(".timeline.is-detailed")).not.toBeNull();
    await open({ page: "update" });
    expect(checks).toBe(1);
    await open({ page: "update" });
    expect(checks).toBe(2);
    expect(view.container.textContent).toContain("Up to date");
    await open({ page: "timeline" });
    await open({ page: "settings" });
    expect(byText(view.container, "button", "Check for updates")).toBeDefined();
    expect(view.container.textContent).not.toContain("Up to date");
    const beforeFocus = statusReads;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(statusReads).toBeGreaterThan(beforeFocus);
    await act(async () => emit("reader-visibility", { visible: false, sessionLocked: false }));
    const whileMinimized = statusReads;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(statusReads).toBe(whileMinimized);
    await act(async () => emit("reader-visibility", { visible: true, sessionLocked: false }));
    expect(statusReads).toBeGreaterThan(whileMinimized);
    for (const code of ["KeyW", "KeyQ"]) {
      const event = new KeyboardEvent("keydown", { code, ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => { window.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(true);
    }
    expect(closes).toBe(2);
  } finally {
    await view.unmount();
  }
});

test("sync keeps an unchanged timeline in place but withdraws a deleted body once, including between polls", async () => {
  localStorage.clear();
  const snapshot = mockCommand("get_status", {}) as StatusSnapshot;
  const reasons: string[] = [];
  mockIPC((command, args) => {
    if (command === "note_page_reload") {
      expect(Object.keys(args as object)).toEqual(["reason"]);
      reasons.push((args as { reason: string }).reason);
      return;
    }
    return readerCommand(command, args);
  }, { shouldMockEvents: true });
  const view = await render(<App />);
  const active = () => view.container.querySelector("[data-reader-active] .reader-layer")!;
  const sync = (generation: number, removed?: number, reset = false) => act(async () => {
    await emit("status-changed", { ...snapshot, remote: { ...snapshot.remote, projection_generation: generation,
      projection_withdrawal: removed ? { generation: removed, reset } : undefined } });
  });
  try {
    await settle();
    const original = active();
    expect(reasons).toContain("timeline.changed");
    reasons.length = 0;
    await sync(1);
    expect(reasons).toContain("timeline.load");
    expect(reasons).toContain("refresh.sync");
    expect(reasons).toContain("refresh.content");
    expect(reasons).not.toContain("timeline.changed");
    expect(active() === original).toBe(true);
    await sync(3, 2);
    expect(original.isConnected).toBe(false);
    const refreshed = active();
    await sync(4, 2);
    expect(active() === refreshed).toBe(true);
    expect(reasons.filter(reason => reason === "clear.sync_removed")).toHaveLength(1);
    await sync(5, 5, true);
    expect(refreshed.isConnected).toBe(false);
    expect(reasons).toContain("clear.sync_reset");
  } finally { await view.unmount(); }
});

test("locking releases parked reading pages and keeps the current page, disclosure and scroll position", async () => {
  localStorage.clear();
  mockIPC(readerCommand, { shouldMockEvents: true });
  const view = await render(<App />);
  const nav = (text: string) => click(byText(view.container, ".navigation button", text));
  const active = () => view.container.querySelector<HTMLElement>("[data-reader-active] .reader-layer")!;
  const visibility = (visible: boolean, sessionLocked: boolean) => act(async () => emit("reader-visibility", { visible, sessionLocked }));
  try {
    const timeline = active();
    const row = timeline.querySelector(".activity-button")!;
    await click(row);
    timeline.scrollTop = 95;
    await nav("Search");
    const search = active();
    await visibility(false, false);
    expect(timeline.isConnected).toBe(true);
    await visibility(false, true);
    expect(timeline.isConnected).toBe(false);
    expect(active()).toBe(search);
    await visibility(true, false);
    await nav("Timeline");
    expect(active()).not.toBe(timeline);
    expect(active().scrollTop).toBe(95);
    expect(active().querySelector(".activity-button")?.getAttribute("aria-expanded")).toBe("true");
  } finally {
    await visibility(true, false);
    await view.unmount();
  }
});

test("opening another reading page evicts the oldest of six parked pages", async () => {
  localStorage.clear();
  const projects = Array.from({ length: 7 }, (_, index) => ({
    id: "fixture-" + index, name: "Garden " + index, last_ms: Date.now(),
  }));
  mockIPC((command, args) => command === "hub_request" && (args as { path: string }).path === "/v1/projects"
    ? { status: 200, body: { projects } }
    : readerCommand(command, args), { shouldMockEvents: true });
  const view = await render(<App />);
  try {
    const timeline = view.container.querySelector("[data-reader-active] .reader-layer")!;
    const nav = () => [...view.container.querySelectorAll(".project-nav")];
    expect(nav()).toHaveLength(7);
    for (let index = 0; index < 6; index++) await click(nav()[index]);
    expect(timeline.isConnected).toBe(true);
    await click(nav()[6]);
    expect(timeline.isConnected).toBe(false);
    expect(view.container.querySelectorAll(".reader-place")).toHaveLength(7);
  } finally { await view.unmount(); }
});

test("an open record becomes read-only over relay and deletion sends the confirmed backend generation", async () => {
  const original = mockCommand("get_status", {}) as StatusSnapshot;
  const remote = { ...original.remote, mode: "remote" as const, role: "admin", generation: 4, frozen: false };
  const direct = { ...original, remote: { ...remote, channel: { kind: "direct", origin: "https://fixture.invalid" } } };
  let link: { page: "record"; id: string } | null = null;
  const deletions: unknown[] = [];
  mockIPC((command, args) => {
    if (command === "get_status") return direct;
    if (command === "take_agent_link") {
      const target = link;
      link = null;
      return target;
    }
    if (command === "hub_request" && (args as { method: string }).method === "DELETE") {
      deletions.push(args);
      return { status: 200, body: {} };
    }
    return readerCommand(command, args);
  }, { shouldMockEvents: true });
  const view = await render(<App />);
  try {
    link = { page: "record", id: "today-seed" };
    await act(async () => emit("window-target"));
    const actions = () => view.container.querySelector('.record-page button[aria-label="More"]');
    await click(actions());
    await click(byText(document, "[role=menuitem]", "Correct…"));
    expect(view.container.querySelector(".record-page dialog textarea")).not.toBeNull();
    await act(async () => emit("status-changed", { ...direct, remote: { ...remote, channel: { kind: "relay" } } }));
    expect(view.container.querySelector(".record-page dialog")).toBeNull();
    await click(actions());
    expect(byText(document, "[role=menuitem]", "Correct…")).toBeUndefined();
    await act(async () => emit("status-changed", direct));
    await click(byText(document, "[role=menuitem]", "Delete…"));
    await click(byText(view.container, "dialog button", "Delete"));
    expect(deletions).toEqual([expect.objectContaining({
      path: "/v1/records/today-seed", query: { expected_version_id: "today-seed", backend_generation: "4" },
    })]);
  } finally { await view.unmount(); }
});

test("status readers agree even when native events run microtasks between listeners", async () => {
  let reads = 0;
  mockIPC(() => ({ status: 200, body: { agent_reads_today: ++reads } }));
  function Readers() {
    const sidebar = useResource("reads", api.serviceStatus, 60_000);
    const timeline = useResource("backend", api.serviceStatus, 30_000);
    return <span>{sidebar.data?.agent_reads_today}/{timeline.data?.agent_reads_today}</span>;
  }
  const windowEvents = spyOn(window, "addEventListener");
  const documentEvents = spyOn(document, "addEventListener");
  const view = await render(<Readers />);
  // dispatchEvent runs all listeners on the same JS stack. Native events can
  // drain the microtask queue after each callback, before the next one starts.
  const nativeEvent = (type: "focus" | "visibilitychange") => act(async () => {
    const events = type === "focus" ? windowEvents : documentEvents;
    for (const [name, listener] of events.mock.calls) {
      if (name !== type || typeof listener !== "function") continue;
      listener.call(type === "focus" ? window : document, new Event(type));
      await Promise.resolve();
    }
  });
  try {
    expect(view.container.textContent).toBe("1/1");
    await nativeEvent("focus");
    expect(view.container.textContent).toBe("2/2");
    await nativeEvent("visibilitychange");
    expect(view.container.textContent).toBe("3/3");
    expect(reads).toBe(3);
  } finally {
    await view.unmount();
    windowEvents.mockRestore();
    documentEvents.mockRestore();
  }
});

test("a withdrawal in the same event as focus cannot restore the previous status", async () => {
  const { confirmCutWithdrawal, withdrawCutOwners } = await import("../segment-delete/withdrawal");
  let count = 41;
  mockIPC(() => ({ status: 200, body: { agent_reads_today: count } }), { shouldMockEvents: true });
  function Reader() {
    const status = useResource("reads", api.serviceStatus, 60_000);
    return <span>{status.data?.agent_reads_today}</span>;
  }
  const view = await render(<Reader />);
  try {
    expect(view.container.textContent).toBe("41");
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      count = 53;
      await confirmCutWithdrawal("fixture-status", () => withdrawCutOwners({ all: true, roots: [], origins: [] }));
    });
    expect(view.container.textContent).toBe("53");
  } finally { await view.unmount(); }
});

test("a pending focus refresh expires on hide, reader replacement or unmount", async () => {
  const pending = Array.from({ length: 3 }, () => deferred<number>());
  let reads = 0;
  const load = () => pending[reads++].promise;
  function Reader() {
    const { data } = useResource("status", load, 60_000);
    return <span>{data}</span>;
  }
  const page = (version: string) => <ReaderState version={version}><Reader /></ReaderState>;
  const focus = () => act(async () => { window.dispatchEvent(new Event("focus")); });
  const view = await render(page("a"));
  try {
    await focus();
    await act(async () => setResourceWindowVisible(false));
    await act(async () => pending[0].resolve(1));
    expect(reads).toBe(1);
    await act(async () => setResourceWindowVisible(true));
    await focus();
    await act(async () => view.rerender(page("b")));
    await act(async () => pending[1].resolve(2));
    expect(reads).toBe(3);
    expect(view.container.textContent).not.toBe("2");
    await focus();
  } finally {
    await view.unmount();
    setResourceWindowVisible(true);
  }
  await act(async () => pending[2].resolve(3));
  expect(reads).toBe(3);
});

test("slow polls skip timer ticks and a queued refresh schedules only the next adaptive delay", async () => {
  const fixed = deferred<number>(), adaptive = deferred<number>();
  let fixedReads = 0, adaptiveReads = 0;
  const readFixed = () => ++fixedReads === 1 ? fixed.promise : Promise.resolve(fixedReads);
  const readAdaptive = () => ++adaptiveReads === 1 ? adaptive.promise : Promise.resolve(adaptiveReads);
  const delay = (value?: number) => value === 2 ? 30_002 : 30_001;
  function Readers() {
    useResource("fixed", readFixed, 30_000);
    const { data } = useResource("adaptive", readAdaptive, delay);
    return <span>{data}</span>;
  }
  const intervals = spyOn(window, "setInterval");
  const timeouts = spyOn(window, "setTimeout");
  const view = await render(<Readers />);
  try {
    const tick = intervals.mock.calls.find(([, ms]) => ms === 30_000)![0] as () => void;
    await act(async () => { tick(); tick(); fixed.resolve(1); });
    expect(fixedReads).toBe(1);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await act(async () => adaptive.reject(new Error("previous read failed")));
    expect(fixedReads).toBe(2);
    expect(view.container.textContent).toBe("2");
    expect(timeouts.mock.calls.map(([, ms]) => ms).filter(ms => ms === 30_001 || ms === 30_002)).toEqual([30_002]);
  } finally {
    await view.unmount();
    intervals.mockRestore();
    timeouts.mockRestore();
  }
});

test("periodic reads start on visibility, pause while hidden and refresh on focus or reveal", async () => {
  let hidden = true;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  let reads = 0;
  const load = async () => ++reads;
  function Resource() {
    const resource = useResource("fixture", load, 15);
    return <div>{resource.data}</div>;
  }
  const view = await render(<Resource />);
  const change = (visible: boolean) => act(async () => {
    hidden = !visible;
    document.dispatchEvent(new Event("visibilitychange"));
  });
  try {
    await settle(30);
    expect(reads).toBe(0);
    await change(true);
    expect(reads).toBeGreaterThan(0);
    const visibleReads = reads;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(reads).toBeGreaterThan(visibleReads);
    await change(false);
    const hiddenReads = reads;
    await settle(40);
    expect(reads).toBe(hiddenReads);
    await change(true);
    expect(reads).toBeGreaterThan(hiddenReads);
  } finally {
    await view.unmount();
    Reflect.deleteProperty(document, "hidden");
  }
});

test("diagnostic button events are recorded once per click, including multi-model tests and confirmed deletion", async () => {
  const buttons: unknown[] = [];
  const requests: string[] = [];
  mockIPC((command, args) => {
    const fields = args as Record<string, unknown> | undefined;
    if (command === "diagnostic_button") buttons.push(fields?.button);
    if (command === "settings_test_model" || command === "test_openrouter") {
      requests.push(command);
      return { ok: true };
    }
    if (command === "hub_request" && fields?.path === "/v1/privacy/forget") {
      requests.push(command);
      return { status: 200, body: { deleted: 2 } };
    }
    return null;
  });
  noteDiagnosticButton("model.test");
  const config = { provider: "openai-compatible", model: "fixture-model" } as const;
  await api.testModel("minute", config, "en");
  await api.testOpenRouter("fixture-draft", "day", config, "en");
  noteDiagnosticButton("recent_delete.confirm");
  await api.forgetRecent({ minutes: 15, from: "2026-01-06T10:00:00Z", to: "2026-01-06T10:15:00Z", selection: "fixture", count: 2 }, 0);
  expect(requests).toEqual(["settings_test_model", "test_openrouter", "hub_request"]);
  expect(buttons).toEqual(["model.test", "recent_delete.confirm"]);
});

test("General displays an update that was skipped on the timeline", async () => {
  mockIPC((command, args) => {
    if (command === "take_window_target") return { page: "settings" };
    if (command === "take_agent_link" || command === "set_reader_title") return null;
    if (command === "update_notice") {
      return (args as { includeSkipped?: boolean })?.includeSkipped ? { version: "8.7.6" } : null;
    }
    return mockCommand(command, args);
  }, { shouldMockEvents: true });
  localStorage.setItem("tacit.settings.group", "general");
  const view = await render(<App />);
  try {
    await settle();
    expect(byText(view.container, "button", "Update to 8.7.6")).toBeDefined();
  } finally { await view.unmount(); }
});
