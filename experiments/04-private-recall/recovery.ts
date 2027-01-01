// Independent sessions share only the local sealed journal and the test store.
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { collect, fixture, simulate } from "./fixture.ts";
import { Authorization, newKey, Reader, stage } from "./recall.ts";
import { withdraw } from "./transfers.ts";
import { randomID, withFolder, type Store } from "./transport.ts";
import { rate } from "./media.ts";

const sample = { codec: "float" as const, groups: [[{ encoded: Buffer.alloc(4 * rate, 1), samples: rate, leading: 0 }]] };
const selection = { first: 0, end: rate };

async function replay() {
  await simulate(async (store, net, objects) => {
    const key = newKey(), source = fixture(), original = new Authorization(source).current;
    const removing = { ...source, state: "pending-removal" as const };
    const offline = new Authorization(removing).current;
    const first = await stage(store, sample, key, original);
    net.fault = "offline";
    assert(!await withdraw(store, key, offline));
    assert.equal(objects.size, 1);
    net.fault = "normal";
    assert(await withdraw({ ...store }, key, new Authorization(removing).current));
    assert.equal(objects.size, 0);

    // Same source and cut, different version. Hold a real sink open while
    // replaying the old offline request from the first session.
    const permit = new Authorization({ ...source, version: randomID() }).current;
    const receipt = await stage(store, sample, key, permit);
    const grant = { permit, receipt, selection };
    const before = [...objects.keys()];
    assert.equal(before.length, 1);
    let deletes = 0;
    const stale: Store = { ...store, async discard(...args) { deletes++; return store.discard(...args); } };
    await new Reader(store, key).play(grant, async (buffer, signal) => {
      assert(buffer.equals(sample.groups[0][0].encoded));
      assert(await withdraw(stale, key, offline));
      assert(!signal.aborted);
    });
    net.fault = "offline";
    assert(await withdraw(stale, key, offline));
    net.fault = "normal";
    assert.equal(deletes, 0);
    assert.deepEqual([...objects.keys()], before);
    assert.deepEqual(await stage(store, sample, key, permit), receipt);
    assert.equal(net.puts, 2);
    assert((await collect(new Reader(store, key), grant)).output.equals(sample.groups[0][0].encoded));
    await assert.rejects(collect(new Reader(store, key), { permit: original, receipt: first, selection }), /withdrawn/);
    assert(await withdraw(store, key, new Authorization({ ...permit.state, state: "deleted" }).current));
    assert.equal(objects.size, 0);
  });
}

async function uncommitted(offline: boolean) {
  await simulate(async (store, net, objects) => {
    const key = newKey(), state = fixture(), original = new Authorization(state).current;
    const broken: Store = { ...store, async read() {
      if (offline) net.fault = "offline";
      throw Error("failed read-back");
    } };
    await assert.rejects(stage(broken, sample, key, original), /failed read-back/);
    assert.equal(net.puts, 1);
    assert.equal(objects.size, offline ? 1 : 0);
    net.fault = "normal";
    const newer = { ...state, version: randomID() };
    const removing = new Authorization({ ...newer, state: "deleted" }).current;
    assert(await withdraw({ ...store }, key, removing));
    assert.equal(objects.size, 0);
    assert(!original.signal.aborted);
    await assert.rejects(stage(store, sample, key, original), /withdrawn/);
    await assert.rejects(stage(store, sample, key, new Authorization(newer).current), /withdrawn/);
    assert.equal(net.puts, 1);
    await stage(store, sample, key, new Authorization({ ...state, version: randomID() }).current);
    assert.equal(objects.size, 1);
  });
}

// A second withdrawal can move committed IDs into the journal while another
// session is awaiting confirmation for an unpublished PUT.
async function concurrentCleanup() {
  await simulate(async (store, net, objects) => {
    const key = newKey(), state = fixture(), permit = new Authorization(state).current;
    await stage(store, sample, key, permit);
    const version = new Authorization({ ...state, version: randomID() }).current;
    const removing = new Authorization({ ...state, state: "deleted" }).current;
    const broken: Store = { ...store, async read() { throw Error("failed read-back"); },
      async discard(id, signal) {
        assert(!await withdraw(store, key, removing));
        return store.discard(id, signal);
      } };
    await assert.rejects(stage(broken, sample, key, version), /failed read-back/);
    assert.equal(objects.size, 1);
    net.versionsKnown = false;
    assert(!await withdraw(store, key, removing));
    assert.equal(objects.size, 0);
    await assert.rejects(stage(store, sample, key, version), /withdrawn/);
    net.versionsKnown = true;
    assert(await withdraw(store, key, removing));
    await assert.rejects(stage(store, sample, key, version), /withdrawn/);
    assert.equal(net.puts, 2);
  });
}

// End an actual writer process between an accepted PUT and its read-back.
// Reopen without passing a single object name or receipt to the next attempt.
for (const revoke of [false, true]) await withFolder(async (store, root) => {
  const state = fixture(), key = newKey();
  const session = new Authorization(state);
  const child = Bun.spawn([process.execPath, "--no-env-file", "-e", [
    'import {stage,Authorization} from "./recall.ts";',
    'import {writeFile} from "node:fs/promises";',
    'import {join} from "node:path";',
    'const {state, key, local, root} = await Bun.stdin.json();',
    'const sample = {codec:"float",groups:[[{encoded:Buffer.alloc(64_000,1), samples:16000,leading:0}]]};',
    'await stage({local, async put(id, bytes) {',
    '  await writeFile(join(root,id), bytes, {flag:"wx", mode:0o600, flush:true});',
    '  process.exit(71);',
    '}}, sample, key, new Authorization(state).current);',
  ].join("\n")], { cwd: import.meta.dir, stdin: Buffer.from(JSON.stringify({ state, key, local: store.local, root })),
    stderr: "pipe", stdout: "ignore" });
  assert.equal(await child.exited, 71, await new Response(child.stderr).text());
  const files = await readdir(root);
  assert.equal(files.length, 1);
  const journal = await readdir(store.local);
  assert.equal(journal.length, 1);
  const contents = await readFile(join(store.local, journal[0]), "utf8");
  assert(!contents.includes(files[0]) && !contents.includes(state.source) && !contents.includes(state.version));
  await assert.rejects(stage(store, sample, newKey(), session.current));
  assert.deepEqual(await readdir(root), files);
  if (revoke) {
    const changed = new Authorization({ ...state, version: randomID(), state: "deleted" });
    assert(await withdraw(store, key, changed.current));
    assert.deepEqual(await readdir(root), []);
    await assert.rejects(stage(store, sample, key, session.current), /withdrawn/);
    assert.deepEqual(await readdir(root), []);
    return;
  }
  await stage(store, sample, key, session.current);
  const after = await readdir(root);
  assert.equal(after.length, 1);
  assert(!after.includes(files[0]));
  console.log("Restart after accepted PUT: recovered and reconciled");
});

await replay();
await uncommitted(true);
await uncommitted(false);
await concurrentCleanup();
console.log("Replayed withdrawal and unpublished versions before/after cleanup: passed");
