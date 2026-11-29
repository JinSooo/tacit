import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { byText, click, installDom, removeDom, render, settle } from "./testing";

const calls: string[] = [];
const speakers = [
  { id: "me-old", label: "Voice A", name: null, is_me: false, confirmed: false, conversations: 1, seconds: 5 },
  { id: "lin", label: "Voice B", name: "Ms. Lin", is_me: false, confirmed: true, conversations: 4, seconds: 410 },
  { id: "busy", label: "说话人 C", name: null, is_me: false, confirmed: false, conversations: 3, seconds: 90 },
];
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

mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    speakers: async () => speakers,
    voiceSample: async (id: string) => { calls.push("sample:" + id); return { mime: "audio/wav", data: btoa(String.fromCharCode(...wav)) }; },
    voiceResolved: async () => { calls.push("nudge"); },
    resolve: async (id: string, action: string, values?: { name?: string; target?: string }) => {
      calls.push(`resolve:${id}:${action}:${values?.name ?? values?.target ?? ""}`);
    },
    icon: async () => null,
  },
}));
const { VoiceQuestion, waveformPeaks, matchCandidates } = await import("./VoiceQuestion");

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
  expect(view.container.querySelector('option[value="busy"]')?.textContent).toBe("Speaker C, 3 conversations");
  expect(calls.filter(call => call.startsWith("sample:"))).toEqual(["sample:s1", "sample:s2"]);
  expect(view.container.querySelectorAll(".play-button").length).toBe(2);
  expect(view.container.querySelectorAll("button.play-button:not([disabled])").length).toBe(2);
  await view.unmount();
});

test("“It’s me” resolves the voice and asks for the waiting recordings to be transcribed", async () => {
  calls.length = 0;
  let finished = 0;
  const view = await render(<VoiceQuestion item={item} lang="en" done={() => { finished++; }} />);
  await settle(20);
  await click(byText(view.container, "button", "It’s me"));
  await settle(20);
  expect(calls).toContain("resolve:q1:me:");
  expect(calls).toContain("nudge");
  expect(finished).toBe(1);
  await view.unmount();
});

test("a name that already belongs to someone merges into that person; a new name renames", async () => {
  calls.length = 0;
  const view = await render(<VoiceQuestion item={item} lang="en" done={() => {}} />);
  await settle(20);
  const enter = async (name: string) => {
    await click(byText(view.container, "button", "Enter a name"));
    const input = document.querySelector<HTMLInputElement>("input[aria-label=Name]")!;
    // happy-dom does not turn a dispatched input event into React's onChange, so call the handler React attached.
    const props = (input as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[Object.keys(input).find(key => key.startsWith("__reactProps"))!];
    await act(async () => { props.onChange({ target: { value: name } }); });
    await click(document.querySelector("dialog button[type=submit]"));
    await settle(20);
  };
  await enter("Ms. Lin");
  await enter("Mr. Park");
  expect(calls.filter(call => call.startsWith("resolve"))).toEqual(["resolve:q1:merge_into:lin", "resolve:q1:rename:Mr. Park"]);
  await view.unmount();
});

test("an old recording without samples says so; a pending sample says it is coming; Chinese uses the Mac's words", async () => {
  const none = await render(<VoiceQuestion item={{ ...item, payload: { ...item.payload, samples: [] } }} lang="zh" done={() => {}} />);
  await settle(20);
  expect(none.container.textContent).toContain("录音已经过了保留期，听不到了。");
  expect(none.container.textContent).toContain("3 段对话里说了 3 分钟");
  expect(none.container.querySelector('option[value="busy"]')?.textContent).toBe("说话人 C, 3 段对话");
  expect(byText(none.container, "button", "是我")).toBeTruthy();
  expect(byText(none.container, "button", "填名字")).toBeTruthy();
  expect(byText(none.container, "button", "忽略")).toBeTruthy();
  await none.unmount();
  const coming = await render(<VoiceQuestion item={{ ...item, payload: { ...item.payload, samples: [], samples_pending: true } }} lang="en" done={() => {}} />);
  await settle(20);
  expect(coming.container.textContent).toContain("The sample will be ready shortly.");
  await coming.unmount();
});

test("only people worth matching are offered: named ones, and voices heard often enough", () => {
  const { known, unconfirmed } = matchCandidates(speakers, "new");
  expect(known.map(speaker => speaker.id)).toEqual(["lin"]);
  expect(unconfirmed.map(speaker => speaker.id)).toEqual(["busy"]);
  expect(matchCandidates(speakers, "lin").known).toEqual([]);
});

test("the waveform follows the loudness of the clip and falls back to a flat line for anything else", () => {
  const peaks = waveformPeaks(wav, 2);
  expect(peaks.length).toBe(2);
  expect(peaks[1]).toBe(1);
  expect(peaks[0]).toBeLessThan(0.1 + 0.001);
  expect(waveformPeaks(new Uint8Array([1, 2, 3]), 4)).toEqual([0.15, 0.15, 0.15, 0.15]);
});
