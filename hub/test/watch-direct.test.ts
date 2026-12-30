import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { watchAddresses } from "../src/devices/watch-pairing.ts";
import { AudioStore } from "../src/audio.ts";
import { conversationDetail, conversationsIn } from "../src/conversations.ts";
import { DeviceClient } from "../src/devices/client.ts";
import { suite } from "../src/devices/envelope.ts";
import { startServer } from "../src/server.ts";
import { setup, seedVoiceprint } from "./helpers.ts";
import type { DeviceDeps } from "../src/devices/service.ts";

const base = "/v1/settings/devices/watch";
const hash = (s: string) => createHash("sha256").update(s).digest();
type Status = { state: string; addrs: string[]; code: string; session: string; device_id: string };

async function running(extra?: Partial<DeviceDeps>) {
  const ctx = setup();
  let key: string | null = null;
  let now = Date.now();
  const start = () => startServer({ mode: "mac", db: ctx.db, token: ctx.config.token, port: 0, lanPort: 0,
    settings: { dataDir: ctx.dir, env: {} },
    deviceDeps: { addresses: () => ["127.0.0.1"], name: "练习室", now: () => now,
      keys: { read: () => key, write: value => { key = value; } }, ...extra } });
  let server = start();
  const admin = (path: string, method: string, body?: object) => fetch(new URL(path, server.url!), { method,
    headers: { Authorization: "Bearer " + ctx.config.token, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body) });
  async function settings(suffix = "", body?: object, status = 200) {
    const r = await admin(base + suffix, body ? "POST" : "GET", body);
    expect(r.status).toBe(status);
    return await r.json() as Status;
  }
  async function connect(session = null as Status | null) {
    session ??= await settings("", {});
    expect(session.state).toBe("waiting");
    const lan = "http://" + session.addrs[0];
    const { watch } = await (await fetch(lan + "/v1/device/hello")).json() as { watch: { session: string; pk: string } };
    expect(watch.session).toBe(session.session);
    const keys = await suite.kem.generateKeyPair();
    const client = new DeviceClient(await suite.kem.deserializePublicKey(Buffer.from(watch.pk, "base64url")), keys, lan);
    const device_pk = Buffer.from(await suite.kem.serializePublicKey(keys.publicKey)).toString("base64url");
    const salt = randomBytes(32).toString("base64url");
    const body = { session: session.session, device_pk, commitment: hash(salt).toString("base64url") };
    const begin = await client.send<{ challenge: string }>("watch.begin", body);
    expect(begin.status).toBe(200);
    const challenge = begin.body.challenge;
    const confirm = { session: body.session, device_pk, salt, challenge };
    const digest = hash(["tacit-watch-v1", body.session, watch.pk, device_pk, challenge, salt].join("/"));
    const code = String(digest.readUInt32BE() % 100000000).padStart(8, "0");
    return { client, session: session.session, body, code, confirm, lan };
  }
  async function pair() {
    const h = await connect();
    expect((await h.client.send("watch.prove", h.confirm)).status).toBe(200);
    await settings("/approve", { session: h.session, code: h.code });
    const done = await h.client.send<Status>("watch.finish", h.confirm);
    expect(done.body.state).toBe("paired");
    h.client.device = done.body.device_id;
    return h;
  }
  return { ...ctx, connect, pair, admin, settings, advance: (ms: number) => { now += ms; },
    restart: async () => { await server.stop(true); server = start(); return "http://127.0.0.1:" + server.lanPort; },
    async dispose() { await server.stop(true); ctx.cleanup(); } };
}

test("Watch address offer lists private Ethernet and Wi-Fi candidates only", () => {
  const from = (...addresses: string[]) => addresses.map(address => ({ address, internal: false }));
  expect(watchAddresses({
    en0: from("172.16.1.4", "10.0.0.3", "169.254.34.7", "203.0.113.2", "fe80::1"),
    "Wi-Fi": from("192.168.4.18", "100.64.1.1", "10.0.0.3", "172.32.0.4"),
    utun1: from("192.168.1.20"), "Tailscale": from("10.1.2.3"), "vEthernet (Default Switch)": from("172.18.12.13"),
    "Home VPN": from("10.8.0.1"), bridge100: from("192.168.99.1"), lo0: [{ internal: true, address: "10.4.3.2" }],
  })).toEqual(["172.16.1.4", "10.0.0.3", "192.168.4.18"]);
});

test("the watch can dismiss a comparison and retry without restarting the desktop invitation", async () => {
  const h = await running();
  try {
    const abandoned = await h.connect();
    h.advance(30_001);
    const first = await h.connect(await h.settings());
    expect((await abandoned.client.send("watch.prove", abandoned.confirm)).status).toBe(409);
    await first.client.send("watch.prove", first.confirm);
    await h.settings("/approve", { session: first.session, code: first.code });
    expect((await first.client.send("watch.cancel", first.confirm)).status).toBe(200);
    const second = await h.connect(await h.settings());
    expect((await first.client.send("watch.cancel", first.confirm)).status).toBe(409);
    await second.client.send("watch.prove", second.confirm);
    expect((await second.client.send("watch.finish", second.confirm)).body.state).toBe("verify");
    await h.settings("/approve", { session: second.session, code: second.code });
    expect((await second.client.send("watch.finish", second.confirm)).body.state).toBe("paired");
    expect((await second.client.send("watch.cancel", second.confirm)).status).toBe(409);
    expect((await h.settings()).state).toBe("paired");
  } finally { await h.dispose(); }
});

test("direct Watch enrollment needs matching displays and consent on both ends, and never provisions a relay", async () => {
  const h = await running();
  try {
    const { client, session, body, code, confirm, lan } = await h.connect();
    expect((await fetch(lan + base)).status).toBe(404);
    expect((await client.send("watch.begin", body)).body.challenge).toBe(confirm.challenge);
    expect((await client.send("watch.begin", { ...body, commitment: hash("changed").toString("base64url") })).status).toBe(409);
    expect((await client.send("watch.prove", { ...confirm, salt: randomBytes(32).toString("base64url") })).status).toBe(409);
    expect((await h.settings()).state).toBe("waiting");
    expect((await client.send("watch.finish", confirm)).status).toBe(409);
    expect((await client.send("watch.prove", confirm)).body).toEqual({ state: "verify" });
    expect(await h.settings()).toMatchObject({ state: "verify", code, session });
    expect((await client.send("watch.finish", confirm)).body.state).toBe("verify");
    await h.settings("/approve", { session, code: "incorrect" }, 409);
    await h.settings("/approve", { session: "different", code }, 409);
    await h.settings("/cancel", { session: "different" });
    expect(await h.settings("/approve", { session, code })).toMatchObject({ state: "approved", code });
    expect(h.db.db.prepare("SELECT id FROM devices").all()).toHaveLength(0);
    const paired = await client.send<Status>("watch.finish", confirm);
    expect(paired.body.device_id).toMatch(/^watch-[a-z2-7]{8}$/);
    expect((await client.send("watch.finish", confirm)).body).toEqual(paired.body);
    expect((await h.settings()).state).toBe("paired");
    expect((await (await fetch(lan + "/v1/device/hello")).json() as { watch?: unknown }).watch).toBeUndefined();
    client.device = paired.body.device_id;
    expect(h.db.db.prepare("SELECT platform,role FROM devices").all()).toEqual([{ platform: "watch", role: "collect" }]);
    expect(h.db.db.prepare("SELECT 1 FROM relay_mailboxes").all()).toHaveLength(0);
    expect(h.db.db.prepare("SELECT 1 FROM distill_state WHERE k='relay_default'").all()).toHaveLength(0);
    for (const op of ["ingest", "delete", "projection.pull", "sync", "audio.sync", "audio.cut.pull", "relay", "ask", "devices.list"]) {
      expect((await client.send(op, {})).status).toBe(403);
    }
    const target = "/v1/settings/devices/" + client.device;
    expect((await h.admin(target + "/role", "PUT", { role: "admin" })).status).toBe(403);
    expect((await h.admin(target + "/role", "PUT", { role: "view" })).status).toBe(403);
    expect((await h.admin(target + "/name", "PUT", { name: "橙色手表" })).status).toBe(200);
    expect((await h.admin(target, "DELETE")).status).toBe(200);
    expect((await h.settings()).state).toBe("idle");
    client.device = null;
    await expect(client.send("watch.finish", confirm)).resolves.toMatchObject({ status: 409 });
    expect(h.db.db.prepare("SELECT 1 FROM devices").all()).toHaveLength(0);
  } finally { await h.dispose(); }
});

test("superseded, cancelled and expired approval requests cannot pair a watch", async () => {
  const h = await running();
  try {
    const first = await h.connect();
    const next = await h.connect();
    expect((await first.client.send("watch.prove", first.confirm)).status).toBe(409);
    await h.settings("/cancel", { session: next.session });
    expect((await h.settings()).state).toBe("idle");
    const last = await h.connect();
    await last.client.send("watch.prove", last.confirm);
    h.advance(601_000);
    await h.settings("/approve", { session: last.session, code: last.code }, 409);
    expect(h.db.db.prepare("SELECT * FROM devices").all()).toHaveLength(0);
  } finally { await h.dispose(); }
});

const memo = (frames = 400, manual = true) => ({
  id: crypto.randomUUID(), start_ms: Date.now() - 45_000, frames, manual,
});
const part = (info: ReturnType<typeof memo>, offset = 0, fill = 1) => ({ ...info, offset,
  pcm: Buffer.alloc(Math.min(info.frames - offset, 256_000) * 2, fill).toString("base64url") });
const samples = [
  { start: 0, end: 160, speaker: "对方 1", text: "明天见。" },
  { start: 160, end: 400, speaker: "对方 2", text: "  好的。\n密码是12345678" },
];
const ready = { v: 1, state: "ready", matched_frames: 0, lines: samples };
const owner = { vector: Array.from({ length: 512 }, (_, i) => Number(i === 0)), threshold: 0.49 };
const sync = async (client: DeviceClient, body: object) => {
  const r = await client.send("watch.sync", body);
  expect(r.status).toBe(200);
  return r.body;
};

test("manual, very short intentional Watch clips survive lost replies and deletion; only local text commits once", async () => {
  let calls = 0;
  const h = await running({ watchWorker: async task => {
    calls++;
    expect(task.frames).toBe(400);
    expect(task.owner).toBeNull();
    expect(task.manual).toBeTrue();
    expect(task.chunks).toEqual([Buffer.alloc(800, 1)]);
    return ready;
  } });
  try {
    const { client } = await h.pair();
    const clip = memo();
    expect(await sync(client, { ...clip, manual: false })).toEqual({ state: "needs_consent" });
    expect(calls).toBe(0);
    expect(await sync(client, clip)).toEqual({ state: "send", next: 0 });
    expect(await sync(client, part(clip))).toEqual({ state: "processing" });
    expect(await sync(client, part(clip))).toEqual({ state: "ready" });
    expect(calls).toBe(1);
    const rows = h.db.db.prepare<[], { id: string; device: string; source: string; body: string; scope: string }>(
      "SELECT id,device,source,body,scope FROM records r JOIN conversation_alias_roots a ON a.record_id=r.id ORDER BY t_start").all();
    expect(rows).toHaveLength(2);
    expect(rows[0].scope).toBe("watch:" + client.device + ":" + clip.id);
    expect(rows[1].scope).toBe(rows[0].scope);
    expect(rows[0].source).toBe("watch.audio");
    expect(rows[0].device).toBe(client.device!);
    expect(rows[0].body).toEndWith("对方 1：明天见。");
    expect(rows[1].body).not.toInclude("12345678");
    expect(rows[1].body).not.toInclude("\n");
    const again = new DeviceClient(client.hub, client.keys, await h.restart());
    again.device = client.device;
    expect(await sync(again, clip)).toEqual({ state: "ready" });
    expect((await again.send("watch.sync", { ...clip, frames: 401 })).status).toBe(409);
    expect(h.db.delete(rows[0].id)).toBeTrue();
    expect(await sync(again, clip)).toEqual({ state: "removed" });
    expect(calls).toBe(1);
  } finally { await h.dispose(); }
});

test("automatic admission uses owner speech, not elapsed time, and resumes exactly at authenticated chunk boundaries", async () => {
  let matched = 319_999;
  let calls = 0;
  const h = await running({ watchWorker: async task => {
    calls++;
    expect(task.owner).toEqual(owner);
    expect(task.manual).toBeFalse();
    expect(task.chunks).toEqual([Buffer.alloc(512_000, 1), Buffer.alloc(128_002, 2)]);
    return matched < 320_000 ? { v: 1, state: "needs_consent", matched_frames: matched, lines: [] }
      : { ...ready, matched_frames: matched };
  } });
  try {
    const { client } = await h.pair();
    const a = memo(320_001, false);
    expect(await sync(client, a)).toEqual({ state: "needs_consent" });
    seedVoiceprint(h.db, owner);
    expect(await sync(client, memo(319_999, false))).toEqual({ state: "needs_consent" });
    for (const info of [a, memo(320_001, false)]) {
      expect(await sync(client, info)).toEqual({ state: "send", next: 0 });
      expect(await sync(client, part(info, 256_000))).toEqual({ state: "send", next: 0 });
      expect(await sync(client, part(info))).toEqual({ state: "send", next: 256_000 });
      expect(await sync(client, info)).toEqual({ state: "send", next: 256_000 });
      expect((await client.send("watch.sync", part(info, 0, 3))).status).toBe(409);
      expect(await sync(client, part(info, 256_000, 2))).toEqual({ state: "processing" });
      expect((await sync(client, info)).state).toBe(matched < 320_000 ? "needs_consent" : "ready");
      matched++;
    }
    expect(calls).toBe(2);
    expect(h.db.db.prepare("SELECT * FROM records").all()).toHaveLength(2);
  } finally { await h.dispose(); }
});

test("revocation, forgetting, worker failures and invalid local replies cannot publish late or partial text", async () => {
  let complete: (value: unknown) => void = () => {};
  let current: AbortSignal | undefined;
  const h = await running({ watchWorker: (_, signal) => new Promise(resolve => { complete = resolve; current = signal; }) });
  try {
    const { client } = await h.pair();
    async function send() {
      const clip = memo();
      await sync(client, clip);
      expect((await sync(client, part(clip))).state).toBe("processing");
      return clip;
    }
    for (const bad of [null, { ...ready, lines: [samples[1], samples[0]] }, { ...ready, lines: [{ ...samples[0], end: 401 }] },
                       { ...ready, lines: [samples[0], { ...samples[1], speaker: "自选名字" }] }]) {
      const clip = await send();
      complete(bad);
      expect((await sync(client, clip)).state).toBe("retry");
    }
    const forgotten = await send();
    h.db.forgetRecent(h.db.previewRecentDeletion(1));
    complete(ready);
    expect((await sync(client, forgotten)).state).toBe("removed");
    await send();
    expect((await h.admin("/v1/settings/devices/" + client.device, "DELETE")).status).toBe(200);
    expect(current?.aborted).toBeTrue();
    complete(ready);
    await Promise.resolve();
    expect(h.db.db.prepare("SELECT * FROM records").all()).toHaveLength(0);
  } finally { await h.dispose(); }
});

test("a resumed lossless packet reproduces its samples and never admits a partial block", async () => {
  const result: Buffer[] = [];
  const h = await running({ watchWorker: async task => {
    result.push(Buffer.concat(task.chunks));
    return ready;
  } });
  try {
    const { client } = await h.pair();
    const clip = memo(256_400);
    const header = Buffer.alloc(4);
    header.writeUInt32LE(800);
    const packed = (bytes: number) => {
      const lanes = Buffer.alloc(bytes);
      lanes.fill(1, 0, 400);
      return { ...clip, offset: 256_000, packed: Buffer.concat([header, deflateRawSync(lanes)]).toString("base64url") };
    };
    expect(await sync(client, clip)).toEqual({ state: "send", next: 0 });
    expect(await sync(client, part(clip))).toEqual({ state: "send", next: 256_000 });
    for (const bad of [packed(799), packed(801), { ...packed(800), pcm: part(clip, 256_000).pcm }]) {
      expect((await client.send("watch.sync", bad)).status).toBe(400);
      expect(await sync(client, clip)).toEqual({ state: "send", next: 256_000 });
    }
    expect(await sync(client, packed(800))).toEqual({ state: "processing" });
    expect(await sync(client, clip)).toEqual({ state: "ready" });
    expect(result.length).toBe(1);
    const expected = Buffer.alloc(512_800, 1);
    for (let i = 0; i < 400; i++) expected.writeUInt16LE(i + 1, 512_000 + i * 2);
    expect(expected.equals(result[0])).toBeTrue();
  } finally { await h.dispose(); }
});

test("the desktop runs one model at a time, and committing a failed transcript leaves no visible fragments", async () => {
  let finish: (value: unknown) => void = () => {};
  let calls = 0;
  const h = await running({ watchWorker: () => new Promise(resolve => { calls++; finish = resolve; }) });
  try {
    const a = await h.pair(), b = await h.pair();
    const x = memo(), y = memo();
    await sync(a.client, x);
    await sync(b.client, y);
    expect(await sync(a.client, part(x))).toEqual({ state: "processing" });
    expect(await sync(b.client, part(y))).toEqual({ state: "busy" });
    expect(calls).toBe(1);
    h.db.db.exec("CREATE TEMP TRIGGER fail_watch_ack BEFORE UPDATE OF first_id ON watch_receipts BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    finish(ready);
    expect(await sync(a.client, x)).toEqual({ state: "retry" });
    expect(h.db.db.prepare("SELECT id FROM records").all()).toHaveLength(0);
    h.db.db.exec("DROP TRIGGER fail_watch_ack");
    expect(await sync(b.client, y)).toEqual({ state: "processing" });
    expect(calls).toBe(2);
    finish(ready);
    expect(await sync(b.client, y)).toEqual({ state: "ready" });
    expect(h.db.db.prepare("SELECT id FROM records").all()).toHaveLength(2);
    expect(await sync(a.client, x)).toEqual({ state: "send", next: 0 });
    expect(await sync(a.client, part(x))).toEqual({ state: "processing" });
    finish(ready);
    expect(await sync(a.client, x)).toEqual({ state: "ready" });
    expect(h.db.db.prepare("SELECT id FROM records").all()).toHaveLength(4);
  } finally { await h.dispose(); }
});

test("owner settings are checked again before a pending automatic recognition becomes visible", async () => {
  let finish: (value: unknown) => void = () => {};
  const h = await running({ watchWorker: () => new Promise(resolve => { finish = resolve; }) });
  try {
    const { client } = await h.pair();
    seedVoiceprint(h.db, owner);
    const clip = memo(320_000, false);
    await sync(client, clip);
    await sync(client, part(clip));
    expect(await sync(client, part(clip, 256_000))).toEqual({ state: "processing" });
    seedVoiceprint(h.db, { ...owner, threshold: 0.67 });
    finish({ ...ready, matched_frames: 320_000 });
    expect(await sync(client, clip)).toEqual({ state: "retry" });
    expect(h.db.db.prepare("SELECT id FROM records").all()).toHaveLength(0);
  } finally { await h.dispose(); }
});

test("a pending transfer participates in preview, revalidation, and the exact deletion count", async () => {
  const h = await running({ watchWorker: async () => ready });
  try {
    const { client } = await h.pair();
    const one = memo(), two = memo();
    const empty = h.db.previewRecentDeletion(5);
    expect(empty.count).toBe(0);
    await sync(client, one);
    expect(() => h.db.forgetRecent(empty)).toThrow("预览已失效");
    const single = h.db.previewRecentDeletion(5);
    expect(single.count).toBe(1);
    await sync(client, part(one));
    expect(await sync(client, one)).toEqual({ state: "ready" });
    expect(() => h.db.forgetRecent(single)).toThrow("预览已失效");
    const saved = h.db.previewRecentDeletion(5);
    expect(saved.count).toBe(2);
    await sync(client, two);
    expect(() => h.db.forgetRecent(saved)).toThrow("预览已失效");
    const current = h.db.previewRecentDeletion(5);
    expect(current.count).toBe(3);
    expect(h.db.forgetRecent(current)).toEqual({ deleted: 3 });
    expect(await sync(client, two)).toEqual({ state: "removed" });
    expect(await sync(client, one)).toEqual({ state: "removed" });
    expect(h.db.previewRecentDeletion(5).count).toBe(0);
  } finally { await h.dispose(); }
});

test("a lost non-text result needs no second upload across restart and consent applies to one file", async () => {
  let count = 0;
  const h = await running({ watchWorker: async task => {
    count++;
    return task.manual ? { v: 1, matched_frames: 0, state: "empty", lines: [] } :
      { v: 1, matched_frames: 0, state: "needs_consent", lines: [] };
  } });
  try {
    let { client } = await h.pair();
    seedVoiceprint(h.db, owner);
    const scene = crypto.randomUUID();
    const first = { ...memo(320_000, false), scene };
    const second = { ...memo(320_000, false), scene };
    const reopen = async () => {
      const retry = new DeviceClient(client.hub, client.keys, await h.restart());
      retry.device = client.device;
      client = retry;
    };
    for (const clip of [first, second, { ...first, manual: true }]) {
      expect(await sync(client, clip)).toEqual({ state: "send", next: 0 });
      await sync(client, part(clip));
      await sync(client, part(clip, 256_000));
      await reopen();
      expect(await sync(client, clip)).toEqual({ state: clip.manual ? "empty" : "needs_consent" });
      expect(h.db.previewRecentDeletion(5).count).toBe(0);
    }
    expect(await sync(client, second)).toEqual({ state: "needs_consent" });
    expect((await client.send("watch.sync", { ...second, scene: crypto.randomUUID() })).status).toBe(409);
    expect(h.db.db.prepare("SELECT ticket FROM watch_receipts WHERE start_ms IS NOT NULL OR end_ms IS NOT NULL").all()).toHaveLength(0);
    expect(count).toBe(3);
  } finally { await h.dispose(); }
});

test("one uninterrupted watch capture has one scene across file rolls, with distinct receipts and later taps", async () => {
  const h = await running({ watchWorker: async () => ready });
  try {
    const { client } = await h.pair();
    const first = memo();
    first.start_ms = Date.now() - 40 * 60_000;
    const second = { ...memo(), start_ms: first.start_ms + 30 * 60_000, scene: first.id };
    const third = memo();
    for (const clip of [first, second, third]) {
      await sync(client, clip);
      await sync(client, part(clip));
      expect(await sync(client, clip)).toEqual({ state: "ready" });
    }
    expect(h.db.db.prepare("SELECT ticket FROM watch_receipts WHERE state='ready'").all()).toHaveLength(3);
    const rows = h.db.db.prepare("SELECT scope,count(*) n FROM conversation_alias_roots GROUP BY scope ORDER BY n DESC").all();
    expect(rows).toEqual([{ scope: "watch:" + client.device + ":" + first.id, n: 4 },
                          { scope: "watch:" + client.device + ":" + third.id, n: 2 }]);
  } finally { await h.dispose(); }
});

test("a shortened retention window pauses an in-flight transfer without marking it as deleted", async () => {
  let finish: (value: unknown) => void = () => {};
  const h = await running({ watchWorker: () => new Promise(resolve => { finish = resolve; }) });
  try {
    const { client } = await h.pair();
    const settings = new AudioStore(h.db);
    const old = { ...memo(), start_ms: Date.now() - 2 * 86_400_000 };
    expect(await sync(client, old)).toEqual({ state: "send", next: 0 });
    expect(await sync(client, part(old))).toEqual({ state: "processing" });
    settings.updateSettings({ retention_days: 1 });
    finish(ready);
    expect(await sync(client, old)).toEqual({ state: "expired" });
    expect(h.db.db.prepare("SELECT id FROM records").all()).toHaveLength(0);
    settings.updateSettings({ retention_days: 7 });
    expect(await sync(client, old)).toEqual({ state: "send", next: 0 });
    expect(await sync(client, part(old))).toEqual({ state: "processing" });
    finish(ready);
    expect(await sync(client, old)).toEqual({ state: "ready" });
  } finally { await h.dispose(); }
});

test("after restart only recent unfinished transfers need precise dates for deletion previews", async () => {
  const h = await running({ watchWorker: async () => ready });
  try {
    const { client } = await h.pair();
    const old = { ...memo(), start_ms: Date.now() - 2 * 86_400_000 };
    const fresh = memo();
    await sync(client, old);
    await sync(client, fresh);
    const retry = new DeviceClient(client.hub, client.keys, await h.restart());
    retry.device = client.device;
    const pending = h.db.db.prepare("SELECT start_ms FROM watch_receipts WHERE state='pending'").all();
    expect(pending).toEqual([{ start_ms: fresh.start_ms }]);
    expect(h.db.forgetRecent(h.db.previewRecentDeletion(1))).toEqual({ deleted: 1 });
    expect(await sync(retry, fresh)).toEqual({ state: "removed" });
    expect(await sync(retry, old)).toEqual({ state: "send", next: 0 });
  } finally { await h.dispose(); }
});

test("direct watch ingest joins out-of-order parts and keeps a quick new tap independent", async () => {
  const phrases = [
    ["走到第二座灯塔。", "把帆布包放回船上。"],
    ["下午风浪小。", "我们从北边回去。"],
    ["先去仓库。", "取两件救生衣。"],
  ];
  const h = await running({ watchWorker: async () => {
    const text = phrases.shift()!;
    return { ...ready, lines: samples.map((line, i) => ({ ...line, text: text[i] })) };
  } });
  try {
    const { client } = await h.pair();
    const start = Date.now() - 90_000;
    const first = { ...memo(), start_ms: start };
    const next = { ...memo(), start_ms: start + 950, scene: first.id };
    const separate = { ...memo(), start_ms: start + 1900 };
    for (const clip of [next, separate, first]) {
      await sync(client, clip);
      await sync(client, part(clip));
      expect(await sync(client, clip)).toEqual({ state: "ready" });
    }
    const groups = conversationsIn(h.db, start, start + 3000);
    expect(groups.map(g => g.record_ids.length)).toEqual([4, 2]);
    const detail = conversationDetail(h.db, groups[0]!.record_ids[3]!);
    expect(detail.record_ids).toEqual(groups[0]!.record_ids);
    expect(detail.turns.flatMap(turn => turn.sources?.map(s => s.record_id))).toEqual(detail.record_ids);
    expect(detail.records.map(row => row.body).join(" ")).toContain("取两件救生衣。");
    expect(detail.records.map(row => row.body).join(" ")).not.toContain("下午风浪小。");
  } finally { await h.dispose(); }
});
