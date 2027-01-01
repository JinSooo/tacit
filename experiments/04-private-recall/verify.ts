import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { collect, fixture, simulate, type Fault } from "./fixture.ts";
import { Authorization, type Authority, newKey, Reader, stage, type Grant } from "./recall.ts";
import { withdraw } from "./transfers.ts";
import { decode, otherFixtures, phone, rate } from "./media.ts";
import { service } from "./protocols.ts";
import { digest, loopback, randomID, withFolder, type Store } from "./transport.ts";
import "./recovery.ts";

const { pcm, media } = phone();
const { aac, cut, image } = otherFixtures(pcm);
const clip = (first: number, end: number) => ({ first: Math.round(first * rate), end: Math.round(end * rate) });
const slice = (range: ReturnType<typeof clip>) => pcm.subarray(2 * range.first, 2 * range.end);
const selection = clip(9.25, 13.25);
const checkCount = { exact: 0, refused: 0, cancellations: 0 };

async function noOutput(reader: Reader, grant: Grant, ms?: number) {
  let emitted = 0;
  await assert.rejects(reader.play(grant, () => { emitted++; }, ms));
  assert.equal(emitted, 0);
  checkCount.refused++;
}
async function roundTrip(label: string, store: Store) {
  const key = newKey(), state = fixture(), session = new Authorization(state);
  const reader = new Reader(store, key);
  const receipt = await stage(store, media, key, session.current);
  assert(!receipt.box.includes(state.source));
  const ranges = [selection, clip(29.999, 30.004), clip(30, 35), clip(15.4375, 21.5), clip(60, 61.25),
    clip(29.5, 61.25), clip(0, 61.25), { first: 29 * rate + 37, end: 30 * rate + 23 }];
  const stats = [];
  for (const range of ranges) {
    session.replace({ ...state, playable: [range] });
    const result = await collect(reader, { receipt, selection: range, permit: session.current });
    assert(result.output.equals(slice(range)));
    checkCount.exact++;
    stats.push([result.bytes, result.requests, result.full]);
  }
  for (const range of [clip(3.5, 8), clip(3.5001, 8), clip(29.9, 42.5), clip(0, 61.25)]) {
    session.replace({ ...state, playable: [range] });
    const result = await collect(new Reader(store, key, "start-early"), { receipt, selection: range, permit: session.current });
    assert(result.output.equals(slice(range)));
    checkCount.exact++;
  }
  // Same account and source on a newly constructed reader, only after explicit recovery of key and receipt.
  session.replace({ ...state, playable: [selection] });
  const afterHandoff = await collect(new Reader(store, key), { permit: session.current, receipt: structuredClone(receipt), selection });
  assert(afterHandoff.output.equals(slice(selection)));
  checkCount.exact++;
  const start = 703;
  for (const item of [aac, cut, image]) {
    const piece = item.groups[0][0];
    const original = Buffer.from(piece.encoded);
    const expected = await decode(item.codec, original, piece.samples, piece.leading, AbortSignal.timeout(5000));
    const range = item === image ? { first: 0, end: 1 } : { first: start, end: piece.samples - start };
    const state = fixture();
    state.playable = [range];
    if (item === image) state.track = "screen";
    const session = new Authorization(state);
    const receipt = await stage(store, item, key, session.current);
    const result = await collect(reader, { receipt, permit: session.current, selection: range });
    const size = item === cut ? 4 : 2;
    assert(result.output.equals(item === image ? original : expected.subarray(size * range.first, size * range.end)));
    assert(piece.encoded.equals(original));
    assert.equal(result.requests, 1);
    checkCount.exact++;
  }
  console.log(JSON.stringify({ label, sentence: stats[0], boundary: stats[1], continuous: stats.at(-2),
    sourceUntouched: digest(pcm) === initial }));
}

const initial = digest(pcm);
await withFolder(async (store, root) => {
  await roundTrip("local temporary volume", store);
  const names = await readdir(root);
  assert.equal(names.length, 6);
  for (const name of names) {
    assert.match(name, /^[a-f0-9]{48}$/);
    const ciphertext = await readFile(join(root, name));
    assert(!ciphertext.includes(pcm.subarray(0, 128)));
    assert(!ciphertext.includes(media.groups[0][0].encoded.subarray(0, 128)));
  }
});
for (const kind of ["s3", "webdav"] as const) await service(kind, store => roundTrip("rclone " + kind, store));
// Progress can unblock a verified prefix, never the incomplete following
// object. Hold the final byte back until the sink receives the first prefix.
for (const fault of ["damaged", "cancel"] as const) await simulate(async (store, net) => {
  const key = newKey(), state = fixture(), session = new Authorization(state);
  const receipt = await stage(store, media, key, session.current);
  const selection = clip(3.4, 7.4);
  let release!: () => void, seen = 0, waiting = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  net.fault = "whole";
  const held: Store = {
    ...store,
    async read(name, span, signal, progress) {
      if (++seen === 1) {
        net.rtt = 420;
        return store.read(name, span, signal);
      }
      net.rtt = undefined;
      const result = await store.read(name, span, signal);
      waiting = true;
      progress?.(span.total - 1, span.total);
      await gate;
      if (fault === "damaged") result.body[result.body.length - 1] ^= 1;
      return result;
    },
  };
  const delivered: Buffer[] = [];
  try {
    await assert.rejects(new Reader(held, key).play({ permit: session.current, receipt, selection }, data => {
      assert(waiting);
      delivered.push(Buffer.from(data));
      if (fault === "cancel") session.replace({ ...state, state: "revoked" });
      release();
    }, 3_000), fault === "damaged" ? /object changed/ : { name: "AbortError" });
  } finally { release(); }
  assert.equal(seen, 2);
  assert.equal(delivered.length, 1);
  assert(delivered[0].equals(slice(clip(3.4, 5))));
  if (fault === "damaged") checkCount.refused++; else checkCount.cancellations++;
});

for (const fault of ["normal", "whole", "partial200"] as const) await simulate(async (store, net) => {
  const key = newKey(), state = fixture(), session = new Authorization(state);
  const receipt = await stage(store, media, key, session.current);
  net.fault = fault;
  const at = net.reads;
  const result = await collect(new Reader(store, key), { permit: session.current, receipt, selection: clip(0, 30) });
  assert(result.output.equals(slice(clip(0, 30))));
  assert.equal(result.requests, net.reads - at);
  // The first five seconds also tested range capability on this connection.
  assert.equal(result.requests, fault === "normal" ? 4 : fault === "whole" ? 2 : 3);
  checkCount.exact++;
});

await simulate(async (store, net, objects) => {
  const key = newKey();
  const state = fixture();
  state.playable = [selection];
  const session = new Authorization(state);
  const receipt = await stage(store, media, key, session.current);
  const grant = () => ({ permit: session.current, receipt, selection });
  const reader = new Reader(store, key);
  const before = net.reads;
  for (const replacement of [
    { consent: false }, { state: "private" }, { state: "deleted" }, { state: "pending-removal" },
    { state: "revoked" }, { state: "processing" }, { state: "unknown" }, { expires: 1 },
    { device: randomID() }, { version: randomID() }, { source: randomID() }, { track: "system" },
    { account: randomID() }, { cut: 1 }, { playable: [] }, { playable: [clip(9, 10), clip(11, 14)] },
  ] as Partial<Authority>[]) {
    const old = state;
    session.replace({ ...old, ...replacement });
    await noOutput(reader, grant());
    session.replace(old);
  }
  for (const invalid of [clip(9, 13), clip(9.25, 13.2501), clip(10, 10), clip(13, 9),
    { first: selection.first + .5, end: selection.end }]) await noOutput(reader, { ...grant(), selection: invalid });
  await noOutput(reader, { ...grant(), receipt: { ...receipt, name: randomID() } });
  await noOutput(reader, { ...grant(), receipt: { ...receipt, box: receipt.box.slice(4) } });
  await noOutput(reader, { ...grant(), receipt: { ...receipt, box: "x".repeat(4 * 1024 * 1024 + 1) } });
  await noOutput(new Reader(store, ""), grant());
  await noOutput(new Reader(store, newKey()), grant());
  assert.equal(net.reads, before);
  const errors: Fault[] = ["offline", "denied", "wrongRange", "wrongTotal", "truncated", "damaged", "overflow",
    "swapped", "redirect", "lost", "slow", "stalled"];
  for (const fault of errors) {
    net.fault = fault;
    const limit = fault === "slow" || fault === "stalled" ? 60 : 3000;
    await noOutput(reader, grant(), limit);
  }
  net.fault = "normal";
  const repeated = await collect(reader, grant());
  assert(repeated.output.equals(slice(selection)));
  checkCount.exact++;
  const ids = [...objects.keys()];
  const original = objects.get(ids[1])!;
  // A different, complete encrypted group is not valid here, even at the same offset.
  const mixed = Buffer.from(original);
  objects.get(ids[2])!.copy(mixed);
  objects.set(ids[1], mixed);
  await noOutput(reader, grant());
  objects.set(ids[1], original);

  // Delay delivery after the response is received. An abort-unaware transport must
  // not resurrect an old request on cancellation, cut, expiry or account change.
  for (const swap of ["account", "device", "version", "revoked", "expired", "cancel", "cut", "private", "noEvidence"]) {
    const old = state;
    let unblock!: () => void, notify!: () => void;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const started = new Promise<void>(resolve => { notify = resolve; });
    const waiting = new Reader({ ...store, async read(...args) {
      const received = await store.read(...args);
      notify();
      await gate;
      return received;
    } }, key);
    const captured = grant(), task = noOutput(waiting, captured);
    await started;
    if (swap === "cancel") waiting.stop();
    if (swap === "account" || swap === "version" || swap === "device") session.replace({ ...old, [swap]: randomID() });
    if (swap === "revoked" || swap === "private") session.replace({ ...old, state: swap });
    if (swap === "expired") session.replace({ ...old, expires: 1 });
    if (swap === "cut") session.replace({ ...old, cut: old.cut + 1 });
    if (swap === "noEvidence") session.replace({ ...old, playable: [] });
    // Switch back while an abort-unaware transport is still holding its response.
    // Both the running request and an unused copy of its permit stay invalid.
    session.replace(old);
    await task;
    unblock();
    const reads = net.reads;
    await noOutput(reader, captured);
    assert.equal(net.reads, reads);
    checkCount.cancellations++;
  }
  for (const change of [{ account: randomID() }, { state: "private" as const }, { playable: [] }, { consent: false }]) {
    let consumed: Buffer | undefined, interrupted = false;
    const captured = grant();
    await assert.rejects(reader.play(captured, (audio, signal) => {
      consumed = audio;
      signal.addEventListener("abort", () => { interrupted = true; }, { once: true });
      session.replace({ ...state, ...change });
      session.replace(state);
      assert(interrupted);
      return new Promise<void>(() => {}); // even a stalled sink must relinquish the buffer
    }), { name: "AbortError" });
    assert(interrupted && consumed && !consumed.some(byte => byte !== 0));
    await noOutput(reader, captured);
    checkCount.cancellations++;
  }
  const switching = new Reader(store, key);
  net.fault = "slow";
  const previous = noOutput(switching, grant());
  await Bun.sleep(10);
  net.fault = "normal";
  const latest = await collect(switching, grant());
  await previous;
  assert(latest.output.equals(slice(selection)));
  checkCount.cancellations++;
  session.replace({ ...state, playable: [clip(0, 60)] });
  let emitted = 0;
  await assert.rejects(reader.play({ ...grant(), selection: clip(1, 42) }, (buffer, signal) => {
    assert(buffer.length > 0 && buffer.length < slice(clip(1, 42)).length);
    assert(buffer.equals(slice(clip(1, 42)).subarray(0, buffer.length)));
    emitted++;
    session.replace({ ...state, consent: false });
    assert(signal.aborted);
  }), { name: "AbortError" });
  assert.equal(emitted, 1);
  checkCount.cancellations++;
});

// A grant can expire while the sink is still consuming samples. Its clock must
// interrupt the sink even when no subsequent read or state transition occurs.
await withFolder(async store => {
  const key = newKey(), state = fixture(), session = new Authorization(state);
  session.replace({ ...state, expires: Date.now() + 1_200 });
  const receipt = await stage(store, cut, key, session.current);
  const reader = new Reader(store, key);
  let active: Buffer | undefined;
  let interrupted = false;
  await assert.rejects(reader.play({ receipt, selection: clip(0, 8), permit: session.current }, async (data, signal) => {
    active = data;
    assert(data.some(byte => byte !== 0));
    await new Promise<void>((resolve, reject) => {
      const limit = setTimeout(() => reject(Error("playback expiry was not delivered")), 3_000);
      signal.addEventListener("abort", () => {
        clearTimeout(limit);
        interrupted = true;
        resolve();
      }, { once: true });
    });
  }), { name: "AbortError" });
  assert(interrupted);
  assert(active && !active.some(byte => byte !== 0));
  checkCount.cancellations++;
});

// Each protocol must actually roll back an accepted PUT, including the
// current group if an earlier group had already passed verification.
async function failedReadback(store: Store) {
  const key = newKey(), session = new Authorization(fixture());
  const attempts = new Set<string>();
  for (let trial = 0; trial < 2; trial++) {
    const groups = new Set<string>();
    const interrupted: Store = { ...store, async read(...args) {
      attempts.add(args[0]);
      groups.add(args[0]);
      if (groups.size === 2) throw Error("read-back failed");
      return store.read(...args);
    } };
    await assert.rejects(stage(interrupted, media, key, session.current), /read-back failed/);
    assert.equal(groups.size, 2);
  }
  assert.equal(attempts.size, 4);
  const receipt = await stage(store, media, key, session.current);
  const output = await collect(new Reader(store, key), { permit: session.current, receipt, selection });
  assert(output.output.equals(slice(selection)));
  checkCount.exact++;
  const retried = await stage({ ...store, async put() { assert.fail("duplicate PUT"); } }, media, key, session.current);
  assert.deepEqual(retried, receipt);
  await assert.rejects(stage({ ...store, async read() { throw Error("object missing"); },
    async put() { assert.fail("duplicate PUT"); } }, media, key, session.current), /object missing/);
}
await withFolder(async (store, root) => {
  await failedReadback(store);
  assert.equal((await readdir(root)).length, media.groups.length);
});
for (const kind of ["s3", "webdav"] as const) await service(kind, failedReadback);

await simulate(async (store, net, all) => {
  const key = newKey(), source = fixture(), session = new Authorization(source);
  const first = { codec: media.codec, groups: media.groups.slice(0, 1) };
  for (const state of ["private", "deleted", "processing", "unknown", "revoked", "pending-removal"] as const) {
    session.replace({ ...source, state });
    await assert.rejects(stage(store, first, key, session.current));
  }
  session.replace({ ...source, consent: false });
  await assert.rejects(stage(store, first, key, session.current));
  assert.equal(net.puts, 0);
  session.replace(source);
  for (const fault of ["quota", "damaged", "lost", "denied", "truncated"] as const) {
    net.fault = fault;
    await assert.rejects(stage(store, first, key, session.current));
    assert.equal(all.size, 0);
  }
  net.fault = "normal";
  const piece = first.groups[0][0];
  await assert.rejects(stage(store, { codec: first.codec, groups: [[{ ...piece, encoded: Buffer.alloc(40) }]] }, key, session.current));
  assert.equal(all.size, 0);
  const switched: Store = { ...store, async read(...args) {
    const reply = await store.read(...args);
    session.replace({ ...source, cut: 1 });
    session.replace(source);
    return reply;
  } };
  await assert.rejects(stage(switched, first, key, session.current));
  assert.equal(all.size, 1); // deferred rather than using new credentials
  const receipt = await stage(store, first, key, session.current);
  assert.equal(all.size, 1);
  assert(receipt.box && digest(pcm) === initial);
});

// The old failing example used a single 64,000-byte synthetic float interval.
await simulate(async (store, net, all) => {
  const key = newKey(), state = fixture(), session = new Authorization(state);
  const sample = { codec: "float" as const, groups: [[{ encoded: Buffer.alloc(64_000, 1), samples: rate, leading: 0 }]] };
  const readFails: Store = { ...store, async read() { throw Error("failed read-back"); } };
  for (let i = 0; i < 2; i++) {
    await assert.rejects(stage(readFails, sample, key, session.current), /failed read-back/);
    assert.equal(all.size, 0);
  }
  const lostAcknowledgement: Store = { ...store, async put(...args) {
    await store.put(...args);
    net.fault = "offline";
    throw Error("response lost");
  } };
  await assert.rejects(stage(lostAcknowledgement, sample, key, session.current), /response lost/);
  const before = net.puts;
  assert.equal(all.size, 1);
  const restarted = new Authorization(state);
  await assert.rejects(stage({ ...store }, sample, key, restarted.current));
  assert.equal(all.size, 1);
  net.fault = "normal";
  net.versionsKnown = false;
  await assert.rejects(stage(store, sample, key, restarted.current), /cleanup unconfirmed/);
  assert.equal(net.puts, before);
  net.versionsKnown = true;
  const receipt = await stage(store, sample, key, restarted.current);
  assert.equal(net.puts, before + 1);
  assert.equal(all.size, 1);
  let delivered = 0;
  const delayed = new Reader({ ...store, async read(...args) {
    const reply = await store.read(...args);
    restarted.replace({ ...state, account: randomID() });
    restarted.replace(state);
    return reply;
  } }, key);
  await assert.rejects(delayed.play({ receipt, permit: restarted.current, selection: clip(0, 1) }, buffer => { delivered += buffer.length; }));
  assert.equal(delivered, 0);
  console.log(JSON.stringify({ objectsAfterFailedWrites: 0, objectsAfterRetry: all.size, deliveredAfterSwitch: delivered }));
});

// An independent session reopens the same local journal and revokes while one
// reader is waiting for bytes and another is holding audio in its sink.
await withFolder(async store => {
  const key = newKey(), source = fixture(), session = new Authorization(source);
  const receipt = await stage(store, cut, key, session.current);
  const grant = { receipt, selection: clip(0, 1), permit: session.current };
  let release!: () => void, pending!: () => void, playing!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const requested = new Promise<void>(resolve => { pending = resolve; });
  const started = new Promise<void>(resolve => { playing = resolve; });
  const delayed = new Reader({ ...store, async read(...args) {
    const data = await store.read(...args);
    pending();
    await gate;
    return data;
  } }, key);
  const waiting = noOutput(delayed, grant);
  let output: Buffer | undefined, active: AbortSignal | undefined;
  const consuming = assert.rejects(new Reader(store, key).play(grant, (buffer, signal) => {
    output = buffer;
    active = signal;
    playing();
    return gate;
  }), { name: "AbortError" });
  await Promise.all([requested, started]);
  const reopened = new Authorization({ ...source, state: "pending-removal" });
  const removing = withdraw(store, key, reopened.current);
  assert(active?.aborted && !grant.permit.signal.aborted);
  release();
  await Promise.all([waiting, consuming]);
  assert(await removing);
  assert(output && !output.some(byte => byte !== 0));
  await noOutput(delayed, grant);
  checkCount.cancellations += 2;
});

// This mock store owns every version. The same journal used for all staged
// transfers records failed writes, publishes receipts and withdraws them.
await simulate(async (store, net, all) => {
  const key = newKey(), source = fixture(), session = new Authorization(source);
  const one = { codec: media.codec, groups: media.groups.slice(0, 1) };
  const before = await stage(store, one, key, session.current);
  const other = new Authorization({ ...source, account: randomID() });
  const unaffected = await stage(store, one, key, other.current);
  const committed = all.size;
  const reader = new Reader(store, key);
  let release!: () => void, notify!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sent = new Promise<void>(resolve => { notify = resolve; });
  let lateUpload!: Promise<void>;
  const slow: Store = { ...store, put(id, bytes) {
    notify();
    // Model a server which accepted the bytes before cancellation took effect.
    lateUpload = gate.then(() => store.put(id, bytes, AbortSignal.timeout(3_000)));
    return lateUpload;
  } };
  const second = { ...one, groups: media.groups.slice(1, 2) };
  const pending = assert.rejects(stage(slow, second, key, session.current));
  await sent;
  await assert.rejects(stage(store, second, key, session.current), /in progress/);
  net.fault = "offline";
  const removing = { ...source, state: "pending-removal" as const, cut: source.cut + 1 };
  session.replace(removing);
  assert(!await withdraw(store, key, session.current));
  const reads = net.reads;
  await noOutput(reader, { permit: new Authorization(source).current, receipt: before, selection });
  assert.equal(net.reads, reads);
  assert.equal(all.size, committed);
  net.fault = "normal";
  release();
  await Promise.all([pending, lateUpload]);
  assert.equal(all.size, committed + 1);
  const restarted = new Authorization(removing);
  net.fault = "offline";
  assert(!await withdraw(store, key, restarted.current));
  net.fault = "normal";
  net.versionsKnown = false;
  assert(!await withdraw(store, key, restarted.current));
  await noOutput(reader, { permit: new Authorization(source).current, receipt: before, selection });
  net.versionsKnown = true;
  assert(await withdraw(store, key, restarted.current));
  assert.equal(all.size, 1);
  await noOutput(reader, { permit: new Authorization(source).current, receipt: before, selection });
  const otherGrant = { permit: other.current, receipt: unaffected, selection };
  assert((await collect(reader, otherGrant)).output.equals(slice(selection)));
  restarted.replace({ ...removing, state: "ready", version: randomID() });
  const kept = { codec: media.codec, groups: [[...one.groups[0].slice(0, 2), ...one.groups[0].slice(3)]] };
  const replacement = await stage(store, kept, key, restarted.current);
  const access = { permit: restarted.current, receipt: replacement, selection: clip(9, 12) };
  const keptPCM = Buffer.concat([slice(clip(9, 10)), slice(clip(15, 17))]);
  const recovered = await collect(new Reader(store, key), access);
  assert(recovered.output.equals(keptPCM));
  await noOutput(reader, { ...access, receipt: before });
  assert((await collect(reader, otherGrant)).output.equals(slice(selection)));
  console.log("Offline withdrawal, late PUT, unknown versions, restart and replacement: passed (synthetic map only)");
});

assert.throws(() => loopback({
  provider: "webdav", endpoint: "https://invalid.example", username: randomID(), password: randomID(),
}, "", async () => false));
assert.equal(digest(pcm), initial);
console.log(JSON.stringify({ ...checkCount, originalsIntact: true, releaseEnabled: false }));
