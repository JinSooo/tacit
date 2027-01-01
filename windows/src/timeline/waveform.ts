/** Peak levels (0–1) of a 16-bit PCM WAV, `buckets` bars. Anything else draws a flat line. */
export function waveformPeaks(wav: Uint8Array, buckets = 64): number[] {
  const flat = Array.from({ length: buckets }, () => 0.15);
  if (wav.length < 48 || String.fromCharCode(...wav.subarray(0, 4)) !== "RIFF") return flat;
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let position = 12;
  while (position + 8 <= wav.length) {
    const id = String.fromCharCode(...wav.subarray(position, position + 4));
    const size = view.getUint32(position + 4, true);
    if (id === "data") {
      const count = Math.floor(Math.min(size, wav.length - position - 8) / 2);
      if (!count) return flat;
      const per = Math.max(1, Math.floor(count / buckets));
      const peaks = Array.from({ length: buckets }, (_, bucket) => {
        let peak = 0;
        for (let i = bucket * per; i < Math.min(count, (bucket + 1) * per); i++)
          peak = Math.max(peak, Math.abs(view.getInt16(position + 8 + i * 2, true)));
        return peak / 32768;
      });
      const loudest = Math.max(...peaks, 0.01);
      return peaks.map((peak) => Math.max(0.08, peak / loudest));
    }
    position += 8 + size + (size & 1);
  }
  return flat;
}
