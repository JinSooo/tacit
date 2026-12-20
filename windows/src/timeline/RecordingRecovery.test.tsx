import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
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
const { RecoveryDialog } = await import("./RecordingRecovery");
const { listed, speechSeconds } = await import("./recovery");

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
