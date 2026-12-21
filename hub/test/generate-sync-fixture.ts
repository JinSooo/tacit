// Synthetic, deterministic interop vectors. Run with bun hub/test/generate-sync-fixture.ts.
import { identityFromRaw, responseSealer } from "../src/devices/envelope.ts";
import { syncGrantLifetimeMs } from "../src/devices/sync-grants.ts";

export async function syncFixture() {
  const id = (n: number) => Buffer.alloc(16, n).toString("base64url");
  const identity = async (seed: number, device: string) => {
    const secret = Buffer.alloc(32, seed).toString("hex");
    const { keys, publicKey } = await identityFromRaw(secret);
    const peer = { device, box: id(seed), key: publicKey.toString("base64url") };
    return { keys, peer, fixture: { ...peer, private_key_hex: secret } };
  };
  const hub = await identity(1, "hub"), phone = await identity(2, "android-aebagbaf");
  const space = id(10), generation = id(11), epoch = 1, slot = id(12);
  const now = Date.parse("2026-12-21T10:00:00+08:00"), expires = now + syncGrantLifetimeMs;
  // The hub and each recipient can differ by up to ten minutes. The device
  // still refuses anything with more than seven days left or already expired.
  const clockCases = [
    { at: now - 600_001, valid: false }, { at: now - 600_000, valid: true },
    { at: now - 1_000, valid: true }, { at: now + 600_000, valid: true },
    { at: expires - 1, valid: true }, { at: expires, valid: false },
  ];
  const mac = await identity(3, "mac-aebagbaf"), windows = await identity(4, "win-aebagbaf");
  let seed = 30;
  const seal = async (from: typeof hub, to: typeof hub, binding: string, value: object) =>
    (await responseSealer(from.keys, to.keys.publicKey, binding, Buffer.alloc(32, seed++)))(value);
  const grant = async (me: typeof hub, peers: (typeof hub)[]) => {
    const plain = { kind: "sync.grant", space, epoch, generation, device: me.peer.device,
      box: me.peer.box, expires, peers: peers.map(p => p.peer) };
    return { plain, wire: { epoch, generation, grant: await seal(hub, me, generation, plain), messages: [] } };
  };
  const root = "01JV0000000000000000000011";
  const record = { id: root, version_id: root, device: phone.peer.device, source: "android.audio",
    kind: "event", sensitivity: "normal", title: "展厅", body: "风铃放在东门。", t_start: new Date(now).toISOString() };
  const desktop = async (me: typeof hub) => {
    const change = async (rev: number) => {
      const header = { from: phone.peer.box, slot, rev, deleted: rev === 3 };
      const plain = { kind: "sync.text", space, generation, ...header, to: me.peer.box,
        record: rev === 3 ? { id: root } : rev === 1 ? record :
          { ...record, version_id: "01JV0000000000000000000012", body: "风铃移到北门。" } };
      return { plain, message: { ...header, envelope: await seal(phone, me, slot, plain) } };
    };
    return { ...me.fixture, grant: await grant(me, [phone]),
      create: await change(1), correct: await change(2), withdraw: await change(3) };
  };
  const watch = { header: "X-Tacit-Sync-Watch", path: `/v1/spaces/${space}/sync/watch?generation=${generation}`,
    ready: "ready", changed: "sync" };
  return { v: 1, space, now, expires, clockCases, generation, epoch, slot, watch, hub: hub.fixture,
    phone: { ...phone.fixture, grant: await grant(phone, [mac, windows]) },
    mac: await desktop(mac), windows: await desktop(windows) };
}

if (import.meta.main) {
  await Bun.write(new URL("../../schema/fixtures/sync-text.json", import.meta.url), JSON.stringify(await syncFixture(), null, 2) + "\n");
}
