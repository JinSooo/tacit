import { expect, test } from "bun:test";
import { TRANSCRIPTION_PRESETS, transcriptText, transcriptionURL } from "./transcription-presets.ts";
import { androidTranscriptionPresets, macTranscriptionPresets, targets } from "./generate-transcription-presets.ts";
import fixture from "../../schema/fixtures/transcription-requests.json";

test("cloud transcription presets are the three agreed providers with usable defaults", () => {
  expect(TRANSCRIPTION_PRESETS.map(p => p.id)).toEqual(["dashscope", "siliconflow", "openai-compatible"]);
  for (const preset of TRANSCRIPTION_PRESETS) {
    expect(preset.max_seconds).toBeGreaterThan(0);
    expect(preset.max_bytes).toBeGreaterThan(0);
    if (preset.id === "openai-compatible") {
      expect([preset.base_url, preset.model, preset.key_url ?? ""]).toEqual(["", "", ""]);
      continue;
    }
    const base = preset.workspace_placeholder ? preset.base_url.replace(preset.workspace_placeholder, "synthetic-42") : preset.base_url;
    expect(new URL(base).protocol).toBe("https:");
    expect(new URL(preset.key_url!).protocol).toBe("https:");
    expect(preset.model).not.toBeEmpty();
  }
});

test("shared request fixtures agree with the reference URL and text rules", () => {
  const wav = Buffer.from(fixture.audio.wav_base64, "base64");
  expect(wav.subarray(0, 4).toString()).toBe("RIFF");
  expect(wav.readUInt32LE(24)).toBe(fixture.audio.sample_rate);
  expect(wav.length).toBe(44 + fixture.audio.pcm16.length * 2);
  expect(fixture.audio.pcm16.map((_, i) => wav.readInt16LE(44 + i * 2))).toEqual(fixture.audio.pcm16);
  for (const sample of fixture.requests) {
    const preset = TRANSCRIPTION_PRESETS.find(p => p.id === sample.preset)!;
    expect(transcriptionURL(preset.protocol, sample.base_url)).toBe(sample.expect.url);
    const response = sample.response as { text?: string; choices?: { message: { content: string } }[] };
    const raw = response.choices?.[0]?.message.content ?? response.text ?? "";
    expect(transcriptText(raw)).toBe(sample.text);
  }
});

test("generated Mac and Android presets match the source", async () => {
  expect(await Bun.file(targets.android).text()).toBe(androidTranscriptionPresets);
  expect(await Bun.file(targets.mac).text()).toBe(macTranscriptionPresets);
});
