// Measure from selection through the first verified PCM callback. No audio device is opened.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, simulate } from "./fixture.ts";
import { phone, rate, syntheticVoice } from "./media.ts";
import { Authorization, newKey, Reader, stage } from "./recall.ts";

const { media, pcm } = phone(syntheticVoice(), 60);
const policy = process.argv.includes("--start-early") ? "start-early" : "combined";
const playerArg = process.argv.indexOf("--mac-player");
if (playerArg !== -1 && (!process.argv[playerArg + 1] || policy !== "combined"))
  throw Error("supply the compiled PlayerProbe, without --start-early");
const player = playerArg === -1 ? null : Bun.spawn([process.argv[playerArg + 1]], {
  stdin: "pipe", stdout: "pipe", stderr: "inherit",
});
const response = player?.stdout.getReader();
async function acknowledge() {
  const deadline = setTimeout(() => player?.kill(), 10_000);
  try {
    const ack = await response!.read();
    assert(!ack.done && ack.value.length === 1 && ack.value[0] === 1, "player did not accept the WAV");
  } finally { clearTimeout(deadline); }
}
const stats = (series: number[]) => {
  const sorted = series.slice().sort((a, b) => a - b);
  const at = (fraction: number) => Math.round(sorted[Math.ceil(sorted.length * fraction) - 1]);
  return { median: at(.5), p95: at(.95), max: at(1) };
};
async function run(whole: boolean, mbps: number, rtt: number, count: number, continuous: boolean) {
  await simulate(async (store, net) => {
    const permit = new Authorization(fixture()).current;
    const key = newKey();
    net.fault = whole ? "whole" : "normal";
    const receipt = await stage(store, media, key, permit);
    const ready: number[] = [], bytes: number[] = [], calls: number[] = [], completed: number[] = [], loaded: number[] = [];
    let under2s = 0, failures = 0;
    net.mbps = mbps;
    net.rtt = rtt;
    // Each trial starts without media cache, including both sides of the 30 s boundary.
    for (let trial = 0; trial < count; trial++) {
      const at = Math.floor(rate * (trial / (count - 1)) * 56);
      const selection = { first: at, end: at + 4 * rate };
      const reader = new Reader(store, key, policy);
      const parts: Buffer[] = [];
      const start = performance.now();
      let first = -1;
      const receiptStats = await reader.play({ permit, receipt, selection }, data => {
        if (first === -1) first = performance.now() - start;
        parts.push(Buffer.from(data));
      }, 12_000).catch(() => null);
      if (!receiptStats) { failures++; continue; }
      const window = Buffer.concat(parts);
      assert(window.equals(pcm.subarray(2 * at, 2 * selection.end)));
      if (player) {
        player.stdin.write(window);
        await player.stdin.flush();
        await acknowledge();
        loaded.push(performance.now() - start);
      }
      assert(first >= 0);
      if (first < 2_000) under2s++;
      ready.push(first);
      completed.push(receiptStats.completeMS);
      bytes.push(receiptStats.bytes);
      calls.push(receiptStats.requests);
    }
    assert(ready.length > 0);
    console.log(JSON.stringify({ policy, whole, mbps, rtt, count, objects: net.puts, under2s, failures, firstPCMms: stats(ready),
      allPCMms: stats(completed), acceptedBytes: stats(bytes), get: stats(calls),
      ...(player && { playerLoadedMS: stats(loaded), loadedUnder2s: loaded.filter(ms => ms < 2_000).length }) }));
    if (continuous) {
      // A sink consumes samples at wall-clock speed. Measure gaps in delivery separately
      // from the initial wait. This does not measure a speaker, CoreAudio or Bluetooth.
      const selection = { first: Math.floor(rate * 17.9), end: Math.floor(rate * 47.9) };
      const frames: Buffer[] = [];
      let lastEnd = 0;
      const gaps: number[] = [];
      const metrics = await new Reader(store, key, policy).play({ permit, receipt, selection }, async (data, signal) => {
        const now = performance.now();
        if (lastEnd) gaps.push(Math.max(0, now - lastEnd));
        frames.push(Buffer.from(data));
        lastEnd = now + 1000 * data.length / (2 * rate);
        await delay(1000 * data.length / (2 * rate), undefined, { signal });
      }, 12_000);
      assert(Buffer.concat(frames).equals(pcm.subarray(2 * selection.first, 2 * selection.end)));
      console.log(JSON.stringify({ policy, whole, mbps, rtt, seconds: 30, callbacks: frames.length, gapsOver50ms: gaps.filter(x => x > 50).length,
        worstGapMS: Math.round(Math.max(0, ...gaps)), requests: metrics.requests, firstPCMms: Math.round(metrics.firstReadyMS) }));
    }
  });
}
if (player) {
  try {
    await acknowledge(); // app already open, no cached media
    await run(false, 5, 80, 100, false);
    await run(false, 1, 250, 24, false);
    await run(true, 1, 250, 24, false);
    await player.stdin.end();
    assert.equal(await player.exited, 0);
  } finally { if (player.exitCode == null) player.kill(); }
} else if (policy === "start-early") {
  await run(false, 1, 250, 24, true);
  await run(false, 5, 80, 100, true);
} else {
  await run(false, 5, 80, 100, true);
  await run(true, 5, 80, 100, true);
  await run(false, 1, 250, 24, false);
  await run(true, 1, 250, 24, true);
}
