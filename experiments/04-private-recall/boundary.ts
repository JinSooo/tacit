// A real HTTP response, FFmpeg and a wall-clock consumer, without an audio device.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, simulate } from "./fixture.ts";
import { phone, rate } from "./media.ts";
import { Authorization, newKey, Reader, stage, type Scheduling } from "./recall.ts";

const { media, pcm } = phone(undefined, 60);
const early = Math.floor(rate * 56 / 23);
const late = Math.floor(rate * 11 / 23 * 56);
type Mode = "range" | "whole" | "whole-adapted" | "changed";

async function check(mode: Mode, policy: Scheduling, first: number, seconds = 4) {
  // Every trial starts a fresh connection. A previous fallback must not
  // teach this trial's client that the service has stopped honoring Range.
  return simulate(async (store, net) => {
    const permit = new Authorization(fixture()).current, key = newKey();
    if (mode === "whole") {
      // Old, full 30-second groups written on a warmed range connection.
      const prior = new Authorization(fixture()).current;
      await stage(store, { ...media, groups: [[media.groups[0][0]]] }, key, prior);
      assert.equal(store.wholeOnly, false);
    }
    if (mode === "whole-adapted") net.fault = "whole";
    const previous = net.puts;
    const receipt = await stage(store, media, key, permit);
    const objects = net.puts - previous;
    assert.equal(objects, mode === "whole-adapted" ? 12 : mode === "whole" ? 2 : 3);
    assert.equal(store.wholeOnly, mode === "whole-adapted");
    net.mbps = 1;
    net.rtt = 250;
    net.fault = mode === "range" ? "normal" : "whole";
    const selection = { first, end: first + seconds * rate };
    const chunks: Buffer[] = [];
    let previousEnd = 0, worstGap = 0;
    const reads = net.reads;
    const stats = await new Reader(store, key, policy).play({ receipt, selection, permit }, async (audio, signal) => {
      const now = performance.now(), duration = 1_000 * audio.length / (2 * rate);
      if (previousEnd) worstGap = Math.max(worstGap, now - previousEnd);
      chunks.push(Buffer.from(audio));
      previousEnd = now + duration;
      await delay(duration, undefined, { signal });
    });
    assert(Buffer.concat(chunks).equals(pcm.subarray(2 * first, 2 * selection.end)));
    assert.equal(stats.requests, seconds === 60 ? objects : 2);
    assert.equal(net.reads - reads, stats.requests);
    assert.equal(net.puts, previous + objects);
    if (mode === "changed" || mode === "whole") {
      assert.equal(chunks.length, seconds === 60 ? 3 : 2, "start the verified first part while the next group fills");
      const limit = mode === "whole" ? 14_000 : seconds === 60 ? 5_500 : 7_000;
      assert(stats.firstReadyMS < limit, "waiting for the entire second object defeats early playback");
    }
    if (mode === "range" || mode === "whole-adapted") {
      assert(stats.bytes < 310_000);
      assert.equal(chunks.length, 2, "ordinary playback should not wait for the second response");
      assert(stats.firstReadyMS < 2_000);
    }
    console.log(JSON.stringify({ mode, policy, objects, first, seconds, mbps: net.mbps, rtt: net.rtt, bytes: stats.bytes,
      exact: true, firstMS: Math.round(stats.firstReadyMS), gapMS: Math.round(worstGap), chunks: chunks.length }));
    return worstGap;
  });
}

const gaps: number[] = [];
for (const policy of ["combined", "start-early"] as const) {
  gaps.push(await check("changed", policy, early));
  gaps.push(await check("changed", policy, Math.floor(rate * 1.78)));
  gaps.push(await check("changed", policy, 0, 60));
  for (const mode of ["range", "whole-adapted"] as const) {
    gaps.push(await check(mode, policy, early));
    gaps.push(await check(mode, policy, late));
  }
  gaps.push(await check("whole", policy, late));
}
assert(Math.max(...gaps) < 50, "gap in playback");
