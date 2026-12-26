import { afterAll, beforeAll, beforeEach, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { act } from "react";
import type { RecoverableRecording, RecoveryDay } from "../api";
import { byText, click, installDom, removeDom, render, settle } from "../testing";

const asked: [string, string[]][] = [];
let refuse: string | undefined;
mock.module("../api", () => ({
  api: {
    retryRecovery: async (scope: string, { clips }: RecoverableRecording) => {
      asked.push([scope, clips.map(clip => clip.segment.file)]);
      if (refuse) throw refuse;
    },
  },
}));
const { RecoveryDialog, RecoveryNotice, useRecoverySheet } = await import("./RecordingRecovery");
const { expiringOn, forTarget, listed, speechSeconds } = await import("./recovery");
const { toDayKey, formatReadingDate } = await import("../dates");

const clip = (file: string, from: string, to: string, track: "mic" | "sys" = "mic") =>
  ({ segment: { file, track, t_start: `2026-01-01T${from}Z`, t_end: `2026-01-01T${to}Z`, dbfs: -22 }, fingerprint: file });
const recording = (id: string, ...clips: ReturnType<typeof clip>[]): RecoverableRecording =>
  ({ id, version: id, reason: "skipped", start: clips[0].segment.t_start, end: clips.at(-1)!.segment.t_end, clips });
const day: RecoveryDay = { scope: "fixture-PC", recordings: [
  recording("morning", clip("a", "09:00:00", "09:01:00"), clip("b", "09:00:30", "09:02:00", "sys")),
  recording("evening", clip("c", "18:00:00", "18:00:05"), clip("d", "18:10:00", "18:10:20")),
  recording("cough", clip("e", "12:00:00", "12:00:02")),
] };

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => { asked.length = 0; refuse = undefined; });

test("only an earlier local start day that is missing from the selected list and meetings can be urgent", () => {
  const now = new Date(2026, 0, 8, 9).getTime(), today = toDayKey(new Date(now));
  const failed = (id: string, date: number, hour = 4) => {
    const start = new Date(2026, 0, date, hour).toISOString(), end = new Date(Date.parse(start) + 9000).toISOString();
    return { ...recording(id, clip(id, "01:00:00", "01:00:09")), start, end, reason: "failed" as const };
  };
  const data: RecoveryDay = {
    scope: "local", recordings: [failed("listed", 6)],
    meetings: [{ id: "overnight", phase: "failed", start: failed("overnight", 7).start, end: new Date(now).toISOString() }],
    expiring: [
      ...[failed("listed", 6), failed("overnight", 7), failed("today", 8), day.recordings[0],
        { ...day.recordings[2], reason: "failed" as const }].map(recording => ({ recording, deadline: now + 1 })),
      { recording: failed("already-due", 5), deadline: now },
      { recording: failed("later", 7), deadline: now + 5000 },
      { recording: failed("first", 6, 23), deadline: now + 1000 },
      { recording: failed("same-day", 6), deadline: now + 3500 },
    ],
  };
  const target = expiringOn(data, today, now, new Set())!;
  expect(target).toEqual({ day: "2026-01-06", ids: new Set(["first", "same-day"]), deadline: now + 1000 });
  expect(forTarget(data, target, now + 1000).recordings.map(row => row.id)).toEqual(["same-day"]);
  expect(expiringOn(data, today, now, target.ids)?.day).toBe("2026-01-07");
  expect(expiringOn(data, today, now + 5000, new Set())).toBeUndefined();
  expect(expiringOn(data, "2026-01-07", now, new Set())).toBeUndefined();
});

test("expiry selection stops on changed audio, loss of permission or a different device", async () => {
  const start = new Date(Date.now() - 6 * 86_400_000).toISOString();
  const item = { ...day.recordings[0], start, reason: "failed" as const };
  const today = toDayKey(), due = Date.now() + 60_000;
  function reader(scope: string, allow = true, row = item) {
    return <Reader data={{ scope, recordings: [], expiring: [{ recording: row, deadline: due }] }} allowed={allow} />;
  }
  function Reader({ data, allowed }: { data: RecoveryDay; allowed: boolean }) {
    const sheet = useRecoverySheet(today, today, data, allowed);
    return <>
      {sheet.notice && <RecoveryNotice target={sheet.notice} open={() => sheet.open(sheet.notice)}
        range={() => ({ from: new Date(), to: new Date() })} lang="zh" />}
      {sheet.selected && <RecoveryDialog day={sheet.selected} target={sheet.target} close={sheet.close} lang="zh" changed={() => {}} />}
    </>;
  }
  const view = await render(reader("local"));
  try {
    expect(view.container.textContent).toContain(formatReadingDate(new Date(item.start), "zh"));
    expect(view.container.textContent).toContain("有 1 段录音没能转写，原声将于");
    await click(view.container.querySelector("button.notice"));
    await click(byText(view.container, "button", "转写…"));
    expect(view.container.textContent).toContain("转写这段录音？");
    const changed = { ...item, clips: item.clips.map(clip => ({ ...clip, fingerprint: "replaced" })) };
    await act(async () => view.rerender(reader("local", true, changed)));
    expect(view.container.textContent).not.toContain("转写这段录音？");
    await act(async () => view.rerender(reader("local", false)));
    expect(view.container.textContent).toBe("");
    await act(async () => view.rerender(reader("local")));
    expect(view.container.querySelector("button.notice")).toBeNull();
    await act(async () => view.rerender(reader("another")));
    await click(view.container.querySelector("button.notice"));
    await click(byText(view.container, "button", "转写…"));
    await act(async () => view.rerender(reader("other", false)));
    expect(view.container.querySelector("dialog")).toBeNull();
    expect(asked).toEqual([]);
  } finally { await view.unmount(); }
});

test("an open selection loses only the expired row at each deadline without a new listing", async () => {
  const now = new Date(2026, 0, 8, 9).getTime(), today = toDayKey(new Date(now));
  const start = new Date(2026, 0, 1, 9).toISOString();
  const data: RecoveryDay = { scope: "local", recordings: [], expiring: day.recordings.slice(0, 2).map((row, i) => ({
    recording: { ...row, start, reason: "failed" }, deadline: now + (i + 1) * 60_000,
  })) };
  function Reader() {
    const sheet = useRecoverySheet(today, today, data, true);
    return <button onClick={() => sheet.open(sheet.notice)}>
      {sheet.selected ? sheet.selected.recordings.map(row => row.id).join(",") : sheet.notice?.ids.size}
    </button>;
  }
  setSystemTime(now);
  let tick: (() => void) | undefined;
  const schedule = window.setTimeout.bind(window);
  const timer = spyOn(window, "setTimeout").mockImplementation((callback, delay, ...args) => {
    if (delay !== 60_000 || typeof callback !== "function") return schedule(callback, delay, ...args);
    tick = () => callback();
    return 128;
  });
  try {
    const view = await render(<Reader />);
    try {
      expect(view.container.textContent).toBe("2");
      await click(view.container.querySelector("button"));
      expect(view.container.textContent).toBe("morning,evening");
      for (const [seconds, remaining] of [[60, "evening"], [120, ""]] as const) {
        const fire = tick;
        tick = undefined;
        setSystemTime(now + seconds * 1000);
        await act(async () => fire!());
        expect(view.container.textContent).toBe(remaining);
      }
      expect(tick).toBeUndefined();
      expect(asked).toBeEmpty();
    } finally { await view.unmount(); }
  } finally { timer.mockRestore(); setSystemTime(); }
});

test("speech heard on both tracks counts once, and a few seconds of sound are not listed", () => {
  expect(speechSeconds(day.recordings[0])).toBe(120);
  expect(listed(day).recordings.map(item => item.id)).toEqual(["morning", "evening"]);
  expect(listed(day).brief).toBe(1);
  expect(listed()).toEqual({ recordings: [], brief: 0 });
});

async function open() {
  let changed = 0;
  const view = await render(<RecoveryDialog day={day} lang="en" close={() => {}} changed={() => { changed++; }} />);
  return { ...view, changes: () => changed, rows: () => [...view.container.querySelectorAll(".recovery > li")] };
}

test("the newest recording comes first, and a clip can be left out before transcribing", async () => {
  const view = await open();
  expect(view.rows()).toHaveLength(2);
  expect(view.rows()[0].textContent).toContain("Speech 25 sec, Voice not recognized");
  expect(view.container.textContent).toContain("1 more with only a few seconds of sound isn’t listed.");
  await click(view.rows()[0].querySelector(".recovery-title"));
  const boxes = view.rows()[0].querySelectorAll<HTMLInputElement>("input[type=checkbox]");
  expect(boxes).toHaveLength(2);
  await act(async () => boxes[0].click());
  await click(byText(view.rows()[0], "button", "Transcribe…"));
  expect(asked).toEqual([]);
  expect(view.container.textContent).toContain("downloads a model of about 574 MB");
  await click(byText(view.container, "dialog:last-of-type .button.primary", "Transcribe"));
  await settle();
  expect(asked).toEqual([["fixture-PC", ["d"]]]);
  expect(view.rows()).toHaveLength(1);
  expect(view.container.textContent).toContain("Transcribed and added to this day.");
  expect(view.changes()).toBe(1);
  await view.unmount();
});

test("a recording that could not be handled stays, with the reason", async () => {
  refuse = "recovery_pending";
  const view = await open();
  await click(byText(view.rows()[1], "button", "Transcribe…"));
  await click(byText(view.container, "dialog:last-of-type .button.primary", "Transcribe"));
  await settle();
  expect(view.rows()).toHaveLength(2);
  expect(view.container.textContent).toContain("The transcript is waiting for confirmation from the background service.");
  await view.unmount();
});

test("the recovery sheet shows loading before it can tell whether the day is empty", async () => {
  const dialog = (loaded?: RecoveryDay) => <RecoveryDialog day={loaded} lang="zh" close={() => {}} changed={() => {}} />;
  const view = await render(dialog());
  try {
    expect(view.container.textContent).toContain("正在读取…");
    expect(view.container.textContent).not.toContain("这一天没有要处理的录音");
    await act(async () => view.rerender(dialog({ scope: "fictional", recordings: [] })));
    expect(view.container.textContent).toContain("这一天没有要处理的录音");
  } finally { await view.unmount(); }
});

test("a failed model verification explains that retrying transcription downloads it again", async () => {
  refuse = "recovery_model_checksum";
  const view = await open();
  try {
    await click(byText(view.rows()[1], "button", "Transcribe…"));
    await click(byText(view.container, "dialog:last-of-type .button.primary", "Transcribe"));
    expect(view.container.textContent).toContain("Couldn't verify the model. Retry transcription to download it again.");
    expect(view.rows()).toHaveLength(2);
  } finally { await view.unmount(); }
});

test("English recovery and timeline clocks use the non-English system region", async () => {
  const { formatTime } = await import("../i18n");
  const { dateTimeSecondsFormatter } = await import("../dates");
  const value = new Date(2026, 0, 6, 17, 45, 12);
  const end = new Date(2026, 0, 6, 17, 46, 15);
  const sample = { ...clip("fixture", "00:00:00", "00:01:00") };
  sample.segment.t_start = value.toISOString();
  sample.segment.t_end = end.toISOString();
  Object.defineProperty(navigator, "language", { configurable: true, value: "de-DE" });
  try {
    expect(formatTime(value.toISOString(), "en")).toBe("17:45");
    expect(dateTimeSecondsFormatter("en", true).format(value)).toBe("17:45:12");
    const view = await render(<RecoveryDialog day={{ scope: "fixture", recordings: [recording("single", sample)] }}
      lang="en" close={() => {}} changed={() => {}} />);
    try {
      expect(view.container.querySelector(".recovery-title")?.textContent).toContain("17:45–17:46");
      await click(view.container.querySelector(".recovery-title"));
      expect(view.container.textContent).toContain("17:45:12");
    } finally { await view.unmount(); }
  } finally { Reflect.deleteProperty(navigator, "language"); }
});
