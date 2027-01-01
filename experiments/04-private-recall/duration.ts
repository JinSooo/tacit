// Wall-clock regression checks on disposable synthetic data. Neither client
// credentials nor remote storage are used, even in the restarted process.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { collect, fixture, simulate } from "./fixture.ts";
import { phone, rate } from "./media.ts";
import { Authorization, newKey, Reader, stage, type Receipt } from "./recall.ts";
import { withdraw } from "./transfers.ts";
import { randomID, withFolder, type Store } from "./transport.ts";

async function slowCleanup() {
  await withFolder(async (store, root) => {
    const state = fixture(), key = newKey();
    const piece = { encoded: Buffer.alloc(640, 1), samples: 160, leading: 0 };
    const media = { codec: "float" as const, groups: Array.from({ length: 18 }, () => [piece]) };
    await stage(store, media, key, new Authorization(state).current);
    assert.equal((await readdir(root)).length, 18);
    const removing = { ...state, state: "deleted" as const };
    // The first run has five seconds for 18 x 320 ms. Pass no progress
    // or object IDs back to the next process except via its sealed ledger.
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", [
      'import {withdraw} from "./transfers.ts";',
      'import {Authorization} from "./recall.ts";',
      'import {join} from "node:path";',
      'import {rm} from "node:fs/promises";',
      'import {absent} from "./transport.ts";',
      'import {setTimeout as delay} from "node:timers/promises";',
      'const {local, root, key, removing} = await Bun.stdin.json();',
      'const done = await withdraw({local, async discard(id, signal) {',
      '  await delay(320, undefined, {signal});',
      '  const file = join(root, id);',
      '  await rm(file, {force: true});',
      '  return absent(file);',
      '}}, key, new Authorization(removing).current);',
      'if (done) throw Error("premature completion");',
    ].join("\n")], { cwd: import.meta.dir, stdin: Buffer.from(JSON.stringify({ local: store.local, root, key, removing })),
      stderr: "pipe", stdout: "ignore" });
    assert.equal(await child.exited, 0, await new Response(child.stderr).text());
    const remaining = await readdir(root);
    assert(remaining.length > 0 && remaining.length < 18);
    const replacement = new Authorization({ ...state, version: randomID() }).current;
    await assert.rejects(stage(store, media, key, replacement), /withdrawn/);
    const retried: string[] = [];
    const slow: Store = { ...store, async discard(id, signal) {
      retried.push(id);
      await delay(320, undefined, { signal });
      return store.discard(id, signal);
    } };
    const done = await withdraw(slow, key, new Authorization(removing).current);
    const after = await readdir(root);
    console.log(JSON.stringify({ afterFirst: remaining.length, retried: retried.length, afterRestart: after.length, done }));
    assert(done);
    assert.deepEqual(retried.sort(), remaining.sort());
    assert.equal(after.length, 0);
    await stage(store, { ...media, groups: [[piece]] }, key, replacement);
    assert.equal((await readdir(root)).length, 1);
    // Even one object may need more than the ordinary batch budget.
    const delayed: Store = { ...store, async discard(id, signal) {
      await delay(5_300, undefined, { signal });
      return store.discard(id, signal);
    } };
    const removed = new Authorization({ ...replacement.state, state: "deleted" }).current;
    assert(await withdraw(delayed, key, removed), "a slow first object must be able to make progress");
    assert.deepEqual(await readdir(root), []);
    console.log("Single-object cleanup beyond the batch budget: passed");
  });
}

async function longReadback() {
  const { media, pcm } = phone(undefined, 105);
  await simulate(async (store, net, objects) => {
    const key = newKey();
    const permit = new Authorization({ ...fixture(), playable: [{ first: 0, end: 105 * rate }] }).current;
    net.fault = "whole";
    net.rtt = 250;
    net.mbps = 1;
    let prior: Receipt | undefined;
    for (const retry of [false, true]) {
      const start = performance.now(), before = net.reads;
      try {
        const receipt = await stage(store, media, key, permit);
        assert.equal(net.reads - before, 21);
        assert.equal(net.puts, 21);
        assert.equal(objects.size, 21);
        if (retry) assert.deepEqual(receipt, prior);
        prior = receipt;
      } finally {
        console.log(JSON.stringify({ retry, elapsedMS: Math.round(performance.now() - start), puts: net.puts,
          reads: net.reads - before, objects: objects.size }));
      }
    }
    const selection = { first: 101 * rate, end: 105 * rate };
    const { output } = await collect(new Reader(store, key), { permit, receipt: prior!, selection });
    assert(output.equals(pcm.subarray(2 * selection.first)));
  });
}

// A request which ignores its signal must neither hang the caller nor let a
// late PUT escape the next reconciliation. Release the fake only after checking.
async function interrupted(reason: "expiry" | "cancel" | "stall") {
  await simulate(async (store, net, objects) => {
    const key = newKey(), state = fixture();
    if (reason === "expiry") state.expires = Date.now() + 400;
    const auth = new Authorization(state);
    const media = { codec: "float" as const, groups: [[{ encoded: Buffer.alloc(640, 1), samples: 160, leading: 0 }]] };
    let release!: () => void, began!: () => void, upload!: Promise<void>;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { began = resolve; });
    const blocked: Store = { ...store,
      put(id, bytes, signal) {
        if (reason !== "cancel") return store.put(id, bytes, signal);
        began();
        upload = gate.then(() => store.put(id, bytes, AbortSignal.timeout(3000)));
        return upload;
      },
      async read(...args) { began(); await gate; return store.read(...args); },
    };
    const start = performance.now();
    const task = assert.rejects(stage(blocked, media, key, auth.current),
      { name: reason === "cancel" ? "AbortError" : "TimeoutError" });
    await started;
    if (reason === "cancel") auth.replace({ ...state, account: randomID() });
    let watchdog = false;
    const limit = setTimeout(() => { watchdog = true; release(); }, reason === "stall" ? 33_000 : 1_500);
    try {
      await task;
      assert(!watchdog, "a blocked request ignored " + reason);
      if (reason === "cancel") {
        const removed = new Authorization({ ...state, state: "deleted" }).current;
        assert(!await withdraw(store, key, removed));
        release();
        await upload;
        assert(await withdraw(store, key, removed));
      } else if (reason === "expiry") {
        assert(await withdraw(store, key, new Authorization({ ...state, expires: Date.now() + 3000, state: "deleted" }).current));
      }
      assert.equal(objects.size, 0);
      assert.equal(net.puts, 1);
      console.log(JSON.stringify({ reason, elapsedMS: Math.round(performance.now() - start) }));
    } finally { clearTimeout(limit); release(); }
  });
}

// Let all disposable servers and directories close even if one check fails.
const checks = await Promise.allSettled([
  longReadback(), slowCleanup(), interrupted("expiry"), interrupted("cancel"), interrupted("stall"),
]);
const failures = checks.flatMap(check => check.status === "rejected" ? [check.reason] : []);
if (failures.length) throw new AggregateError(failures, "transfer timing regression");
