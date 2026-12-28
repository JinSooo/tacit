import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { act, type ReactNode } from "react";
import type { DayView, HistoryRecord, StatusSnapshot, TimelineItem } from "../backendTypes";
import { formatDateTimeSeconds, localDayBounds, shiftDay, toDayKey } from "../dates";
import { readLocalTimeline } from "../localTimeline";
import { RestoreBackupDialog } from "../settings/AutomaticBackup";
import { byText, click, installDom, removeDom, render, type Rendered } from "../testing";
import { RequestError } from "../api";
import { CaptureHistory } from "../CaptureHistory";
import { CaptureFooter, captureNotice } from "../CaptureFooter";
import { interruptionIntervals } from "../captureStatus";
import { canDeleteRecentRecords } from "./access";
import { mergePanelReads } from "./reads";
import { PanelContent } from "./PanelApp";
import { activeDuration, activitySpans, latestActivity, recentActivity } from "./model";
import type { WindowTarget } from "./target";

beforeAll(installDom);
afterAll(removeDom);
const views: Rendered[] = [];
const redraw = (view: Rendered, node: ReactNode) => act(async () => view.rerender(node));
afterEach(async () => { while (views.length) await views.pop()!.unmount(); });

const now = new Date(2026, 1, 3, 11).getTime();
const day = toDayKey(new Date(now));
const [from, to] = localDayBounds(day);
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const record = (id: string, minutes: number, fields: Partial<HistoryRecord> = {}): HistoryRecord => ({
  id, t_start: at(minutes), source: "manual.note", title: id, body: "", ...fields,
});
const item = (id: string, minutes: number, fields: Partial<TimelineItem> = {}): TimelineItem => ({
  id, title: id, t_start: at(minutes), t_end: at(minutes + 2), active_seconds: 120,
  record_ids: [id], sources: ["manual.note"], ...fields,
});
const status: StatusSnapshot = {
  lang: "en", paused: false, hub: { state: "running" },
  settings: { agentSessions: true, browser: true, screen: true, ocr: true, audio: true, wechat: false, wechatAdded: false },
  screen: { acceptedTotal: 0, ocrLanguage: "english" },
  delivery: { waiting: 0 },
  browser: { running: false }, agentSessions: { running: false }, audio: { state: "off", today: 0, pending: 0, unreadable: 0 },
  wechat: { added: 0 },
};
const empty = { day, now, reads: 0, pending: 0 };
const recent = [record("Sketch planting beds", -18, { body: "Leave space for a bench." })];

const diary = (data: Partial<DayView> = {}): DayView => ({
  date: day, day_start: new Date(from).toISOString(), day_end: new Date(to).toISOString(), detail: null, ...data,
});
const timeline = (data: DayView, displayDay = day) => readLocalTimeline(displayDay, {
  now, readDay: async key => key === data.date ? data : null, readTimeZone: async () => undefined,
});

test("an unsaved pause stays visible and can be retried without resuming", async () => {
  const warning = "Pause not saved. After restart, Tacit may resume recording early or import activity from the pause.";
  const paused = { ...status, paused: true, pausedUntil: at(45), pauseSaveWarning: warning };
  const actions: string[] = [];
  const pause = (action: string) => actions.push(action);
  const contents = (snapshot: StatusSnapshot) => <>
    <CaptureFooter snapshot={snapshot} lang="en" pause={pause} openSettings={() => {}} openReads={() => {}} />
    <PanelContent lang="en" status={snapshot} data={empty} canDelete={false} pause={pause} open={() => {}} />
  </>;
  const view = await render(contents(paused));
  views.push(view);
  expect(view.container.querySelector("header")?.dataset.state).toBe("paused");
  expect([...view.container.querySelectorAll('[role="alert"]')].map(node => node.textContent)).toEqual([warning, warning]);
  expect(captureNotice({ snapshot: paused, pause }, "en")).toEqual({ text: "Recording status not saved", attention: true });
  await click(byText(view.container.querySelector(".sidebar-footer")!, "button", "Retry saving"));
  await click(byText(view.container.querySelector(".panel-problem")!, "button", "Retry saving"));
  expect(actions).toEqual(["retry_save", "retry_save"]);

  await redraw(view, contents({ ...paused, pauseSaveWarning: null }));
  expect(view.container.querySelector("header")?.dataset.state).toBe("paused");
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
});

test("the same input interruption reaches the panel and sidebar and its interval survives recovery", async () => {
  const interruptedAt = at(-2);
  const audio = { ...status.audio, state: "recording" as const,
    micReport: { phase: "interrupted" as const, reason: "stream", interruptedAt },
    sysReport: { phase: "receiving" as const } };
  const snapshot = { ...status, audio };
  const footer = (snapshot: StatusSnapshot) => <CaptureFooter snapshot={snapshot} lang="en" pause={() => {}}
    openSettings={() => {}} openReads={() => {}} settingsOpen={false} />;
  const view = await render(<>{footer(snapshot)}<PanelContent lang="en" data={empty} status={snapshot}
    canDelete={false} pause={() => {}} open={() => {}} /></>);
  views.push(view);
  expect(view.container.querySelector(".capture-status")?.textContent).toContain("Microphone interrupted");
  expect(view.container.querySelector(".panel-status")?.textContent).toContain("Retrying automatically.");
  expect(captureNotice({ snapshot, pause: () => {} }, "zh")).toEqual({ text: "麦克风中断", attention: true });

  const recovered = { ...audio, micReport: { phase: "receiving" as const, interruptedAt, recoveredAt: at(-1) } };
  await redraw(view, footer({ ...snapshot, audio: recovered }));
  expect(view.container.querySelector(".capture-status")?.textContent).toContain("Recording");
  expect(interruptionIntervals(recovered, "en")[0]).toMatch(/^Microphone was interrupted from .+ and has recovered\.$/);
});

test("capture status distinguishes paused, inactive, listening, interrupted and pending setup", async () => {
  const pauses: string[] = [];
  const view = await render(<PanelContent lang="en" status={status} data={{ ...empty, reads: 3 }} canDelete
    open={() => {}} pause={value => pauses.push(value)} />);
  views.push(view);
  expect(view.container.querySelector("header")?.dataset.state).toBe("recording");
  expect(view.container.querySelector("header")?.textContent).toContain("3 AI reads today");
  await click(byText(view.container, "button", "Pause"));
  await click(byText(document, '[role="menuitem"]', "Pause for 1 hour"));
  await click(byText(view.container, "button", "Pause"));
  await click(byText(document, '[role="menuitem"]', "Pause until tomorrow"));
  const states: [Partial<StatusSnapshot>, string, string][] = [
    [{ paused: true, pausedUntil: at(45) }, "paused", "Until"],
    [{ audio: { ...status.audio, state: "recording" } }, "listening", "Recording"],
    [{ audio: { ...status.audio, state: "recording", micFailure: "stream" } }, "recording", "Microphone interrupted"],
    [{ audio: { ...status.audio, state: "recording" }, delivery: { waiting: 4 } }, "listening", "4 records waiting to be saved"],
    [{ audio: { ...status.audio, state: "recording" }, delivery: { waiting: 4, issue: "encrypted_on_disk" } }, "recording", "Awaiting delivery"],
    [{ settings: { agentSessions: false, browser: false, screen: false, ocr: false, audio: false, wechat: false, wechatAdded: false } },
      "idle", "Not recording"],
    [{ initialHistoryChoice: true, paused: true }, "idle", "Not recording yet"],
  ];
  for (const [snapshot, state, title] of states) {
    await redraw(view, <PanelContent lang="en" status={{ ...status, ...snapshot }} data={empty} canDelete open={() => {}} pause={value => pauses.push(value)} />);
    const header = view.container.querySelector("header");
    expect(header?.dataset.state).toBe(state);
    expect(header?.textContent).toContain(title);
    if (state === "paused") await click(byText(view.container, "button", "Resume recording"));
  }
  expect(pauses).toEqual(["hour", "tomorrow", "resume"]);
});

test("current activity shows loading, an empty day, summary failure, request failure and the last readable segment", async () => {
  const polished = await timeline(diary({ detail: { items: [item("Sorting postcards", -10, { description: "Blue ones first." })] }, failed: true }));
  const el = (data: Parameters<typeof PanelContent>[0]["data"]) =>
    <PanelContent lang="en" status={status} data={data} canDelete open={() => {}} pause={() => {}} />;
  const view = await render(el(empty));
  views.push(view);
  expect(view.container.querySelector(".panel-skeleton")).not.toBeNull();
  await redraw(view, el({ ...empty, timeline: null }));
  expect(view.container.textContent).toContain("Your current activity will appear here");
  await redraw(view, el({ ...empty, currentError: "Backend busy", recentError: "Request timed out" }));
  expect(view.container.textContent).toContain("Couldn't load current activity.");
  expect(view.container.textContent).toContain("Couldn't load recent records");
  expect(view.container.querySelector(".panel-current small")?.title).toBe("Backend busy");
  expect(view.container.querySelector(".panel-problem")?.title).toBe("Request timed out");
  await redraw(view, el({ ...empty, timeline: polished, currentError: "Backend busy", recent, recentError: "Request timed out", recentAt: now }));
  expect(view.container.textContent).toContain("Couldn't refresh current activity");
  expect(view.container.textContent).toContain("Last summary failed");
  expect(view.container.textContent).toContain("Sorting postcards");
  expect(view.container.textContent).toContain("Blue ones first.");
  expect(view.container.textContent).toContain("Couldn't refresh recent records");
});

test("the panel carries the widget's date and shows today's overview only once it is written, as the window does", async () => {
  const el = (data: Parameters<typeof PanelContent>[0]["data"], lang: "zh" | "en" = "en") =>
    <PanelContent lang={lang} status={status} data={data} canDelete open={() => {}} pause={() => {}} />;
  const items = [item("Repot the fern", -30)];
  const open = await timeline(diary({ detail: { summary: "Repotted the fern and swept the balcony.", items } }));
  const view = await render(el({ ...empty, timeline: open }));
  views.push(view);
  expect(view.container.querySelector(".panel-today h2")?.textContent).toBe("Tuesday, February 3");
  expect(view.container.querySelector(".panel-today p")).toBeNull();
  const closed = await timeline(diary({ detail: { summary: "Repotted the fern and swept the balcony.", overview_closed: true, items } }));
  await redraw(view, el({ ...empty, timeline: closed }));
  expect(view.container.querySelector(".panel-today p")?.textContent).toBe("Repotted the fern and swept the balcony.");
  await redraw(view, el({ ...empty, timeline: closed }, "zh"));
  expect(view.container.querySelector(".panel-today h2")?.textContent).toBe("2月3日 星期二");
});

test("the latest draft matches the timeline and is replaced by its published text, without crossing days", async () => {
  const draft = item("talk", -11, { title: "一场对话", excerpt: "下午三点去取花盆。" });
  const old = item("water", -40, { title: "安排浇水" });
  const sample = diary({ detail: { summary: "当天概述", items: [old] }, drafts: [draft] });
  expect(latestActivity(day, await timeline(sample), "zh")?.title).toBe("下午三点去取花盆。");
  const published = item("talk", -11, { title: "约好取花盆", description: "和店里约好了。", active_seconds: 0 });
  const newer = latestActivity(day, await timeline({ ...sample, detail: { items: [old, published] } }), "zh");
  expect(newer).toMatchObject({ title: "约好取花盆", description: "和店里约好了。" });
  expect(newer?.times).toHaveLength(1);
  const tomorrow = toDayKey(new Date(to));
  expect(latestActivity(tomorrow, await timeline(sample, tomorrow), "zh")).toBeUndefined();
});

test("recent rows join same app windows, browser/screen pairs, chats and adjacent sessions in a place", () => {
  const rows = [
    record("screen", -1, { source: "windows.screen", title: "Browser · New tab", context: { app: "browser.exe" } }),
    record("browser", -2, { source: "windows.browser", context: { app: "browser.exe" } }),
    record("old-title", -3, { source: "mac.screen", title: "Browser · Old title", context: { app: "browser.exe" } }),
    record("chat-new", -4, { source: "windows.wechat", context: { app: "wechat", chat: "Garden group", extra: { sender: "Gardener" } }, body: "Plant on Saturday." }),
    record("chat-screen", -5, { source: "windows.screen", context: { app: "wechat" } }),
    record("chat-old", -6, { source: "mac.wechat", context: { app: "wechat", chat: "Garden\u3000group" } }),
    record("different-chat", -7, { source: "windows.wechat", context: { app: "wechat", chat: "Tool swap" } }),
    record("session", -8, { source: "codex.session", title: "Codex · plants · Read the notes", context: { repo: "C:\\Demo\\plants" } }),
    record("same", -9, { source: "codex.session", context: { cwd: "C:\\Demo\\plants" } }),
    record("other-tool", -10, { source: "claude_code.session", context: { repo: "C:\\Demo\\plants" } }),
    record("too-old", -16, { source: "claude_code.session", context: { repo: "C:\\Demo\\plants" } }),
  ];
  expect(recentActivity(rows, undefined, "en").map(row => row.id)).toEqual(["screen", "chat-new", "different-chat", "session", "other-tool"]);
  expect(recentActivity(rows.slice(9), undefined, "en").map(row => row.id)).toEqual(["other-tool", "too-old"]);
  expect(recentActivity(rows, undefined, "en").find(row => row.id === "session")).toMatchObject({ title: "Read the notes", detail: "Codex, plants" });
  expect(recentActivity(rows, undefined, "en").find(row => row.id === "chat-new")?.detail).toBe("Gardener: Plant on Saturday.");
  expect(recentActivity(rows.slice(0, 2).reverse(), undefined, "en")).toHaveLength(1);
  expect(recentActivity([record("plain-a", -1), record("plain-b", -2)], undefined, "en")).toHaveLength(2);
});

test("a repeated current audio or title is skipped and a sixth group can still supply the fifth row", async () => {
  const current = latestActivity(day, await timeline(diary({ drafts: [item("talk", -5, { title: "Close the window" })] })), "en");
  const rows = [
    record("talk", -5, { source: "mac.audio", body: "Close the window" }),
    record("same-title", -5.3, { title: "Close the window" }),
    record("page", -6), record("earlier", -8, { source: "windows.audio", body: "Keys are on the desk." }),
    record("old-title", -9, { title: "Close the window" }), record("postcards", -10), record("last", -11),
  ];
  expect(recentActivity(rows, current, "en").map(row => row.id)).toEqual(["page", "earlier", "old-title", "postcards"]);
  expect(recentActivity(rows.filter(row => row.id !== "same-title"), current, "en").map(row => row.id))
    .toEqual(["page", "earlier", "old-title", "postcards", "last"]);
});

test("only real spans contribute and their overlap is counted and drawn once", async () => {
  const rows = [record("instant", -20), record("same-time", -22, { t_end: at(-22) }), record("boundary", -120, { t_end: at(-60) }),
    record("span", -65, { t_end: at(-45) }), record("overlap", -55, { t_end: at(-35) }),
  ];
  const spans = activitySpans(rows, now);
  expect(spans).toEqual([[Date.parse(at(-60)), Date.parse(at(-45))], [Date.parse(at(-55)), Date.parse(at(-35))]]);
  expect(activeDuration(spans, now)).toBe(25 * 60_000);

  const view = await render(<PanelContent lang="en" status={status} data={{ ...empty, hour: rows }} canDelete open={() => {}} pause={() => {}} />);
  views.push(view);
  const intervals = view.container.querySelectorAll<HTMLElement>(".panel-intervals i");
  expect(intervals).toHaveLength(1);
  expect(parseFloat(intervals[0].style.left)).toBe(0);
  expect(parseFloat(intervals[0].style.width)).toBeCloseTo(100 * 25 / 60);
});

test("links target the proper reader destination", async () => {
  const data = { ...empty, reads: 2, pending: 1, recent: [{ ...recent[0], t_start: at(-24 * 60) }],
    timeline: await timeline(diary({ drafts: [item("Plan a garden", -17)] })) };
  const targets: WindowTarget[] = [];
  const view = await render(<PanelContent lang="en" status={status} data={data} canDelete open={target => targets.push(target)} pause={() => {}} />);
  views.push(view);
  await click(byText(view.container, "button", "2 AI reads today"));
  await click(byText(view.container, "button", "Plan a garden"));
  await click(byText(view.container, "button", "Sketch planting beds"));
  await click(byText(view.container, "button", "To confirm"));
  await click(view.container.querySelector('[aria-label="Settings"]'));
  await click(view.container.querySelector('[aria-label="Open Tacit"]'));
  await click(byText(view.container, "button", "Pause"));
  await click(byText(document, '[role="menuitem"]', "Delete recent records"));
  expect(targets).toEqual([{ page: "agentReads" }, { page: "timeline" }, { page: "record", id: "Sketch planting beds", date: shiftDay(day, -1) },
    { page: "pending" }, { page: "settings" }, { page: "timeline" }, { page: "recentDeletion", generation: 0 }]);
});

test("the welcome defaults to starting immediately and starts only upon the user's choice", async () => {
  const steps: string[] = [];
  const view = await render(<RestoreBackupDialog lang="en" initial={{ hub: { state: "running" }, speechDownload: true,
    finish: async () => { steps.push("start"); } }} close={() => steps.push("close")} />);
  views.push(view);
  const dialog = view.container.querySelector("dialog")!;
  expect(dialog.firstElementChild?.classList.contains("enso")).toBe(true);
  expect(dialog.textContent).toContain("Welcome to Tacit");
  expect(dialog.textContent).toContain("speech model");
  expect(dialog.textContent).toContain("Restore from backup…");
  expect(document.activeElement).toBe(dialog.querySelector('[type="submit"]'));
  expect(dialog.getAttribute("closedby")).toBe("none");
  await click(byText(dialog, "button", "Restore from backup…"));
  const menu = dialog.querySelector<HTMLElement>('[role="menu"]')!;
  expect(menu.querySelectorAll('[role="menuitem"]')).toHaveLength(2);
  await act(async () => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(dialog.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(dialog.querySelector('[aria-haspopup="menu"]'));
  expect(dialog.open).toBe(true);
  expect(steps).toEqual([]);
  expect(dialog.querySelector('[type="submit"]')?.textContent?.trim()).toBe("Start recording");
  await act(async () => { dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  expect(steps).toEqual(["start", "close"]);
});


test("the panel preserves successful counts across transient failures and uses an hour for 60 minutes", async () => {
  const failure = { status: "rejected", reason: new RequestError(0, "timed_out") } as const;
  const data = mergePanelReads({ ...empty, pending: 3, reads: 7 }, day, now, {
    current: { status: "fulfilled", value: null }, hour: { status: "fulfilled", value: [record("Gardening", -60, { t_end: at(0) })] },
    recent: failure, reads: failure, pending: failure,
  }, "en");
  const element = (lang: "en" | "zh") =>
    <PanelContent lang={lang} status={{ ...status, audio: { ...status.audio, state: "recording" } }} data={data} canDelete open={() => {}} pause={() => {}} />;
  const view = await render(element("en"));
  views.push(view);
  expect(byText(view.container, ".panel-duration", "1 hr active")).toBeDefined();
  expect(data.reads).toBe(7);
  expect(view.container.querySelector(".panel-problem")?.getAttribute("title")).toContain("didn't respond");
  expect(view.container.querySelector(".panel-badge")?.textContent).toBe("3");
  await redraw(view, element("zh"));
  expect(byText(view.container, ".panel-duration", "活跃 1 小时")).toBeDefined();
});

test("older recent dots fade and clipboard rows say where the text was copied", async () => {
  const rows = [record("copied-with-app", -5, { source: "mac.clipboard", body: "Plant after the frost", context: { app: "com.apple.Safari" } }),
    record("copied-without-app", -20, { source: "mac.clipboard", body: "Put the gloves away" }),
    record("earlier", -40)];
  const view = await render(<PanelContent lang="en" status={status} data={{ ...empty, recent: rows }} canDelete open={() => {}} pause={() => {}} />);
  views.push(view);
  expect(view.container.querySelector(".panel-recent")?.textContent).toContain("Copied from Safari");
  expect(view.container.querySelector(".panel-recent")?.textContent).toContain("Copied text");
  const opacity = [...view.container.querySelectorAll<HTMLElement>(".panel-recent i")].map(dot => Number(dot.style.getPropertyValue("--recent-dot-opacity")));
  expect(opacity[0]).toBeGreaterThan(opacity[1]);
  expect(opacity[1]).toBeGreaterThan(opacity[2]);
});

test("the microphone permission warning opens system settings and keeps pause available", async () => {
  let opened = 0;
  const view = await render(<PanelContent lang="en" status={{ ...status, audio: { ...status.audio, state: "recording", micIssue: "blocked" } }}
    data={empty} canDelete open={() => {}} pause={() => {}} openMicrophoneSettings={() => opened++} />);
  views.push(view);
  await click(byText(view.container, "button", "Grant permission…"));
  expect(opened).toBe(1);
  expect(byText(view.container, "button", "Pause")).toBeDefined();
});

test("only a refused pairing offers repair in the tray and hides the old activity", async () => {
  const opened: WindowTarget[] = [];
  const panel = (frozen: boolean) => <PanelContent lang="zh" data={{ ...empty, recent }}
    status={{ ...status, remote: { mode: "remote", frozen, channel: { kind: "offline" } } } as StatusSnapshot}
    open={target => opened.push(target)} pause={() => {}} canDelete={false} />;
  const view = await render(panel(false));
  views.push(view);
  expect(view.container.textContent).not.toContain("配对已失效");
  expect(view.container.textContent).toContain("Sketch planting beds");
  await redraw(view, panel(true));
  expect(view.container.textContent).toContain("这台电脑的配对已失效");
  expect(view.container.textContent).not.toContain("Sketch planting beds");
  await click(view.container.querySelector(".panel-current"));
  expect(opened).toEqual([{ page: "backend" }]);
});

test("recent deletion is available only for the live, stable admin backend", () => {
  const remote = { mode: "remote", generation: 1, role: "admin", channel: { kind: "direct", origin: "http://fixture.example" } } as const;
  const withRemote = (changes: object) => ({ ...status, remote: { ...remote, ...changes } }) as StatusSnapshot;
  expect(canDeleteRecentRecords(status)).toBe(true);
  expect(canDeleteRecentRecords(withRemote({}))).toBe(true);
  for (const changes of [
    { role: "view" }, { channel: { kind: "offline" } }, { channel: { kind: "relay" } },
    { frozen: true }, { switching: true }, { recovery: "switch" }, { binding_error: "damaged" },
  ]) expect(canDeleteRecentRecords(withRemote(changes))).toBe(false);
});

test("capture history labels unfamiliar targets and states and uses the regional clock", async () => {
  const before = [{ trace_id: "fixture-1", device: "Fixture PC", at_ms: new Date(2026, 4, 17, 20, 40, 15).getTime(),
    target: "new-source", value: "new-state", control: "enabled", uncertain: false }];
  const view = await render(<CaptureHistory lang="zh" expanded history={{ before, during: [] }} />);
  views.push(view);
  expect(view.container.textContent).toContain("new-source · 状态未知");
  expect(view.container.querySelector("time")?.textContent).toContain("20:40:15");
  const originalLanguage = Object.getOwnPropertyDescriptor(navigator, "language");
  Object.defineProperty(navigator, "language", { configurable: true, value: "en-GB" });
  try {
    expect(formatDateTimeSeconds(before[0].at_ms, "en")).toContain("17 May 2026");
    expect(formatDateTimeSeconds(before[0].at_ms, "en")).toContain("20:40:15");
    const lines = interruptionIntervals({ ...status.audio, micReport: {
      phase: "receiving", interruptedAt: new Date(before[0].at_ms).toISOString(), recoveredAt: new Date(before[0].at_ms + 60_000).toISOString(),
    } }, "en");
    expect(lines[0]).toContain("17 May 2026");
    expect(lines[0]).toContain("20:40:15 to 20:41:15");
  } finally {
    if (originalLanguage) Object.defineProperty(navigator, "language", originalLanguage);
    else Reflect.deleteProperty(navigator, "language");
  }
});
