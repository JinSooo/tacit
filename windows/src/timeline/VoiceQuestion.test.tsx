import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";

const calls: string[] = [];
let failNextSample = false;
let resolution: Promise<void> | undefined;
// 16-bit PCM WAV, 8 samples: a quiet half and a loud half.
const wav = (() => {
  const bytes = new Uint8Array(44 + 16);
  const view = new DataView(bytes.buffer);
  [..."RIFF"].forEach((c, i) => { bytes[i] = c.charCodeAt(0); });
  view.setUint32(4, 52, true);
  [..."WAVEfmt "].forEach((c, i) => { bytes[8 + i] = c.charCodeAt(0); });
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, 16000, true);
  [..."data"].forEach((c, i) => { bytes[36 + i] = c.charCodeAt(0); });
  view.setUint32(40, 16, true);
  for (let i = 0; i < 8; i++) view.setInt16(44 + i * 2, i < 4 ? 1000 : 20000, true);
  return bytes;
})();

mock.module("../api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    voiceSample: async (id: string) => {
      calls.push("sample:" + id);
      if (failNextSample) { failNextSample = false; throw new Error("temporarily unavailable"); }
      return { mime: "audio/wav", data: btoa(String.fromCharCode(...wav)) };
    },
    voiceResolved: async () => { calls.push("nudge"); },
    resolve: async (id: string, action: string) => { calls.push(`resolve:${id}:${action}`); return resolution; },
  },
}));
const { VoiceQuestion, waveformPeaks } = await import("./VoiceQuestion");

beforeAll(() => {
  installDom();
  (URL as unknown as { createObjectURL: () => string }).createObjectURL = () => "blob:sample";
  (URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => {};
});
afterAll(removeDom);

const item = {
  id: "q1", kind: "voice" as const,
  payload: {
    speaker_id: "new", label: "Voice N", conversations: 3, seconds: 187,
    samples: [{ id: "s1", mime: "audio/wav", at: "2026-11-27T10:00:00+08:00", said: "Let’s review the plan" }, { id: "s2", mime: "audio/wav" }],
    samples_pending: false,
  },
};

test("the question lists what was heard, fetches each sample, and says what was said when it is known", async () => {
  calls.length = 0;
  const view = await render(<VoiceQuestion item={item} lang="en" done={() => {}} />);
  await settle(50);
  const text = view.container.textContent ?? "";
  expect(text).toContain("Is this your voice?");
  expect(text).toContain("Spoke for 3 min across 3 conversations");
  expect(text).toContain("said: Let’s review the plan");
  expect(calls.filter(call => call.startsWith("sample:"))).toEqual(["sample:s1", "sample:s2"]);
  expect(view.container.querySelectorAll(".play-button").length).toBe(2);
  expect(view.container.querySelectorAll("button.play-button:not([disabled])").length).toBe(2);
  await view.unmount();
});

test("there are two answers, and either lets the waiting recordings go on", async () => {
  for (const [label, action] of [["It’s me", "me"], ["Not me", "ignore"]]) {
    calls.length = 0;
    let finished = 0;
    const view = await render(<VoiceQuestion item={item} lang="en" done={() => { finished++; }} />);
    await settle(20);
    expect([...view.container.querySelectorAll(".question-actions button")].map(button => button.textContent)).toEqual(["It’s me", "Not me"]);
    await click(byText(view.container, "button", label));
    expect(calls.slice(-2)).toEqual([`resolve:q1:${action}`, "nudge"]);
    expect(finished).toBe(1);
    await view.unmount();
  }
});

test("an old recording without samples says so; a pending sample says it is coming; Chinese uses the Mac's words", async () => {
  const none = await render(<VoiceQuestion item={{ ...item, payload: { ...item.payload, samples: [] } }} lang="zh" done={() => {}} />);
  await settle(20);
  expect(none.container.textContent).toContain("录音已经过了保留期，听不到了。");
  expect(none.container.textContent).toContain("3 段对话里说了 3 分钟");
  await none.unmount();
  const coming = await render(<VoiceQuestion item={{ ...item, payload: { ...item.payload, samples: [], samples_pending: true } }} lang="en" done={() => {}} />);
  await settle(20);
  expect(coming.container.textContent).toContain("The sample will be available when the device that recorded it connects.");
  await coming.unmount();
});

test("the waveform follows the loudness of the clip and falls back to a flat line for anything else", () => {
  const peaks = waveformPeaks(wav, 2);
  expect(peaks.length).toBe(2);
  expect(peaks[1]).toBe(1);
  expect(peaks[0]).toBeLessThan(0.1 + 0.001);
  expect(waveformPeaks(new Uint8Array([1, 2, 3]), 4)).toEqual([0.15, 0.15, 0.15, 0.15]);
});

test("Play retries a failed sample and starts playback once it arrives", async () => {
  failNextSample = true;
  calls.length = 0;
  const originalPlay = HTMLMediaElement.prototype.play;
  const play = mock(async () => {});
  HTMLMediaElement.prototype.play = play;
  const view = await render(<VoiceQuestion item={{ ...item, payload: { ...item.payload, samples: item.payload.samples.slice(0, 1) } }}
    lang="en" done={() => {}} />);
  try {
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe("Couldn't load the sample");
    const button = view.container.querySelector<HTMLButtonElement>(".play-button")!;
    expect(button.disabled).toBe(false);
    await click(button);
    expect(calls).toEqual(["sample:s1", "sample:s1"]);
    expect(play).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("[role=alert]")).toBeNull();
  } finally { await view.unmount(); HTMLMediaElement.prototype.play = originalPlay; }
});

test("a playable sample reports a playback failure separately from fetching it", async () => {
  const oldPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = async () => { throw new Error("unsupported media"); };
  const view = await render(<VoiceQuestion item={item} lang="en" done={() => {}} />);
  try {
    await click(view.container.querySelector(".play-button"));
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe("Couldn't play the sample");
  } finally { await view.unmount(); HTMLMediaElement.prototype.play = oldPlay; }
});

test("voice confirmation shows progress only if the answer takes a moment", async () => {
  const slow = deferred<void>();
  resolution = slow.promise;
  const view = await render(<VoiceQuestion item={item} lang="en" done={() => {}} />);
  try {
    await click(byText(view.container, "button", "Not me"));
    expect(view.container.querySelector("[role=status]")).toBeNull();
    await settle(380);
    expect(view.container.querySelector("[role=status]")?.getAttribute("aria-label")).toBe("Loading…");
    await act(async () => slow.resolve());
  } finally { await view.unmount(); resolution = undefined; }
});
