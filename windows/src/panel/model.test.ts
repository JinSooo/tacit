import { expect, test } from "bun:test";
import type { DayView, HistoryRecord, StatusSnapshot, TimelineItem } from "../backendTypes";
import { localDayBounds, toDayKey } from "../dates";
import { readLocalTimeline } from "../localTimeline";
import { RequestError } from "../api";
import { canDeleteRecentRecords } from "./access";
import { mergePanelReads } from "./reads";
import { activeDuration, capturePresentation, hour, activitySpans, latestActivity, recentActivity } from "./model";
import { unionRanges } from "../timeRanges";
const now = new Date(2026, 1, 3, 11).getTime();
const day = toDayKey(new Date(now));
const [from, to] = localDayBounds(day);
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
const record = (id: string, minutes: number, fields: Partial<HistoryRecord> = {}): HistoryRecord => ({
  id,
  t_start: at(minutes),
  source: "manual.note",
  title: id,
  body: "",
  ...fields,
});
const item = (id: string, minutes: number, fields: Partial<TimelineItem> = {}): TimelineItem => ({
  id,
  title: id,
  t_start: at(minutes),
  t_end: at(minutes + 2),
  active_seconds: 120,
  record_ids: [id],
  sources: ["manual.note"],
  ...fields,
});
const status: StatusSnapshot = {
  lang: "en",
  paused: false,
  hub: { state: "running" },
  settings: {
    agentSessions: true,
    browser: true,
    screen: true,
    ocr: true,
    audio: true,
    wechat: false,
    wechatAdded: false,
  },
  screen: { acceptedTotal: 0, ocrLanguage: "english" },
  delivery: { waiting: 0 },
  browser: { running: false },
  agentSessions: { running: false },
  audio: { state: "off", today: 0, pending: 0, unreadable: 0 },
  wechat: { added: 0 },
};
const empty = { day, now, reads: 0, pending: 0 };
const recent = [record("Sketch planting beds", -18, { body: "Leave space for a bench." })];

const diary = (data: Partial<DayView> = {}): DayView => ({
  date: day,
  day_start: new Date(from).toISOString(),
  day_end: new Date(to).toISOString(),
  detail: null,
  ...data,
});
const timeline = (data: DayView, displayDay = day) =>
  readLocalTimeline(displayDay, {
    now,
    readDay: async (key) => (key === data.date ? data : null),
    readTimeZone: async () => undefined,
  });

test("capture state distinguishes paused, inactive, listening, interrupted and pending setup", () => {
  const states: [Partial<StatusSnapshot>, string, string][] = [
    [{ paused: true, pausedUntil: at(45) }, "paused", "Until"],
    [{ audio: { ...status.audio, state: "recording" } }, "listening", "Recording"],
    [{ audio: { ...status.audio, state: "recording", micFailure: "stream" } }, "recording", "Microphone interrupted"],
    [
      { audio: { ...status.audio, state: "recording" }, delivery: { waiting: 4 } },
      "listening",
      "4 records waiting to be saved",
    ],
    [
      { audio: { ...status.audio, state: "recording" }, delivery: { waiting: 4, issue: "encrypted_on_disk" } },
      "recording",
      "Awaiting delivery",
    ],
    [
      {
        settings: {
          agentSessions: false,
          browser: false,
          screen: false,
          ocr: false,
          audio: false,
          wechat: false,
          wechatAdded: false,
        },
      },
      "idle",
      "Not recording",
    ],
    [{ initialHistoryChoice: true, paused: true }, "idle", "Not recording yet"],
  ];
  for (const [snapshot, state, title] of states) {
    const presentation = capturePresentation({ ...status, ...snapshot }, "en");
    expect(presentation?.kind).toBe(state);
    expect(presentation?.title + " " + presentation?.detail).toContain(title);
  }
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
    record("chat-new", -4, {
      source: "windows.wechat",
      context: { app: "wechat", chat: "Garden group", extra: { sender: "Gardener" } },
      body: "Plant on Saturday.",
    }),
    record("chat-screen", -5, { source: "windows.screen", context: { app: "wechat" } }),
    record("chat-old", -6, { source: "mac.wechat", context: { app: "wechat", chat: "Garden\u3000group" } }),
    record("different-chat", -7, { source: "windows.wechat", context: { app: "wechat", chat: "Tool swap" } }),
    record("session", -8, {
      source: "codex.session",
      title: "Codex · plants · Read the notes",
      context: { repo: "C:\\Demo\\plants" },
    }),
    record("same", -9, { source: "codex.session", context: { cwd: "C:\\Demo\\plants" } }),
    record("other-tool", -10, { source: "claude_code.session", context: { repo: "C:\\Demo\\plants" } }),
    record("too-old", -16, { source: "claude_code.session", context: { repo: "C:\\Demo\\plants" } }),
  ];
  expect(recentActivity(rows, undefined, "en").map((row) => row.id)).toEqual([
    "screen",
    "chat-new",
    "different-chat",
    "session",
    "other-tool",
  ]);
  expect(recentActivity(rows.slice(9), undefined, "en").map((row) => row.id)).toEqual(["other-tool", "too-old"]);
  expect(recentActivity(rows, undefined, "en").find((row) => row.id === "session")).toMatchObject({
    title: "Read the notes",
    detail: "Codex, plants",
  });
  expect(recentActivity(rows, undefined, "en").find((row) => row.id === "chat-new")?.detail).toBe(
    "Gardener: Plant on Saturday.",
  );
  expect(recentActivity(rows.slice(0, 2).reverse(), undefined, "en")).toHaveLength(1);
  expect(recentActivity([record("plain-a", -1), record("plain-b", -2)], undefined, "en")).toHaveLength(2);
});

test("a repeated current audio or title is skipped and a sixth group can still supply the fifth row", async () => {
  const current = latestActivity(
    day,
    await timeline(diary({ drafts: [item("talk", -5, { title: "Close the window" })] })),
    "en",
  );
  const rows = [
    record("talk", -5, { source: "mac.audio", body: "Close the window" }),
    record("same-title", -5.3, { title: "Close the window" }),
    record("page", -6),
    record("earlier", -8, { source: "windows.audio", body: "Keys are on the desk." }),
    record("old-title", -9, { title: "Close the window" }),
    record("postcards", -10),
    record("last", -11),
  ];
  expect(recentActivity(rows, current, "en").map((row) => row.id)).toEqual([
    "page",
    "earlier",
    "old-title",
    "postcards",
  ]);
  expect(
    recentActivity(
      rows.filter((row) => row.id !== "same-title"),
      current,
      "en",
    ).map((row) => row.id),
  ).toEqual(["page", "earlier", "old-title", "postcards", "last"]);
});

test("only real spans contribute and their overlap is counted and drawn once", () => {
  const rows = [
    record("instant", -20),
    record("same-time", -22, { t_end: at(-22) }),
    record("boundary", -120, { t_end: at(-60) }),
    record("span", -65, { t_end: at(-45) }),
    record("overlap", -55, { t_end: at(-35) }),
  ];
  const spans = activitySpans(rows, now);
  expect(spans).toEqual([
    [Date.parse(at(-60)), Date.parse(at(-45))],
    [Date.parse(at(-55)), Date.parse(at(-35))],
  ]);
  expect(activeDuration(spans, now)).toBe(25 * 60_000);

  expect(unionRanges(spans, [now - hour, now])).toEqual([[Date.parse(at(-60)), Date.parse(at(-35))]]);
});
test("the panel preserves successful counts across transient failures and uses an hour for 60 minutes", () => {
  const failure = { status: "rejected", reason: new RequestError(0, "timed_out") } as const;
  const data = mergePanelReads(
    { ...empty, pending: 3, reads: 7 },
    day,
    now,
    {
      current: { status: "fulfilled", value: null },
      hour: { status: "fulfilled", value: [record("Gardening", -60, { t_end: at(0) })] },
      recent: failure,
      reads: failure,
      pending: failure,
    },
    "en",
  );

  expect(data.reads).toBe(7);
  expect(data.pending).toBe(3);
  expect(data.recentError).toContain("didn't respond");
  expect(activeDuration(activitySpans(data.hour!, now), now)).toBe(hour);
  const stale = mergePanelReads(
    { ...data, recent, recentAt: now },
    toDayKey(new Date(to)),
    to + 1000,
    {
      current: failure,
      hour: failure,
      recent: failure,
      reads: failure,
      pending: failure,
    },
    "en",
  );
  expect(stale.reads).toBe(0);
  expect(stale.timeline).toBeUndefined();
  expect(stale.recent).toBe(recent);
  expect(stale.recentAt).toBe(now);
  expect(stale.hour).toBeUndefined();
});
test("recent deletion is available only for the live, stable admin backend", () => {
  const remote = {
    mode: "remote",
    generation: 1,
    role: "admin",
    channel: { kind: "direct", origin: "http://fixture.example" },
  } as const;
  const withRemote = (changes: object) => ({ ...status, remote: { ...remote, ...changes } }) as StatusSnapshot;
  expect(canDeleteRecentRecords(status)).toBe(true);
  expect(canDeleteRecentRecords(withRemote({}))).toBe(true);
  for (const changes of [
    { role: "view" },
    { channel: { kind: "offline" } },
    { channel: { kind: "relay" } },
    { frozen: true },
    { switching: true },
    { recovery: "switch" },
    { binding_error: "damaged" },
  ])
    expect(canDeleteRecentRecords(withRemote(changes))).toBe(false);
});

test("an access refusal withdraws every cached section even if another request succeeds late", () => {
  const stale = { ...empty, pending: 4, recent, reads: 7, hour: recent };
  const success = { status: "fulfilled", value: recent } as const;
  for (const reason of [new RequestError(401), new RequestError(403), new RequestError(0, "permission_denied")]) {
    const data = mergePanelReads(
      stale,
      day,
      now,
      {
        current: { status: "fulfilled", value: null },
        hour: success,
        recent: { status: "rejected", reason },
        reads: { status: "fulfilled", value: 9 },
        pending: { status: "fulfilled", value: 3 },
      },
      "en",
    );
    expect(data.recent).toBeUndefined();
    expect(data.hour).toBeUndefined();
    expect(data.reads).toBe(0);
    expect(data.pending).toBe(0);
    expect(data.recentError).toBeTruthy();
  }
});
