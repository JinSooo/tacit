import { expect, test } from "bun:test";
import { waveformPeaks } from "./waveform";

const wav = (() => {
  const bytes = new Uint8Array(44 + 16);
  const view = new DataView(bytes.buffer);
  [..."RIFF"].forEach((c, i) => {
    bytes[i] = c.charCodeAt(0);
  });
  view.setUint32(4, 52, true);
  [..."WAVEfmt "].forEach((c, i) => {
    bytes[8 + i] = c.charCodeAt(0);
  });
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true);
  [..."data"].forEach((c, i) => {
    bytes[36 + i] = c.charCodeAt(0);
  });
  view.setUint32(40, 16, true);
  for (let i = 0; i < 8; i++) view.setInt16(44 + i * 2, i < 4 ? 1000 : 20000, true);
  return bytes;
})();
test("the waveform follows the loudness of the clip and falls back to a flat line for anything else", () => {
  const peaks = waveformPeaks(wav, 2);
  expect(peaks.length).toBe(2);
  expect(peaks[1]).toBe(1);
  expect(peaks[0]).toBeLessThan(0.1 + 0.001);
  expect(waveformPeaks(new Uint8Array([1, 2, 3]), 4)).toEqual([0.15, 0.15, 0.15, 0.15]);
});
