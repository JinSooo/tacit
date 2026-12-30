import { expect, spyOn, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startRelay } from "../../relay/src/bun.ts";
import { defaultLimits, hello, RelayError } from "../../relay/src/core.ts";
import { toLocalIso, ulid } from "../../packages/record/index.ts";
import { saveConfig } from "../src/llm/config.ts";
import type { SettingsDeps } from "../src/settings.ts";
import { HubDB } from "../src/db.ts";
import { DistillStore } from "../src/distill/store.ts";
import { excludedDistillRoot } from "../src/distill/segment-exclusion.ts";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import { flushProjectionDraft, projectionHead, pruneProjection, resetProjection, relayProjectionBytes } from "../src/devices/projection-store.ts";
import { refreshHistoricalDraftDays } from "../src/devices/historical-drafts.ts";
import { Projection, type ProjectionPage } from "../src/devices/projection.ts";
import { dayMs, type RelayConfig } from "../src/devices/relay-store.ts";
import { updateDeviceRole } from "../src/devices/store.ts";
import { startServer } from "../src/server.ts";
import { responseSealer, suite } from "../src/devices/envelope.ts";
import syncText from "../../schema/fixtures/sync-text.json";
import { syncFixture } from "./generate-sync-fixture.ts";
import { decodePairing, DeviceClient, type ResponseEnvelope } from "../src/devices/client.ts";
import localAudio from "../../schema/fixtures/device-local-audio.json";
import localConversations from "../../schema/fixtures/device-local-conversation.json";
import { fixture, seedVoiceprint, setup, removeProjectionSchema } from "./helpers.ts";

const path = "/v1/settings/relay";
const id = () => randomBytes(16).toString("base64url");

async function hubFixture(restart?: () => void, ports?: { local: number; lan: number }, settings?: Partial<SettingsDeps>, defaultSyncURL?: string) {
  const ctx = setup();
  const probe = Bun.serve({ hostname: "0.0.0.0", port: ports?.lan ?? 0, fetch: () => new Response() });
  const lanPort = probe.port!;
  await probe.stop(true);
  writeFileSync(join(ctx.dir, "hub.json"), JSON.stringify({ lan_port: lanPort }));
  let now = Date.now();
  let key: string | null = null;
  const credentials = new Map<string, string>();
  const options = {
    db: ctx.db, token: ctx.config.token, agentToken: "fixture-agent-token", port: ports?.local ?? 0, settings: { dataDir: ctx.dir, restart, probePort: async () => {}, ...settings },
    deviceDeps: {
      defaultSyncURL, name: "测试中枢", addresses: () => ["192.0.2.2"], now: () => now,
      keys: { read: () => key, write: (value: string) => { key = value; } },
      relayKeys: {
        read: (space: string) => credentials.get(space) ?? null,
        write: (space: string, value: string) => { credentials.set(space, value); },
        remove: (space: string) => { credentials.delete(space); },
      },
    },
  };
  let server = startServer(options);
  const lan = `http://127.0.0.1:${lanPort}`;
  const admin = (route: string, method = "GET", body?: object) => fetch(new URL(route, server.url), {
    method, headers: { Authorization: `Bearer ${ctx.config.token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  async function invite(viewer = false) {
    const response = await admin("/v1/settings/devices/pairing", "POST", viewer ? { viewer } : undefined);
    expect(response.status).toBe(200);
    const pairing = decodePairing((await response.json() as { uri: string }).uri);
    return { pairing: pairing as typeof pairing & { relay?: RelayConfig }, phone: await DeviceClient.fromInvite(pairing, lan) };
  }
  async function pair(viewer = false, loopback = false) {
    const { pairing, phone: lanDevice } = await invite(viewer);
    const phone = loopback ? await DeviceClient.fromInvite(pairing, server.url.origin) : lanDevice;
    if (viewer) {
      const result = await phone.send<{ device_id: string }>("pair", { ...await phone.pairingBody(pairing), platform: "mac" });
      expect(result.status).toBe(200);
      phone.device = result.body.device_id;
    } else expect((await phone.pair(pairing)).status).toBe(200);
    return phone;
  }
  return {
    ...ctx, admin, credentials, invite, pair, lan,
    url: () => server.url,
    advance(ms: number) { now += ms; },
    time: () => new Date(now).toISOString(),
    async stop() { await server.stop(true); },
    start(url = options.deviceDeps.defaultSyncURL) { options.deviceDeps.defaultSyncURL = url; server = startServer(options); },
    async dispose() { await server.stop(true); ctx.cleanup(); },
  };
}

function relayFixture(options: Parameters<typeof startRelay>[0] = {}) {
  const relay = startRelay({ port: 0, hostname: "127.0.0.1", ...options });
  return { ...relay, url: `http://127.0.0.1:${relay.server.port}` };
}

const remote = (relay: RelayConfig, box: string, method = "GET", nonce?: string, body?: object, token = relay.token) =>
  fetch(`${relay.url}/v1/spaces/${relay.space}/boxes/${box}/messages${nonce ? "/" + nonce : ""}`, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function eventually<T>(get: () => Promise<T | undefined> | T | undefined, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await get();
    if (value !== undefined) return value;
    await Bun.sleep(15);
  } while (Date.now() < deadline);
  throw new Error("等待信箱状态超时");
}

async function list(relay: RelayConfig, box = relay.down, token = relay.token) {
  const response = await remote(relay, box, "GET", undefined, undefined, token);
  expect(response.status).toBe(200);
  return (await response.json() as { messages: { id: string }[] }).messages;
}

async function submit(relay: RelayConfig, phone: DeviceClient, op: string, body: object, ts: string, nonce = id(), message = nonce) {
  const input = { op: phone.wireOperation(op, body), body, ts, nonce };
  const envelope = await phone.envelope(input);
  expect((await remote(relay, relay.up, "PUT", message, envelope)).status).toBe(201);
  return message;
}

async function holdRequestAfterRejectedReply(
  hub: Awaited<ReturnType<typeof hubFixture>>, relay: ReturnType<typeof relayFixture>, box: RelayConfig, nonce: string,
) {
  const { store } = relay;
  const put = store.put;
  const capacity = store.limits.space_bytes;
  let held: Uint8Array | null = null;
  store.put = function(space, mailbox, id, bytes) {
    try { return put.call(this, space, mailbox, id, bytes); }
    catch (error) {
      if (space === box.space && mailbox === box.down && id === nonce && error instanceof RelayError && error.status === 507) {
        // Hold the original envelope once the relay refuses the reply, so an in-flight retry cannot race the restart.
        held = this.get(space, box.up, id);
        this.remove(space, box.up, id);
      }
      throw error;
    }
  };
  try {
    store.limits.space_bytes = 1;
    hub.start();
    const envelope = await eventually<Uint8Array>(() => held ?? undefined);
    return () => { expect(store.put(box.space, box.up, nonce, envelope)).toBe(true); };
  } finally {
    store.put = put;
    store.limits.space_bytes = capacity;
  }
}

async function replyWire(relay: RelayConfig, nonce: string) {
  return await eventually(async () => {
    const response = await remote(relay, relay.down, "GET", nonce);
    if (response.status === 404) return;
    expect(response.status).toBe(200);
    return await response.json() as ResponseEnvelope;
  });
}

async function reply<T>(phone: DeviceClient, relay: RelayConfig, nonce: string) {
  return await phone.open<T>(await replyWire(relay, nonce), nonce);
}

async function configure(hub: Awaited<ReturnType<typeof hubFixture>>, url: string, code?: string) {
  const response = await hub.admin(path, "PUT", { mode: "sync", url, code });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ mode: "custom", sync: true, url });
}

async function deviceConfig(phone: DeviceClient) {
  const response = await phone.send<{ relay: RelayConfig | null }>("relay", {});
  expect(response.status).toBe(200);
  return response.body.relay!;
}

test("settings.copy through the mailbox keeps both settings and keys out of persisted replies", async () => {
  const key = "synthetic-relay-settings-key";
  const hub = await hubFixture(undefined, undefined, { llm: { readKey: () => key } }), relay = relayFixture();
  try {
    const model = { provider: "openai-compatible", model: "synthetic-relay-model" };
    await saveConfig(hub.dir, { minute: model, hour: model, day: model });
    const viewer = await hub.pair(true), collector = await hub.pair();
    await configure(hub, relay.url);
    const box = await deviceConfig(viewer), collectBox = await deviceConfig(collector);
    const nonce = await submit(box, viewer, "settings.copy", {}, hub.time());
    const wire = await replyWire(box, nonce);
    expect(JSON.stringify(wire)).not.toContain(key);
    expect(await viewer.open(wire, nonce)).toEqual({ status: 200, body: {
      summary: { base_url: "https://api.openai.com/v1", model: model.model, reasoning_effort: null, key }, transcription: null,
    } });
    const denied = await submit(collectBox, collector, "settings.copy", {}, hub.time());
    expect((await reply(collector, collectBox, denied)).status).toBe(403);
    expect(JSON.stringify(hub.db.db.prepare("SELECT result FROM relay_receipts").all())).not.toContain(key);
    expect(JSON.stringify(hub.db.db.prepare("SELECT result FROM relay_receipts").all())).not.toContain(model.model);
    const operations = hub.db.db.prepare("SELECT status, attrs_json FROM operation_runs WHERE operation='settings.copy'").all();
    expect(operations).toContainEqual({ status: "succeeded", attrs_json: expect.any(String) });
    expect(JSON.stringify(operations)).not.toContain(key);
    expect(JSON.stringify(operations)).not.toContain(model.model);
  } finally {
    await hub.dispose();
    await relay.stop();
  }
});

test("sentence conflicts sent through the mailbox contain only the current version ID", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  try {
    const phone = await hub.pair(), mac = await hub.pair(true);
    updateDeviceRole(hub.db.db, mac.device, "admin");
    await configure(hub, relay.url);
    const root = fixture({ device: phone.device!, source: "android.audio", capture: { method: "asr" },
      source_ref: ulid(), body: "我：已放进纸盒" });
    expect((await phone.send("ingest", { records: [root] })).body).toMatchObject({ accepted: 1 });
    const edit = fixture({ device: phone.device!, source: "manual.correction", capture: { method: "manual" },
      corrects: root.id, body: "我：已放进抽屉", context: { extra: { conversation_line_correction: {
        expected_revision_id: root.id, line_index: 0, original_text: "昨天的内容",
      } } } });
    const direct = await phone.send("ingest", { records: [edit] });
    expect(direct).toMatchObject({ status: 409, body: { rejected: [
      { conflict: { current_revision_id: root.id, current_text: "已放进纸盒" } },
    ] } });
    const phoneBox = await deviceConfig(phone), macBox = await deviceConfig(mac);
    const safe = { current_revision_id: root.id, current_text: null };
    const single = await reply(phone, phoneBox, await submit(phoneBox, phone, "ingest", { records: [edit] }, hub.time()));
    const batch = await reply(phone, phoneBox, await submit(phoneBox, phone, "ingest", { records: [edit, edit] }, hub.time()));
    const viewer = await reply(mac, macBox, await submit(macBox, mac, "records.create", { ...edit, device: mac.device! }, hub.time()));
    expect(single).toMatchObject({ status: 409, body: { rejected: [{ conflict: safe }] } });
    expect(batch).toMatchObject({ status: 200, body: { rejected: [{ conflict: safe }, { conflict: safe }] } });
    expect(viewer).toMatchObject({ status: 409, body: { ...safe, rejected: [{ conflict: safe }] } });
    for (const response of [single, batch, viewer]) expect(JSON.stringify(response)).not.toContain("已放进纸盒");
  } finally { await hub.dispose(); relay.stop(true); }
});

test("手机通过信箱读取和上传总结时收到后台可接收的要点上限", async () => {
  const hub = await hubFixture(), relay = relayFixture({ createCode: "fixture-code" });
  try {
    const phone = await hub.pair();
    await configure(hub, relay.url, "fixture-code");
    const box = await deviceConfig(phone);
    const to = Date.parse(hub.time());
    const read = await submit(box, phone, "conversations", { from: to - dayMs, to }, hub.time());
    expect(await reply(phone, box, read)).toEqual({ status: 200, body: { conversations: [], summary_max_points: 7 } });
    const write = await submit(box, phone, "conversations.put", { summarizing: true, summaries: [] }, hub.time());
    expect(await reply(phone, box, write)).toEqual({ status: 200, body: { saved: [], stale: [], summary_max_points: 7 } });
  } finally {
    await hub.dispose();
    relay.stop(true);
  }
});

test("a collection phone receives the vocabulary in its encrypted relay summary reply only while enabled", async () => {
  const hub = await hubFixture(), relay = relayFixture({ createCode: "fixture-code" });
  try {
    const phone = await hub.pair();
    await configure(hub, relay.url, "fixture-code");
    const box = await deviceConfig(phone);
    const repo = "/sample/glass-lantern";
    new DistillStore(hub.db).upsertProject({ id: repo, name: "Glass Lantern", keys: { repos: [repo], hosts: [], chats: [] } });
    const evidence = fixture({ context: { repo }, t_start: hub.time() });
    expect(hub.db.ingest([evidence]).accepted).toBe(1);
    const to = Date.parse(hub.time());
    const put = async (summarizing: boolean) => reply(phone, box,
      await submit(box, phone, "conversations.put", { summarizing }, hub.time()));
    const read = (hash = "") => submit(box, phone, "conversations", { from: to - dayMs, to, known_terms_hash: hash }, hub.time());
    expect((await put(true)).status).toBe(200);
    const nonce = await read();
    const wire = await replyWire(box, nonce);
    expect(JSON.stringify(wire)).not.toContain("Glass Lantern");
    const terms = ["Glass Lantern", "glass-lantern"];
    expect((await phone.open(wire, nonce)).body).toMatchObject({ known_terms: terms });
    const hash = createHash("sha256").update(terms.join("\n")).digest("hex");
    // Polls whose list did not change carry no names, so they must not be queued for mailbox withdrawal.
    const tracked = () => (hub.db.db.prepare("SELECT COUNT(*) AS n FROM relay_projection_replies").get() as { n: number }).n;
    const withTerms = tracked();
    expect(withTerms).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) expect((await reply(phone, box, await read(hash))).body).not.toHaveProperty("known_terms");
    expect(tracked()).toBe(withTerms);
    expect(hub.db.delete(evidence.id)).toBe(true);
    expect((await reply(phone, box, await read(hash))).body).toMatchObject({ known_terms: [] });
    expect((await remote(box, box.down, "GET", nonce)).status).toBe(404);
    expect((await put(false)).status).toBe(200);
    expect((await reply(phone, box, await read(hash))).body).not.toHaveProperty("known_terms");
  } finally {
    await hub.dispose();
    relay.stop(true);
  }
});

test("a correction withdraws an unread legacy summary reply from a collect phone's mailbox", async () => {
  const hub = await hubFixture(), relay = relayFixture({ createCode: "fixture-code" });
  try {
    const phone = await hub.pair();
    await configure(hub, relay.url, "fixture-code");
    const box = await deviceConfig(phone);
    const { legacyPull, newPull, newPut } = localConversations.wire;
    const scene = legacyPull.reply.conversations[0]!;
    const records = scene.record_ids.map((id, i) => fixture({ id, device: phone.device!, source: "android.audio",
      source_ref: "fixture-relay-summary-" + i, t_start: new Date(scene.start_ms + i * 100).toISOString(),
      t_end: new Date(scene.end_ms).toISOString(), title: scene.title, body: scene.summary }));
    expect((await phone.send("ingest", { records })).body).toMatchObject({ accepted: records.length });
    expect((await phone.send(newPut.op, { summarizing: true, summaries: [scene] })).body).toEqual(newPut.reply);
    const nonce = await submit(box, phone, legacyPull.op, legacyPull.body, hub.time());
    expect((await reply(phone, box, nonce)).body).toEqual(legacyPull.reply);
    expect((await reply(phone, box, await submit(box, phone, newPull.op, newPull.body, hub.time()))).body)
      .toMatchObject({ conversations: newPull.reply.conversations });
    const revision = Object.values(newPut.body.summaries[0]!.record_revisions).at(-1)!;
    const correction = fixture({ id: revision, device: phone.device!, source: "manual.correction",
      corrects: records[1]!.id, capture: { method: "manual" }, body: newPut.body.summaries[0]!.summary });
    expect((await phone.send("ingest", { records: [correction] })).body).toMatchObject({ accepted: 1 });
    const current = await submit(box, phone, legacyPull.op, legacyPull.body, hub.time());
    expect((await reply(phone, box, current)).body).toMatchObject({ conversations: [] });
    await eventually(async () => (await remote(box, box.down, "GET", nonce)).status === 404 ? true : undefined);
  } finally {
    await hub.dispose();
    relay.stop(true);
  }
});

test("旧手机信箱暂停写入，更新后能补传，断开前已交付的删除仍生效", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  try {
    const phone = await hub.pair();
    await configure(hub, relay.url);
    const box = await deviceConfig(phone);
    const old = async (op: string, body: object) => {
      const nonce = id();
      const envelope = await phone.envelope({ op, body, ts: hub.time(), nonce });
      expect((await remote(box, box.up, "PUT", nonce, envelope)).status).toBe(201);
      return reply(phone, box, nonce);
    };
    const record = fixture({ device: phone.device!, source: "android.audio", source_ref: "fixture-upgrade" });
    const body = { records: [record] };
    expect((await old("ingest", body)).status).toBe(426);
    expect(hub.db.stored(record.id)).toBeNull();
    expect((await reply(phone, box, await submit(box, phone, "ingest", body, hub.time()))).status).toBe(200);
    expect(hub.db.stored(record.id)?.id).toBe(record.id);
    expect((await old("delete", { ids: [record.id] })).status).toBe(200);
    expect(hub.db.stored(record.id)).toBeNull();
  } finally {
    await hub.dispose();
    await relay.stop();
  }
}, 20_000);

test("管理令牌隔离，真实信箱上传、跨重启防重放并丢弃错投和错误消息编号", async () => {
  const hub = await hubFixture(), relay = relayFixture({ createCode: "fixture-code" });
  try {
    expect((await hub.admin(path, "PUT", { mode: "sync", url: "http://example.test" })).status).toBe(400);
    expect((await hub.admin(path + "/test", "POST", { url: hub.url().origin })).status).toBe(400);
    const probe = await hub.admin(path + "/test", "POST", { url: relay.url });
    expect(await probe.json()).toMatchObject({ tacit_relay: 1 });
    expect((await hub.admin(path, "PUT", { mode: "sync", url: relay.url, code: "wrong" })).status).toBe(403);
    const phone = await hub.pair(), other = await hub.pair();
    expect(await deviceConfig(phone)).toBeNull();
    await configure(hub, relay.url, "fixture-code");
    const box = await deviceConfig(phone);
    const spaceToken = hub.credentials.get(box.space)!;
    expect((await fetch(hub.lan + path, { headers: { Authorization: `Bearer ${hub.config.token}` } })).status).toBe(404);
    expect((await fetch(new URL(path, hub.url()), { headers: { Authorization: "Bearer fixture-agent-token" } })).status).toBe(403);
    const record = fixture({ device: phone.device!, source: "android.audio", source_ref: "audio:fixture-relay" });
    const lastWeek = new Date(Date.parse(hub.time()) - 7 * dayMs).toISOString();
    const nonce = await submit(box, phone, "ingest", { records: [record] }, lastWeek);
    expect(await reply(phone, box, nonce)).toMatchObject({ status: 200, body: { accepted: 1 } });
    expect(hub.db.get(record.id)).not.toBeNull();
    await eventually(async () => (await list(box, box.up, spaceToken)).length === 0 || undefined);
    await remote(box, box.down, "DELETE", nonce);

    await hub.stop();
    hub.start();
    expect(await phone.send("sync", { cursor: 0 }, { nonce })).toEqual({ status: 400, body: { error: "请求 nonce 已使用" } });
    const replayed = fixture({ device: phone.device!, source: "android.audio", source_ref: "audio:fixture-replay" });
    const wrongDevice = fixture({ device: other.device!, source: "android.audio", source_ref: "audio:fixture-misroute" });
    const wrongID = fixture({ device: phone.device!, source: "android.audio", source_ref: "audio:fixture-wrong-id" });
    await submit(box, phone, "ingest", { records: [replayed] }, hub.time(), nonce);
    await submit(box, other, "ingest", { records: [wrongDevice] }, hub.time());
    await submit(box, phone, "ingest", { records: [wrongID] }, hub.time(), id(), id());
    await eventually(async () => (await list(box, box.up, spaceToken)).length === 0 || undefined);
    expect(await list(box)).toEqual([]);
    for (const ts of [Date.parse(hub.time()) - 31 * dayMs, Date.parse(hub.time()) + 11 * 60_000]) {
      const expired = await submit(box, phone, "relay", {}, new Date(ts).toISOString());
      expect(await reply(phone, box, expired)).toMatchObject({ status: 400, body: { error: "请求时间无效或已过期" } });
    }
    for (const entry of [replayed, wrongDevice, wrongID]) expect(hub.db.get(entry.id)).toBeNull();
    const status = await (await hub.admin("/v1/status")).text();
    expect(JSON.parse(status).relay).toMatchObject({ connected: true, unprocessable: 2, last_fetch_at: expect.any(String) });
    expect(status).not.toContain(box.token);
    expect(status).not.toContain(spaceToken);
    expect(await (await hub.admin(path)).text()).not.toContain(box.token);

    expect((await hub.admin(`/v1/settings/devices/${phone.device}`, "DELETE")).status).toBe(200);
    expect((await remote(box, box.down)).status).toBe(401);
    expect(hub.db.get(record.id)).not.toBeNull();
  } finally { await hub.dispose(); relay.stop(true); }
});

test("配对回执跨重启和直连/信箱可恢复，两个临时信箱到期关闭", async () => {
  const hub = await hubFixture(undefined, { local: 48617, lan: 48616 }), relay = relayFixture({ port: 48618 });
  try {
    await configure(hub, relay.url);
    const originalSeed = localAudio.wire.pairSeed.initial_voiceprint;
    seedVoiceprint(hub.db, originalSeed);
    const { pairing, phone } = await hub.invite();
    const temporary = pairing.relay!;
    expect(temporary.url).toBe(relay.url);
    expect(typeof temporary.token).toBe("string");
    expect((await remote(temporary, temporary.up)).status).toBe(403);
    const body = await phone.pairingBody(pairing);
    const nonce = await submit(temporary, phone, "pair", body, hub.time());
    const paired = await reply<{ device_id: string; relay: RelayConfig }>(phone, temporary, nonce);
    expect(paired).toMatchObject({ status: 200, body: { relay: { url: relay.url }, initial_voiceprint: originalSeed } });
    seedVoiceprint(hub.db, { ...originalSeed, vector: [...originalSeed.vector].reverse() });
    const { newSync, noCleanup } = localAudio.wire;
    phone.device = paired.body.device_id;
    expect(paired.body.relay.up).not.toBe(temporary.up);
    expect(await deviceConfig(phone)).toEqual(paired.body.relay);
    const cleanup = await submit(paired.body.relay, phone, newSync.op, newSync.body, hub.time());
    expect(await reply(phone, paired.body.relay, cleanup)).toEqual({ status: 200, body: noCleanup });
    const relayOp = await submit(paired.body.relay, phone, "relay", {}, hub.time());
    expect(await reply(phone, paired.body.relay, relayOp)).toEqual({ status: 200, body: { relay: paired.body.relay, role: "collect" } });
    expect((await remote(temporary, temporary.down, "DELETE", nonce)).status).toBe(200);
    await hub.stop();
    hub.start();
    const retryDirect = new DeviceClient(phone.hub, phone.keys, hub.lan);
    expect(await retryDirect.send("pair", body, { nonce })).toEqual(paired);
    const retryFromMailbox = await submit(temporary, retryDirect, "pair", body, hub.time());
    expect(await reply(retryDirect, temporary, retryFromMailbox)).toEqual(paired);

    const inviteResponse = await hub.admin("/v1/settings/devices/pairing", "POST", { role: "admin" });
    const directInvite = decodePairing((await inviteResponse.json() as { uri: string }).uri);
    const direct = await DeviceClient.fromInvite(directInvite, hub.lan);
    const directBody = { ...await direct.pairingBody(directInvite), name: "合成管理 Mac", platform: "mac" };
    type AdminReceipt = { device_id: string; hub_id: string; relay: RelayConfig };
    const directReply = await direct.send<AdminReceipt>("pair", directBody);
    expect(directReply).toMatchObject({ status: 200, body: { role: "admin", relay: { url: relay.url } } });
    const retryBox = directInvite.relay!;
    const retryNonce = await submit(retryBox, direct, "pair", directBody, hub.time());
    expect(await reply(direct, retryBox, retryNonce)).toEqual(directReply);
    expect(hub.db.db.prepare("SELECT id FROM devices").all()).toHaveLength(2);

    direct.device = directReply.body.device_id;
    const agent = await suite.kem.generateKeyPair();
    const agent_pk = Buffer.from(await suite.kem.serializePublicKey(agent.publicKey)).toString("base64url");
    const agentBox = directReply.body.relay;
    const enrollment = await reply<Record<string, unknown>>(direct, agentBox, await submit(agentBox, direct, "agent.enroll", { agent_pk }, hub.time()));
    expect(enrollment).toEqual({ status: 200, body: { device_id: expect.stringMatching(/^agent-/), hub_id: directInvite.hub_id } });
    expect(await direct.send("agent.enroll", { agent_pk })).toEqual(enrollment);
    expect(hub.db.db.prepare("SELECT id FROM devices WHERE role='agent'").all()).toHaveLength(1);
    // A1 审查回归：低阶公钥不能登记；换信箱时只直连的 AI 身份不分配信箱。
    expect((await direct.send("agent.enroll", { agent_pk: Buffer.alloc(32).toString("base64url") })).status).toBe(400);
    const other = relayFixture();
    try {
      await configure(hub, other.url);
      expect(hub.db.db.prepare("SELECT b.device FROM relay_mailboxes b JOIN devices d ON d.id=b.device WHERE d.role='agent'").all()).toEqual([]);
      expect(hub.db.db.prepare("SELECT b.device FROM relay_mailboxes b WHERE b.device=?").all(direct.device)).not.toEqual([]);
    } finally { await configure(hub, relay.url); other.stop(true); }

    hub.advance(10 * 60_000);
    await hub.stop();
    hub.start();
    for (const box of [temporary, retryBox]) {
      await eventually(async () => (await remote(box, box.down)).status === 401 || undefined);
    }
  } finally { await hub.dispose(); relay.stop(true); }
});

test("换信箱和关闭会通知旧设备，旧空间仍可取信并在七天后删除", async () => {
  const hub = await hubFixture(), first = relayFixture(), second = relayFixture();
  try {
    const phone = await hub.pair();
    await configure(hub, first.url);
    const a = await deviceConfig(phone);
    await configure(hub, second.url);
    const b = await deviceConfig(phone);
    const moveA = await eventually(async () => (await list(a))[0]?.id);
    expect(await phone.openPayload(await replyWire(a, moveA), moveA)).toEqual({ kind: "relay.moved", relay: b });
    const viaOld = await submit(a, phone, "sync", { cursor: 0 }, hub.time());
    expect(await reply(phone, a, viaOld)).toMatchObject({ status: 200 });

    expect((await hub.admin(path, "PUT", { mode: "off" })).status).toBe(200);
    expect(await deviceConfig(phone)).toBeNull();
    const moveB = await eventually(async () => (await list(b))[0]?.id);
    expect(await phone.openPayload(await replyWire(b, moveB), moveB)).toEqual({ kind: "relay.moved", relay: null });
    expect(await (await hub.admin(path)).json()).toMatchObject({
      mode: "off", retiring: [{ url: first.url, retire_at: expect.any(String) }, { url: second.url, retire_at: expect.any(String) }],
    });
    await hub.stop();
    hub.advance(7 * dayMs + 1);
    hub.start();
    await eventually(() => hub.credentials.size === 0 || undefined);
    expect((await remote(a, a.down)).status).toBe(401);
    expect((await remote(b, b.down)).status).toBe(401);
    expect(await (await hub.admin(path)).json()).toMatchObject({ mode: "off", retiring: [] });
  } finally { await hub.dispose(); first.stop(true); second.stop(true); }
});

test("回执写入失败后重启可补发原结果，已执行的请求不再执行", async () => {
  const hub = await hubFixture(), limits = { ...defaultLimits }, relay = relayFixture({ limits });
  try {
    const phone = await hub.pair();
    await configure(hub, relay.url);
    const box = await deviceConfig(phone);
    await hub.stop();
    const record = fixture({ device: phone.device!, source: "android.audio", source_ref: "audio:fixture-recovery" });
    const nonce = await submit(box, phone, "ingest", { records: [record] }, hub.time());
    const restoreRequest = await holdRequestAfterRejectedReply(hub, relay, box, nonce);
    expect(hub.db.get(record.id)).not.toBeNull();
    await hub.stop();
    restoreRequest();
    expect((await list(box, box.up, hub.credentials.get(box.space))).map(m => m.id)).toEqual([nonce]);
    expect(await list(box)).toEqual([]);
    hub.start();
    expect(await reply(phone, box, nonce)).toMatchObject({ status: 200, body: { accepted: 1, duplicates: 0 } });
    await eventually(async () => (await list(box, box.up, hub.credentials.get(box.space))).length === 0 || undefined);
  } finally { await hub.dispose(); relay.stop(true); }
});

test("an offline guarded Android upload stays excluded when the mailbox loses its receipt", async () => {
  const hub = await hubFixture(), relay = relayFixture({ limits: { ...defaultLimits } });
  try {
    const phone = await hub.pair();
    await configure(hub, relay.url);
    const box = await deviceConfig(phone);
    const record = fixture({ device: phone.device!, source: "android.audio", source_ref: "audio:guarded-offline",
      t_start: hub.time(), body: "I checked the museum inventory.", capture: { method: "asr" } });
    const upload = { records: [{ ...record, distill_excluded: true }] };
    await hub.stop();
    const nonce = await submit(box, phone, "ingest", upload, hub.time());
    expect(hub.db.stored(record.id)).toBeNull();

    const restoreEnvelope = await holdRequestAfterRejectedReply(hub, relay, box, nonce);
    expect(hub.db.stored(record.id)?.body).toBe(record.body);
    expect(excludedDistillRoot(hub.db, record.id)).toBe(true);
    await hub.stop();
    restoreEnvelope();
    expect(await list(box)).toEqual([]);
    hub.start();
    expect(await reply(phone, box, nonce)).toEqual({
      status: 200, body: { accepted: 1, duplicates: 0, summary_exclusions: true, rejected: [] },
    });
    const retry = await submit(box, phone, "ingest", upload, hub.time());
    expect(await reply(phone, box, retry)).toEqual({
      status: 200, body: { accepted: 0, duplicates: 1, summary_exclusions: true, rejected: [] },
    });
    expect(excludedDistillRoot(hub.db, record.id)).toBe(true);
  } finally { await hub.dispose(); relay.stop(true); }
});

test("a reachable relay can answer its connection check after one scheduler tick", async () => {
  const hub = await hubFixture();
  const relay = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (new URL(request.url).pathname !== "/v1/hello") return new Response(null, { status: 404 });
    await Bun.sleep(5_300);
    return hello(defaultLimits);
  } });
  try {
    const response = await hub.admin(path + "/test", "POST", { url: relay.url.origin });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ tacit_relay: 1 });
  } finally { await relay.stop(true); await hub.dispose(); }
}, 15_000);

test("能连上但不是信箱的地址提示“不是 Tacit 信箱”，不当成连不上", async () => {
  const hub = await hubFixture();
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("not found", { status: 404 }) });
  try {
    const url = `http://127.0.0.1:${site.port}`;
    for (const [route, method, body] of [[path + "/test", "POST", { url }], [path, "PUT", { mode: "sync", url }]] as const) {
      const response = await hub.admin(route, method, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "地址不是 Tacit 信箱" });
    }
  } finally { await hub.dispose(); await site.stop(true); }
});

test("回执还没投出去时删掉记录，回执随删除清掉，原请求不再执行", async () => {
  const hub = await hubFixture(), limits = { ...defaultLimits }, relay = relayFixture({ limits });
  try {
    const phone = await hub.pair();
    await configure(hub, relay.url);
    const box = await deviceConfig(phone);
    await hub.stop();
    const record = fixture({ device: phone.device!, source: "android.audio", source_ref: "audio:fixture-erase" });
    const nonce = await submit(box, phone, "ingest", { records: [record] }, hub.time());
    const restoreRequest = await holdRequestAfterRejectedReply(hub, relay, box, nonce);
    expect(hub.db.get(record.id)).not.toBeNull();
    await hub.stop();
    expect(hub.db.db.prepare("SELECT COUNT(*) AS n FROM relay_receipts").get()).toEqual({ n: 1 });
    expect(hub.db.deleteMany([record.id])).toBe(1);
    expect(hub.db.db.prepare("SELECT COUNT(*) AS n FROM relay_receipts").get()).toEqual({ n: 0 });
    restoreRequest();
    hub.start();
    await eventually(async () => (await list(box, box.up, hub.credentials.get(box.space))).length === 0 || undefined);
    expect(await list(box)).toEqual([]);
    expect(hub.db.get(record.id)).toBeFalsy();
  } finally { await hub.dispose(); relay.stop(true); }
});

test("v13 加密数据库升级到 v16，保留配对记录并清理迁移备份", () => {
  const ctx = setup();
  try {
    removeProjectionSchema(ctx.db.db);
    ctx.db.db.exec(`
      DROP TABLE device_nonces; DROP TABLE relay_mailboxes; DROP TABLE relay_spaces; DROP TABLE relay_receipts;
      INSERT INTO devices VALUES ('android-abcd2345','测试手机','android',X'00','2026-11-23','2026-11-23');
      PRAGMA user_version=13;
    `);
    ctx.db.close();
    const db = new HubDB(ctx.file, ctx.config.dbKey);
    try {
      expect(db.db.pragma("user_version", { simple: true })).toBe(19);
      expect(db.db.prepare("SELECT id FROM devices").all()).toEqual([{ id: "android-abcd2345" }]);
      expect(db.db.prepare("SELECT * FROM device_nonces").all()).toEqual([]);
      expect(existsSync(ctx.file + ".migration-v13.bak")).toBe(false);
    } finally { db.close(); }
  } finally { ctx.cleanup(); }
});

test("信箱离线时移除设备并保留待吊销项，重连时吊销并删信箱", async () => {
  const hub = await hubFixture(), file = join(hub.dir, "fixture-relay.sqlite");
  let relay = relayFixture({ db: file });
  let online = true;
  try {
    const removed = await hub.pair(), kept = await hub.pair();
    await configure(hub, relay.url);
    const box = await deviceConfig(removed);
    const port = relay.server.port!;
    relay.stop(true);
    online = false;
    const removal = await hub.admin(`/v1/settings/devices/${removed.device}`, "DELETE");
    expect(removal.status).toBe(503);
    expect(await removal.json()).toMatchObject({ error: "本机权限已更改，尚未同步到信箱，请联网后再试" });
    expect(hub.db.db.prepare("SELECT state, token FROM relay_mailboxes WHERE device=?").get(removed.device))
      .toEqual({ state: "revoked", token: null });
    const wire = await removed.envelope({ op: "sync", body: { cursor: 0 }, nonce: id(), ts: hub.time() });
    expect((await removed.post(wire)).status).toBe(401);
    expect((await kept.send("sync", { cursor: 0 })).status).toBe(200);

    relay = relayFixture({ db: file, port });
    online = true;
    await hub.stop();
    hub.start();
    await eventually(async () => (await remote(box, box.down)).status === 401 || undefined);
    await eventually(() => !hub.db.db.prepare("SELECT 1 FROM relay_mailboxes WHERE device=?").get(removed.device) || undefined);
  } finally {
    if (online) relay.stop(true);
    await hub.dispose();
  }
});

test("手机经信箱断开：中枢移除它并删掉它的信箱，别的手机照常", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  try {
    const leaving = await hub.pair(), kept = await hub.pair();
    await configure(hub, relay.url);
    const box = await deviceConfig(leaving);
    await submit(box, leaving, "leave", {}, hub.time());
    await eventually(() => !hub.db.db.prepare("SELECT 1 FROM devices WHERE id=?").get(leaving.device) || undefined);
    await eventually(() => !hub.db.db.prepare("SELECT 1 FROM relay_mailboxes WHERE device=?").get(leaving.device) || undefined);
    await eventually(async () => (await remote(box, box.down)).status === 401 || undefined);
    expect((await kept.send("sync", { cursor: 0 })).status).toBe(200);
  } finally {
    relay.stop(true);
    await hub.dispose();
  }
});

function projectionItem(record: ReturnType<typeof fixture>, project_id: string | null = null) {
  return {
    id: record.id, record_ids: [record.id], project_id,
    title: record.title, description: record.body, t_start: record.t_start, t_end: record.t_start,
    active_seconds: 60, sources: [record.source], apps: [],
    evidence: [{ id: record.id, at: record.t_start, source: record.source, title: record.title }],
  };
}

function projectionDay(store: DistillStore, date: string, records: ReturnType<typeof fixture>[]) {
  store.upsertDay({ date, brief: "苗圃安排", needs_regen: 0, updated_at: new Date().toISOString(), detail: {
    summary: "苗圃安排", cutoff: records.at(-1)?.t_start, items: records.map(record => projectionItem(record, "garden")),
    record_ids: records.map(r => r.id), omitted_record_ids: [],
  } });
}

function projectionThread(store: DistillStore, id: string, rows: ReturnType<typeof fixture>[], title = "整理苗圃") {
  store.upsertThread({ id, project_id: "garden", status: "active", domain: "work", title, brief: "已经检查苗圃",
    detail: { goal: "规划新苗床", progress: "核对完图纸", internal: "内部字段不传" },
    last_ms: Date.now() - 60_000, needs_regen: 0, updated_at: new Date().toISOString() });
  const time = Date.parse(rows[0]!.t_start);
  const frame = `frame-${id}`;
  store.createFrame({ id: frame, key: frame, t_start_ms: time, t_end_ms: time, record_ids: rows.map(r => r.id),
    chars: 10, private: Number(rows.some(r => r.sensitivity === "private")), status: "new" });
  store.assign(frame, id, "rule", 1);
}

test("segment exclusion purges an old mailbox projection reply and lets the viewer reread the original", async () => {
  const relay = relayFixture(), hub = await hubFixture();
  try {
    await configure(hub, relay.url);
    const { pairing, phone: viewer } = await hub.invite(true);
    const inviteBox = pairing.relay!;
    const pairId = await submit(inviteBox, viewer, "pair", { ...await viewer.pairingBody(pairing), platform: "mac" }, hub.time());
    const paired = await reply<{ device_id: string; relay: RelayConfig }>(viewer, inviteBox, pairId);
    expect(paired.status).toBe(200);
    viewer.device = paired.body.device_id;
    const box = paired.body.relay;
    const before = (await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 })).body;
    await viewer.send("projection.ack", { cursor: before.cursor, epoch: before.epoch });
    const date = localDateString(Date.parse(hub.time()) - 2 * dayMs);
    const record = fixture({ source: "manual.note", t_start: date + "T08:00:00Z", body: "The greenhouse tags were sorted." });
    expect(hub.db.ingest([record]).accepted).toBe(1);
    projectionDay(new DistillStore(hub.db), date, [record]);
    const cursor = { cursor: before.cursor, epoch: before.epoch };
    const oldReply = await submit(box, viewer, "projection.pull", cursor, hub.time());
    expect(JSON.stringify((await reply(viewer, box, oldReply)).body)).toContain(record.body);

    expect((await hub.admin(`/v1/days/${date}/segments/${record.id}/exclude`, "POST", {
      t_start: record.t_start, record_ids: [record.id],
    })).status).toBe(200);
    const withdrawal = await eventually(async () => {
      for (const { id } of await list(box)) {
        const response = await remote(box, box.down, "GET", id);
        if (response.status !== 200) continue;
        const value = await viewer.openPayload<Record<string, unknown>>(await response.json() as ResponseEnvelope, id);
        if (value.kind === "projection.invalidate") return value;
      }
    });
    expect(withdrawal.items).toContainEqual({ kind: "day", id: date });
    expect((await remote(box, box.down, "GET", oldReply)).status).toBe(404);
    const fresh = await submit(box, viewer, "projection.pull", cursor, hub.time());
    expect(JSON.stringify((await reply(viewer, box, fresh)).body)).not.toContain(record.body);
    const raw = await submit(box, viewer, "records.get", { ids: [record.id] }, hub.time());
    expect((await reply(viewer, box, raw)).body).toMatchObject({ records: [{ id: record.id, body: record.body }] });
  } finally { relay.stop(true); await hub.dispose(); }
});

test("查看邀请限定 Mac；Android 和伪装请求无权读取，WebSocket 只发鉴权后的删除序号", async () => {
  const hub = await hubFixture();
  let socket: WebSocket | undefined;
  try {
    const android = await hub.pair();
    const unauthorized = await hub.invite();
    const attempted = await unauthorized.phone.send("pair", { ...await unauthorized.phone.pairingBody(unauthorized.pairing), platform: "mac", viewer: true });
    expect(attempted.status).toBe(200);
    expect(attempted.body.role).toBe("collect");
    const viewer = await hub.pair(true, true);
    expect(viewer.device).toMatch(/^mac-/);
    expect((await android.send("projection.pull", { cursor: 0, device: viewer.device })).status).toBe(403);
    expect((await android.send("records.list", {})).status).toBe(403);
    expect((await viewer.send("delete", { ids: [fixture().id] })).status).toBe(200);
    const record = fixture({ title: "测试折叠温室" });
    hub.db.ingest([record]);

    const envelope = await viewer.envelope({ op: "events.subscribe", body: {}, ts: hub.time(), nonce: id() });
    const events: { seq: number; epoch: number; urgent: boolean }[] = [];
    const url = new URL("/v1/device/events", hub.url());
    url.protocol = "ws:";
    socket = new WebSocket(url);
    socket.onopen = () => socket?.send(JSON.stringify(envelope));
    socket.onmessage = event => events.push(JSON.parse(String(event.data)));
    await eventually(() => events[0]);
    const before = projectionHead(hub.db.db).seq;
    const worker = new HubDB(hub.file, hub.config.dbKey);
    try { expect(worker.delete(record.id)).toBe(true); } finally { worker.close(); }
    const event = await eventually(() => events.find(event => event.urgent && event.seq > before));
    expect(Object.keys(event).sort()).toEqual(["epoch", "seq", "urgent"]);
    const page = await viewer.send<ProjectionPage>("projection.pull", { cursor: before, epoch: event.epoch });
    expect(page.body.changes).toContainEqual(expect.objectContaining({ kind: "record_gone", id: record.id, op: "delete" }));
  } finally { socket?.close(); await hub.dispose(); }
});

test("投影与按需读取撤掉私密内容，混合事项仅保留有公开依据的事实", async () => {
  const hub = await hubFixture();
  try {
    const viewer = await hub.pair(true);
    const now = Date.parse(hub.time()), date = localDateString(now - 2 * dayMs);
    const t_start = date + "T12:00:00Z";
    const pub = fixture({ t_start, source: "manual.note", title: "公开苗床", body: "公开苗床已贴标签" });
    const mixed = fixture({ t_start, source: "manual.note", title: "公开外侧苗床", body: "公开外侧苗床已清理" });
    const hidden = fixture({ t_start, title: "私密水池名称", body: "私密水池正文", sensitivity: "private" });
    const entirely = fixture({ t_start, title: "私密花盆名称", body: "私密花盆正文", sensitivity: "private" });
    hub.db.ingest([pub, mixed, hidden, entirely]);
    const store = new DistillStore(hub.db);
    store.upsertProject({ id: "garden", name: "试验苗圃", confirmed: 1, keys: { repos: [], hosts: [], chats: [] }, brief: "混合的项目概况" });
    projectionThread(store, "public", [pub]);
    projectionThread(store, "mixed", [mixed, hidden], "私密水池派生标题");
    projectionThread(store, "hidden", [entirely], "私密花盆派生标题");
    const factBase = { kind: "open" as const, origin: "user" as const, thread_id: "mixed", project_id: "garden", valid_at: t_start, created_at: t_start };
    store.writeFact({ ...factBase, id: "mixed-private", evidence: [hidden.id, mixed.id], text: "私密水池派生事实" });
    store.writeFact({ ...factBase, id: "mixed-public", evidence: [mixed.id], text: "外侧苗床待补标签" });
    projectionDay(store, date, [pub, hidden]);
    const first = (await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 })).body;
    const firstWire = JSON.stringify(first);
    for (const secret of ["私密", hidden.id, entirely.id, "混合的项目概况", "内部字段不传"]) expect(firstWire).not.toContain(secret);
    expect(firstWire).toContain("外侧苗床待补标签");
    expect(firstWire).toContain("整理苗圃");
    expect(first.changes.find(change => change.kind === "thread" && change.id === "mixed")).toMatchObject({ data: { brief: null, detail: null } });
    expect(first.changes.find(change => change.kind === "thread" && change.id === "hidden")).toMatchObject({ op: "delete" });

    const correction = fixture({ source: "manual.correction", corrects: pub.id, sensitivity: "private", title: "新私密标题", body: "新私密修正文", t_start: hub.time() });
    expect(hub.db.ingest([correction]).accepted).toBe(1);
    const next = (await viewer.send<ProjectionPage>("projection.pull", { cursor: first.cursor, epoch: first.epoch })).body;
    expect(next.changes).toContainEqual(expect.objectContaining({ kind: "record_gone", id: pub.id, op: "delete" }));
    expect(next.changes).toContainEqual(expect.objectContaining({ kind: "thread", id: "public", op: "delete" }));
    expect(JSON.stringify(next)).not.toContain("公开苗床已贴标签");
    expect(JSON.stringify(next)).not.toContain("新私密");
    expect((await viewer.send("records.get", { ids: [pub.id], include_private: true })).status).toBe(403);
    const { body: reads } = await viewer.send("records.get", { ids: [pub.id, hidden.id, mixed.id], include_corrections: true });
    expect(reads.records).toMatchObject([{ id: pub.id, redacted_private: true }, { id: hidden.id, redacted_private: true }, { id: mixed.id, body: mixed.body }]);
    expect((await viewer.send("records.list", { q: "私密", body: true })).body.records).toEqual([]);
    expect((await viewer.send("records.list", { q: "公开苗床", body: true })).body.records).toEqual([]);
    expect((await viewer.send("timeline.locate", { record_id: pub.id })).status).toBe(404);
    const query = await viewer.send("timeline.query", { q: "私密" });
    expect(query.body.days).toEqual([]);
    const segments = await viewer.send("history.segments", { from: date + "T00:00:00Z", to: date + "T23:59:59Z" });
    expect(segments.status).toBe(200);
    expect(JSON.stringify(segments)).not.toContain(hidden.id);
    expect(JSON.stringify(segments)).not.toContain(pub.id);
    expect(JSON.stringify(segments)).toContain(mixed.id);
  } finally { await hub.dispose(); }
});

// 回归（C2 联调发现）：没有公开活跃事项时“此刻”整条被撤下，查看端看不到“有新活动待整理 / 整理失败”；
// 当天下推缺未入时间线的记录 ID；本机 admin 定位私密记录不能按需读取。
test("此刻在无活跃事项时仍下推待整理状态，当天带公开的未入时间线 ID，admin 可按需定位私密记录", async () => {
  const hub = await hubFixture();
  try {
    const viewer = await hub.pair(true);
    const now = Date.parse(hub.time()), date = localDateString(now);
    const pub = fixture({ t_start: new Date(now - 5 * 60_000).toISOString(), source: "manual.note", title: "苗圃浇水", body: "苗圃浇水完成" });
    const hidden = fixture({ t_start: new Date(now - 4 * 60_000).toISOString(), title: "私密水池", body: "私密水池正文", sensitivity: "private" });
    hub.db.ingest([pub, hidden]);
    const store = new DistillStore(hub.db);
    store.upsertDay({ date, brief: null, needs_regen: 1, updated_at: null, detail: {
      summary: null, cutoff: pub.t_start, items: [], record_ids: [pub.id, hidden.id], omitted_record_ids: [pub.id, hidden.id] } });
    store.setState("now", null);
    const page = (await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 })).body;
    const nowChange = page.changes.find(change => change.kind === "now");
    expect(nowChange).toMatchObject({ op: "upsert", data: { brief: "有新活动待整理。", detail: { threads: [] } } });
    const day = page.changes.find(change => change.kind === "day" && change.id === date) as { data: { detail: { omitted_record_ids: string[]; omitted_count: number } } };
    expect(day.data.detail.omitted_record_ids).toEqual([pub.id]);
    expect(day.data.detail.omitted_count).toBe(1);
    expect(JSON.stringify(page)).not.toContain(hidden.id);
    // 查看级不能按需读私密；admin 可以（参数被接受，不再 400）。
    expect((await viewer.send("timeline.locate", { record_id: hidden.id, include_private: true })).status).toBe(403);
    hub.db.db.prepare("UPDATE devices SET role='admin' WHERE id=?").run(viewer.device);
    expect((await viewer.send("timeline.locate", { record_id: hidden.id })).status).toBe(404);
    expect((await viewer.send("timeline.locate", { record_id: hidden.id, include_private: true })).status).toBe(200);
  } finally { await hub.dispose(); }
});

test("旧版清理遗留的低序号在首次冷拉时修复一次，保留撤回标记", async () => {
  const hub = await hubFixture();
  try {
    const viewer = await hub.pair(true);
    const sql = hub.db.db;
    const store = new DistillStore(hub.db);
    for (const age of [1, 2, 3]) store.upsertDay({ date: localDateString(Date.parse(hub.time()) - age * dayMs), needs_regen: 0 });
    const gone = fixture({ t_start: hub.time() });
    hub.db.ingest([gone]);
    expect(hub.db.delete(gone.id)).toBe(true);
    store.upsertDay({ date: localDateString(Date.parse(hub.time()) - 4 * dayMs), needs_regen: 0 });
    const floor = projectionHead(sql).seq;
    sql.prepare("INSERT OR REPLACE INTO distill_state(k,v) VALUES ('projection_floor_seq',?)").run(String(floor));
    resetProjection(sql);
    const snapshot = () => sql.prepare("SELECT kind,entity_id,op,created_at,urgent,urgent_seq FROM projection_changes ORDER BY kind,entity_id").all();
    const before = snapshot();
    // 同步执行，避免后台整理在两次快照间改写当天。
    const projection = new Projection(hub.db, Date.parse(hub.time()));
    const pull = () => projection.pull(viewer.device!, { cursor: 0, limit: 1 });
    const first = pull();
    expect(first.cursor).toBeGreaterThanOrEqual(floor);
    expect(first.more).toBe(true);
    expect(projection.ack(viewer.device!, { cursor: first.cursor, epoch: first.epoch })).toEqual({ ok: true });
    const head = projectionHead(sql);
    expect(pull().cursor).toBe(first.cursor);
    expect(projectionHead(sql)).toEqual(head);
    expect(snapshot()).toEqual(before);
  } finally { await hub.dispose(); }
});

test("游标分页跨越冷启动窗口，确认单调且 epoch 重置后全量重拉", async () => {
  const hub = await hubFixture();
  try {
    const viewer = await hub.pair(true);
    const store = new DistillStore(hub.db);
    const now = Date.parse(hub.time());
    const days = [5, 1, 8, 2, 20].map(age => localDateString(now - age * dayMs));
    for (const date of days) store.upsertDay({ date, needs_regen: 0 });
    let page = (await viewer.send<ProjectionPage>("projection.pull", { cursor: 0, limit: 1, window_days: 4 })).body;
    const seen = new Set<string>();
    const initialEpoch = page.epoch;
    for (let count = 0; ; count++) {
      expect(count).toBeLessThan(20);
      for (const change of page.changes) if (change.kind === "day") seen.add(change.id);
      if (!page.more) break;
      const previous = page.cursor;
      page = (await viewer.send<ProjectionPage>("projection.pull", { cursor: previous, epoch: initialEpoch, limit: 1 })).body;
      expect(page.cursor).toBeGreaterThan(previous);
    }
    expect(seen.has(days[1]!)).toBe(true);
    expect(seen.has(days[3]!)).toBe(true);
    for (const index of [0, 2, 4]) expect(seen.has(days[index]!)).toBe(false);
    expect((await viewer.send("projection.ack", { cursor: page.cursor, epoch: initialEpoch })).status).toBe(200);
    expect((await viewer.send("projection.ack", { cursor: page.cursor - 1, epoch: initialEpoch })).status).toBe(200);
    expect(hub.db.db.prepare("SELECT projection_cursor FROM devices WHERE id=?").get(viewer.device)).toEqual({ projection_cursor: page.cursor });
    const gone = fixture({ t_start: hub.time() });
    hub.db.ingest([gone]);
    expect(hub.db.delete(gone.id)).toBe(true);
    const latestSeq = projectionHead(hub.db.db).seq;
    expect((await viewer.send("projection.ack", { cursor: latestSeq, epoch: initialEpoch })).status).toBe(200);
    pruneProjection(hub.db.db, now + 31 * dayMs);
    expect(projectionHead(hub.db.db).floor).toBeGreaterThan(page.cursor);
    expect(hub.db.db.prepare("SELECT 1 FROM projection_changes WHERE entity_id=?").get(gone.id)).toBeUndefined();
    const reset = (await viewer.send<ProjectionPage>("projection.pull", { cursor: page.cursor, epoch: initialEpoch })).body;
    expect(reset).toMatchObject({ reset: true, cursor: 0, more: true, epoch: initialEpoch + 1, changes: [] });
    expect((await viewer.send("projection.ack", { cursor: page.cursor, epoch: initialEpoch })).status).toBe(409);
    // 清理墓碑后仍有多页较早的有效行。新世代从零重拉，逐页确认也不能再次重置。
    const floor = projectionHead(hub.db.db).floor;
    expect((await viewer.send<ProjectionPage>("projection.pull", { cursor: page.cursor, epoch: reset.epoch })).body.reset).toBe(true);
    expect((await viewer.send("projection.ack", { cursor: page.cursor, epoch: reset.epoch })).status).toBe(409);
    const restored = new Set<string>();
    let cursor = 0;
    for (let i = 0; ; i++) {
      expect(i).toBeLessThan(20);
      const next = (await viewer.send<ProjectionPage>("projection.pull", { cursor, epoch: reset.epoch, limit: 1 })).body;
      expect(next.reset).toBe(false);
      expect(next.cursor).toBeGreaterThan(cursor);
      expect((await viewer.send("projection.ack", { cursor: next.cursor, epoch: reset.epoch })).status).toBe(200);
      expect(next.cursor).toBeGreaterThanOrEqual(floor);
      for (const change of next.changes) if (change.kind === "day") restored.add(change.id);
      cursor = next.cursor;
      if (!next.more) break;
    }
    for (const date of days) expect(restored.has(date)).toBe(true);
    expect(cursor).toBe(projectionHead(hub.db.db).seq);
  } finally { await hub.dispose(); }
});

test("长原文含引号、换行和非 BMP 字符时按码点续读", async () => {
  const hub = await hubFixture();
  try {
    const viewer = await hub.pair(true);
    const text = '𠮷行"\n'.repeat(23_000);
    const record = fixture({ source: "manual.note", body: text });
    expect(hub.db.ingest([record]).accepted).toBe(1);
    const correction = fixture({ source: "manual.correction", corrects: record.id, body: "清点完成" });
    expect(hub.db.ingest([correction]).accepted).toBe(1);
    let cursor: string | null = null, restored = "", corrected = "";
    const count = Array.from(text).length;
    for (let pages = 0; ; pages++) {
      expect(pages).toBeLessThan(20);
      const result: { status: number; body: {
        records: { body?: string; body_range?: { start: number; end: number; total: number }; corrections?: { body: string }[] }[];
        next_cursor: string | null;
      } } = await viewer.send("records.get", { ids: [record.id], include_corrections: true, ...(cursor ? { cursor } : {}) });
      expect(result.status).toBe(200);
      const page = result.body;
      for (const row of page.records) {
        expect(JSON.stringify(row).length).toBeLessThanOrEqual(38_000);
        if (row.corrections) corrected += row.corrections[0]!.body;
        else {
          expect(row.body_range).toEqual({ start: Array.from(restored).length, end: Array.from(restored + row.body).length, total: count });
          restored += row.body;
        }
      }
      cursor = page.next_cursor;
      if (!cursor) break;
    }
    expect(restored).toEqual(text);
    expect(corrected).toBe(correction.body);
  } finally { await hub.dispose(); }
});

test("真实信箱分页和主动推送：先撤回旧下行正文，再放无正文的删除通知", async () => {
  const relay = relayFixture(), hub = await hubFixture();
  try {
    await configure(hub, relay.url);
    const { pairing, phone: viewer } = await hub.invite(true);
    const inviteBox = pairing.relay!;
    const pairId = await submit(inviteBox, viewer, "pair", { ...await viewer.pairingBody(pairing), platform: "mac" }, hub.time());
    const paired = await reply<{ device_id: string; relay: RelayConfig }>(viewer, inviteBox, pairId);
    expect(paired.status).toBe(200);
    viewer.device = paired.body.device_id;
    const config = paired.body.relay;
    const store = new DistillStore(hub.db);
    const baseline = (await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 })).body;
    expect((await viewer.send("projection.ack", { cursor: baseline.cursor, epoch: baseline.epoch })).status).toBe(200);
    hub.advance(5 * 60_000);
    const date = localDateString(Date.parse(hub.time()) - 2 * dayMs);
    const record = fixture({ source: "manual.note", title: "等待撤回的苗床", body: "清点种植架完成。", t_start: date + "T08:00:00Z" });
    hub.db.ingest([record]);
    store.upsertProject({ id: "garden", name: "试验苗圃", confirmed: 1, keys: { repos: [], hosts: [], chats: [] } });
    projectionThread(store, "relay-evidence", [record]);
    const previousDay = new Date(Date.parse(record.t_start) - dayMs).toISOString();
    const previous = fixture({ source: "manual.note", body: "Earlier plan: build two beds.", t_start: previousDay });
    expect(hub.db.ingest([previous]).accepted).toBe(1);
    projectionThread(store, "previous-beds", [previous]);
    store.setState("digest:previous-beds", { frames: ["frame-previous-beds"], brief_frames: ["frame-previous-beds"] });
    const oldFact = ulid(), currentFact = ulid();
    for (const [id, thread_id, row] of [[oldFact, "previous-beds", previous], [currentFact, "relay-evidence", record]] as const) {
      store.writeFact({ id, thread_id, project_id: "garden", kind: "decision", origin: "llm",
        text: "Bed allocation", evidence: [row.id], valid_at: row.t_start, created_at: row.t_start });
    }
    store.invalidateFact(oldFact, currentFact, "llm", record.t_start);
    store.setState("digest:relay-evidence", { frames: [], brief_frames: [], records: 0 });
    const t_end = date + "T08:01:00.123Z";
    const active_intervals = [{ start: new Date(record.t_start).toISOString(), end: t_end }];
    store.upsertDay({ date, detail: {
      record_ids: [record.id], items: [{ ...projectionItem(record), t_end, active_intervals }],
    } });
    const pushed = async (kind: string, timeout?: number, wanted = (_: Record<string, unknown>) => true) => await eventually(async () => {
      for (const message of await list(config)) {
        const response = await remote(config, config.down, "GET", message.id);
        if (response.status !== 200) continue;
        const value = await viewer.openPayload<Record<string, unknown>>(await response.json() as ResponseEnvelope, message.id);
        if (value.kind === kind && wanted(value)) return { message, value };
      }
    }, timeout);
    // Right after pairing the hub may already push a delta for today alone; the push that carries the new
    // record replaces it moments later. Wait for that one instead of taking whichever delta is listed first.
    const delta = await pushed("projection.delta", undefined, value => JSON.stringify(value).includes(record.body));
    expect(JSON.stringify(delta.value)).toContain(record.body);
    expect(delta.value.changes).toContainEqual(expect.objectContaining({
      kind: "day", id: date, data: expect.objectContaining({
        detail: expect.objectContaining({ items: [expect.objectContaining({ active_intervals })] }),
      }),
    }));
    expect(await list(config)).toHaveLength(1);

    const readId = await submit(config, viewer, "records.get", { ids: [record.id] }, hub.time());
    expect((await reply<{ records: { body: string }[] }>(viewer, config, readId)).body.records[0]?.body).toBe(record.body);
    const project = { project_id: "garden" };
    const evidenceList = await submit(config, viewer, "project.evidence", project, hub.time());
    expect((await reply(viewer, config, evidenceList)).body).toMatchObject({ records: [{ id: record.id }] });
    const evidenceRecord = await submit(config, viewer, "project.evidence.get", { ...project, record_id: record.id }, hub.time());
    expect((await reply(viewer, config, evidenceRecord)).body).toMatchObject({ records: [{ body: record.body }] });
    const decision = { thread_id: "relay-evidence", fact_id: currentFact };
    const decisionId = await submit(config, viewer, "decision.history.get", decision, hub.time());
    expect((await reply(viewer, config, decisionId)).body).toMatchObject({
      history: { previous: { evidence: [{ kind: "record", text: previous.body }] } },
    });
    expect(hub.db.delete(record.id)).toBe(true);
    const withdrawal = await pushed("projection.invalidate");
    expect(withdrawal.value.items).toContainEqual({ kind: "record_gone", id: record.id });
    expect(JSON.stringify(withdrawal.value)).not.toContain(record.body);
    expect((await remote(config, config.down, "GET", delta.message.id)).status).toBe(404);
    for (const id of [readId, evidenceList, evidenceRecord, decisionId]) {
      expect((await remote(config, config.down, "GET", id)).status).toBe(404);
    }
    expect(await list(config)).toEqual([withdrawal.message]);
    const withdrawnDecision = await submit(config, viewer, "decision.history.get", decision, hub.time());
    expect((await reply(viewer, config, withdrawnDecision)).status).toBe(404);

    const publicRows = Array.from({ length: 12 }, (_, index) => fixture({ source: "manual.note", t_start: date + "T10:00:00Z", title: `苗床编号 ${index}` }));
    hub.db.ingest(publicRows);
    const writeMany = hub.db.db.transaction(() => {
      for (const [i, row] of publicRows.entries()) {
        projectionThread(store, `large-${i}`, [row]);
        store.upsertThread({ ...store.thread(`large-${i}`)!, detail: { goal: "测试展示".repeat(16_000) } });
      }
    });
    writeMany();
    const pulledId = await submit(config, viewer, "projection.pull", { cursor: baseline.cursor, epoch: baseline.epoch, limit: 200 }, hub.time());
    const page = await reply<ProjectionPage>(viewer, config, pulledId);
    expect(page.status).toBe(200);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(relayProjectionBytes);
    expect(page.body.more).toBe(true);
    const secondId = await submit(config, viewer, "projection.pull", { cursor: page.body.cursor, epoch: page.body.epoch, limit: 200 }, hub.time());
    const second = await reply<ProjectionPage>(viewer, config, secondId);
    expect(second.body.cursor).toBeGreaterThan(page.body.cursor);
    expect(Buffer.byteLength(JSON.stringify(second))).toBeLessThanOrEqual(relayProjectionBytes);

    const longRecords = Array.from({ length: 20 }, () => fixture({ source: "manual.note", body: "𠮷".repeat(17_000) }));
    expect(hub.db.ingest(longRecords).accepted).toBe(20);
    const ids = longRecords.map(record => record.id);
    const rawId = await submit(config, viewer, "records.get", { ids }, hub.time());
    const raw = await reply<{ next_cursor: string; records: { id: string; body_range: { start: number; end: number; total: number } }[] }>(viewer, config, rawId);
    expect(raw.status).toBe(200);
    expect(raw.body.next_cursor).toBeTruthy();
    expect(Buffer.byteLength(JSON.stringify(raw))).toBeLessThanOrEqual(relayProjectionBytes);
    const restId = await submit(config, viewer, "records.get", { ids, cursor: raw.body.next_cursor }, hub.time());
    const rest = await reply<{ next_cursor: string; records: { id: string; body_range: { start: number } }[] }>(viewer, config, restId);
    expect(rest.status).toBe(200);
    const boundary = raw.body.records.at(-1)!;
    if (boundary.body_range.end < boundary.body_range.total) {
      expect(rest.body.records[0]?.id).toBe(boundary.id);
      expect(rest.body.records[0]?.body_range.start).toBe(boundary.body_range.end);
    } else expect(rest.body.records[0]?.id).toBe(ids[raw.body.records.length]);

    // A restored backup may have no local metadata for a still-pending older reply.
    hub.db.db.prepare("DELETE FROM relay_projection_replies WHERE id=?").run(restId);
    resetProjection(hub.db.db, Date.now());
    const reset = await pushed("projection.reset");
    expect(reset.value.epoch).toBeGreaterThan(baseline.epoch);
    expect((await remote(config, config.down, "GET", restId)).status).toBe(404);

    const restart = (await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 }, { ts: hub.time() })).body;
    expect((await viewer.send("projection.ack", { cursor: restart.cursor, epoch: restart.epoch }, { ts: hub.time() })).status).toBe(200);
    hub.advance(5 * 60_000);
    // Advancing the clock also makes the pending day and now updates due.
    // Include them before the active push, so only inactivity changes below.
    const now = Date.parse(hub.time());
    flushProjectionDraft(hub.db.db, now, localDateString(now), () => refreshHistoricalDraftDays(hub.db.db, now));
    projectionDay(store, date, [publicRows[0]!]);
    const active = await pushed("projection.delta");
    expect(active.value.to_seq).toBe(projectionHead(hub.db.db).seq);
    // Mark the viewer inactive and let the relay maintenance loop inspect the existing push.
    hub.db.db.prepare("UPDATE devices SET last_seen=? WHERE id=?").run(new Date(Date.parse(hub.time()) - 2 * dayMs).toISOString(), viewer.device);
    const wake = await pushed("projection.hint", 6_000);
    expect(wake.value.latest_seq).toBe(active.value.to_seq);
    expect(await list(config)).toEqual([wake.message]);
  } finally { await hub.dispose(); relay.stop(true); }
}, 12_000);

test("信箱原文回复在手机失去共享管理权时只提示重试，不清查看缓存", async () => {
  const relay = relayFixture(), hub = await hubFixture();
  const read = Projection.prototype.read;
  const pending = spyOn(Projection.prototype, "read");
  try {
    const phone = await hub.pair();
    const manage = (manageShared: boolean) => updateDeviceRole(hub.db.db, phone.device, "view", { manageShared });
    manage(true);
    await configure(hub, relay.url);
    const box = await deviceConfig(phone);
    const record = fixture({ source: "manual.note", body: "信箱里的花种清单" });
    expect(hub.db.ingest([record]).accepted).toBe(1);
    const get = async () => reply(phone, box, await submit(box, phone, "records.get", { ids: [record.id] }, hub.time()));
    pending.mockImplementationOnce(function(this: Projection, ...args) {
      const page = read.apply(this, args);
      queueMicrotask(() => manage(false));
      return page;
    });
    expect(await get()).toEqual({ status: 409, body: { error: "设备权限已更新，请重试" } });
    expect(await get()).toMatchObject({ status: 200, body: { records: [{ id: record.id, body: record.body }] } });
    const history = await submit(box, phone, "history.shared", { kind: "records", epoch: 1 }, hub.time());
    expect((await reply(phone, box, history)).status).toBe(403);
  } finally { pending.mockRestore(); await hub.dispose(); await relay.stop(); }
}, 15_000);

test("降权时真实信箱撤回旧投影和原文回执，只向采集设备发 reset", async () => {
  const relay = relayFixture(), hub = await hubFixture();
  try {
    expect((await hub.admin(path, "PUT", { mode: "sync", url: relay.url })).status).toBe(200);
    const viewer = await hub.pair(true);
    const { relay: box } = (await viewer.send<{ relay: RelayConfig }>("relay", {})).body;
    const record = fixture({ source: "manual.note" });
    const privateRecord = fixture({ source: "manual.note", sensitivity: "private" });
    hub.db.ingest([record, privateRecord]);
    const readId = await submit(box, viewer, "records.get", { ids: [record.id] }, hub.time());
    expect((await reply<{ records: { body: string }[] }>(viewer, box, readId)).body.records[0]?.body).toBe(record.body);
    const oldPush = await eventually(() => hub.db.db.prepare<[string], { push_msg_id: string }>(
      "SELECT push_msg_id FROM relay_mailboxes WHERE device=? AND push_msg_id IS NOT NULL").get(viewer.device!)?.push_msg_id);
    expect((await hub.admin("/v1/settings/devices/" + viewer.device + "/role", "PUT", { role: "admin" })).status).toBe(200);
    const privateRead = await viewer.send<{ records: { body: string }[] }>("records.get", { ids: [privateRecord.id], include_private: true });
    expect(privateRead.body.records[0]?.body).toBe(privateRecord.body);
    const privateId = await submit(box, viewer, "records.get", { ids: [privateRecord.id], include_private: true }, hub.time());
    expect((await reply(viewer, box, privateId)).status).toBe(403);
    // Force is local CLI only. Pair a second administrator before demoting this one.
    const invitation = await hub.admin("/v1/settings/devices/pairing", "POST", { role: "admin" });
    const pairing = decodePairing((await invitation.json() as { uri: string }).uri);
    const admin = await DeviceClient.fromInvite(pairing, hub.lan);
    expect((await admin.pair(pairing, "mac")).status).toBe(200);
    // Leave a fresh raw response in the same mailbox immediately before the demotion.
    const lastRead = await submit(box, viewer, "records.get", { ids: [record.id] }, hub.time());
    expect((await reply(viewer, box, lastRead)).status).toBe(200);
    expect((await admin.send("devices.role.update", { id: viewer.device, role: "collect" })).status).toBe(200);
    const reset = await eventually(async () => {
      for (const message of await list(box)) {
        const envelope = await remote(box, box.down, "GET", message.id);
        if (!envelope.ok) continue;
        const payload = await viewer.openPayload<{ kind?: string; epoch?: number }>(await envelope.json(), message.id);
        if (payload.kind === "projection.reset") return payload;
      }
    });
    expect(reset).toEqual({ kind: "projection.reset", epoch: expect.any(Number) });
    for (const message of [oldPush, readId, lastRead]) expect((await remote(box, box.down, "GET", message)).status).toBe(404);
    expect((await viewer.send("records.get", { ids: [record.id] })).status).toBe(403);
  } finally { await hub.dispose(); await relay.stop(); }
}, 15_000);

test("信箱查看窗口 op 走共享设置逻辑，禁私密读取，按完整明文大小限制返回", async () => {
  const limits = { ...defaultLimits }, relay = relayFixture({ limits });
  let restarted = 0;
  const hub = await hubFixture(() => { restarted++; });
  try {
    expect((await hub.admin(path, "PUT", { mode: "sync", url: relay.url })).status).toBe(200);
    const admin = await hub.pair(true);
    expect((await hub.admin("/v1/settings/devices/" + admin.device + "/role", "PUT", { role: "admin" })).status).toBe(200);
    const { relay: box } = (await admin.send<{ relay: RelayConfig }>("relay", {})).body;
    const send = async (op: string, args: object) => reply(admin, box, await submit(box, admin, op, args, hub.time()));
    expect(await send("audio.settings.put", { retention_days: 12 })).toEqual({ status: 200, body: { retention_days: 12 } });
    expect((await send("devices.list", {})).status).toBe(200);
    expect((await send("devices.pairing.create", { role: "view" })).status).toBe(200);
    expect((await send("devices.pairing.cancel", {})).status).toBe(200);
    const record = fixture({ source: "manual.note", sensitivity: "private", body: "合成私密记录只留本机" });
    expect(hub.db.ingest([record]).accepted).toBe(1);
    for (const [op, args] of [
      ["records.get", { ids: [record.id] }],
      ["records.list", {}],
      ["history.segments", { from: record.t_start, to: record.t_start }],
      ["conversations.detail", { record_id: record.id }],
    ] as const) expect((await send(op, { ...args, include_private: true })).status).toBe(403);

    const sampleID = fixture().id;
    hub.db.db.prepare("INSERT INTO voice_samples VALUES (?,?,?,?,?,?)")
      .run(sampleID, "fixture-speaker", "fixture-request", "audio/ogg", Buffer.alloc(500 * 1024, 42), hub.time());
    const direct = await admin.send<{ data_base64: string }>("audio.sample.get", { id: sampleID });
    expect(direct.status).toBe(200);
    expect(Buffer.from(direct.body.data_base64, "base64").byteLength).toBe(500 * 1024);
    expect((await send("audio.sample.get", { id: sampleID })).status).toBe(413);
    expect(JSON.stringify(hub.db.db.prepare("SELECT result FROM relay_receipts").all())).not.toContain(record.body);

    // An envelope rejected by the relay's storage limit can be retried after
    // reconnecting without running the setting twice or restarting early.
    await hub.stop();
    const nonce = await submit(box, admin, "settings.hub.put", { port: 49002 }, hub.time());
    const restoreRequest = await holdRequestAfterRejectedReply(hub, relay, box, nonce);
    await eventually(() => {
      const row = hub.db.db.prepare<[string], { result: string }>("SELECT result FROM relay_receipts WHERE id=?").get(nonce);
      return row && JSON.parse(row.result).status === 200 ? true : undefined;
    });
    expect(restarted).toBe(0);
    await hub.stop();
    restoreRequest();
    hub.start();
    expect(await reply(admin, box, nonce)).toEqual({ status: 200, body: { port: 49002, restarting: true } });
    await eventually(() => restarted === 1 || undefined);
  } finally {
    await hub.dispose();
    await relay.server.stop(true);
  }
}, 15_000);

test("历史导入经真实信箱在同一事务留下上行收据，换 nonce 重放与超限有确定回复", async () => {
  const limits = { ...defaultLimits };
  const hub = await hubFixture(undefined, { local: 48622, lan: 48623 }), relay = relayFixture({ port: 48624, limits });
  try {
    await configure(hub, relay.url);
    const admin = await hub.pair(true);
    expect((await hub.admin("/v1/settings/devices/" + admin.device + "/role", "PUT", { role: "admin" })).status).toBe(200);
    const { hub_id } = await (await hub.admin("/v1/settings/devices")).json() as { hub_id: string };
    const box = await deviceConfig(admin);
    const send = async <T>(op: string, args: object) => reply<T>(admin, box, await submit(box, admin, op, args, hub.time()));
    const started = await send<{ session_id: string }>("history.import.begin", { hub_id, snapshot_id: "c".repeat(64),
      identities: [{ device: "mac", kind: "mac", sources: ["mac.screen"] }] });
    expect(started.status).toBe(200);
    const record = fixture({ body: "虚构的信箱导入正文" });
    const batch = { session_id: started.body.session_id, batch_number: 1, records: [{ ...record, distill_excluded: false }] };
    await hub.stop();
    const nonce = await submit(box, admin, "history.import.batch", batch, hub.time());
    const restoreRequest = await holdRequestAfterRejectedReply(hub, relay, box, nonce);
    const pending = await eventually(() => hub.db.db.prepare<[string], { result: string }>(
      "SELECT result FROM relay_receipts WHERE id=?").get(nonce));
    expect(hub.db.get(record.id)?.body).toBe(record.body);
    expect(JSON.parse(pending.result)).toMatchObject({
      status: 200, body: { items: [{ id: record.id, status: "added", remote_id: record.id }] },
    });
    await hub.stop();
    restoreRequest();
    hub.start();
    const response = await reply(admin, box, nonce);
    expect(response).toEqual(JSON.parse(pending.result));
    expect(await send("history.import.batch", batch)).toEqual(response);
    const records = Array.from({ length: 4 }, () => fixture({ body: "g".repeat(170_000) }));
    expect(await send("history.import.batch", { ...batch, batch_number: 2, records }))
      .toEqual({ status: 413, body: { error: "batch_too_large" } });
    expect(hub.db.db.prepare("SELECT COUNT(*) AS n FROM history_import_batches").get()).toEqual({ n: 1 });
    expect(hub.db.get(record.id)?.body).toBe(record.body);
    expect(hub.db.get(records[0]!.id)).toBeNull();
  } finally { await hub.dispose(); await relay.stop(); }
}, 15_000);

// 2026-11-24 回归：信箱回 429（今天的请求次数用完）后，后台原来每 5 秒重试一次，额度一直恢复不了。
test("信箱日常请求限流后暂停，到期后恢复并补发，撤回授权不占日常配额", async () => {
  const relay = relayFixture(), hub = await hubFixture();
  const realFetch = globalThis.fetch;
  const hits: string[] = [];
  let grants = 0;
  let limited = false;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(relay.url) && limited) {
      if (url.endsWith("/sync/grants")) {
        grants++;
        return realFetch(input, init);
      }
      hits.push(`${init?.method ?? "GET"} ${url}`);
      return new Response("{}", { status: 429 });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  try {
    await configure(hub, relay.url);
    const { pairing, phone: viewer } = await hub.invite(true);
    const inviteBox = pairing.relay!;
    const pairId = await submit(inviteBox, viewer, "pair", { ...await viewer.pairingBody(pairing), platform: "mac" }, hub.time());
    const paired = await reply<{ device_id: string; relay: RelayConfig }>(viewer, inviteBox, pairId);
    viewer.device = paired.body.device_id;
    const config = paired.body.relay;
    const baseline = (await viewer.send<ProjectionPage>("projection.pull", { cursor: 0 })).body;
    expect((await viewer.send("projection.ack", { cursor: baseline.cursor, epoch: baseline.epoch })).status).toBe(200);

    limited = true;
    // 删除是紧急变更，后台会马上尝试向手机推撤回通知。
    const doomed = fixture({ source: "manual.note", title: "要撤回的苗床", body: "撤回" });
    hub.db.ingest([doomed]);
    expect(hub.db.delete(doomed.id)).toBe(true);
    await eventually(() => hits.length > 0 || undefined);
    // 暂停期间状态里给出截止时刻，界面据此写“限流，几点再试”。
    const paused = (await (await hub.admin(path)).json() as { paused_until: string | null }).paused_until;
    expect(paused === null ? 0 : Date.parse(paused)).toBeGreaterThan(Date.parse(hub.time()));
    // 第一次 429 之后，至少两轮维护（每轮 5 秒）都不再碰信箱。
    await Bun.sleep(11_000);
    expect(grants).toBe(1);
    expect(hits).toHaveLength(1);

    limited = false;
    hub.advance(61_000);
    const pushed = await eventually(async () => {
      for (const message of await list(config)) {
        const response = await remote(config, config.down, "GET", message.id);
        if (response.status !== 200) continue;
        const value = await viewer.openPayload<Record<string, unknown>>(await response.json() as ResponseEnvelope, message.id);
        if (value.kind === "projection.invalidate") return value;
      }
    }, 8_000);
    expect(pushed.items).toContainEqual({ kind: "record_gone", id: doomed.id });

    // 状态里记着今天这台后台发了多少请求、按用途分、什么时候被限流；暂停期间被拦下的不算。
    type Usage = { day: string; requests: number; by_kind: Record<string, number>; limited_at: string | null; requests_before_limit: number | null };
    const usage = await eventually(async () => {
      const value = (await (await hub.admin(path)).json() as { usage: Usage | null }).usage;
      return value && value.by_kind.push! >= 2 ? value : undefined;
    });
    expect(usage.day).toBe(new Date(Date.parse(hub.time())).toISOString().slice(0, 10));
    expect(usage.limited_at).not.toBeNull();
    expect(usage.requests_before_limit).toBeGreaterThan(0);
    expect(usage.requests).toBe(Object.values(usage.by_kind).reduce((sum, n) => sum + n, 0));
    expect(usage.requests).toBeGreaterThan(usage.requests_before_limit!);
  } finally { globalThis.fetch = realFetch; await hub.dispose(); relay.stop(true); }
}, 30_000);

test("别的进程不停写库时不去信箱查信，只有命令行改了设备才查（2026-11-25 每分钟查 24 次耗光额度）", async () => {
  const hub = await hubFixture(), relay = relayFixture({ createCode: "fixture-code" });
  const other = new HubDB(hub.file, hub.config.dbKey);
  type Usage = { requests: number; by_kind: Record<string, number> };
  const usage = async () => (await (await hub.admin(path)).json() as { usage: Usage | null }).usage;
  try {
    const phone = await hub.pair();
    await configure(hub, relay.url, "fixture-code");
    // 配对和换信箱是后台自己做的，已经各跑过一轮；第一次看到别的进程写入时还会补对一次设备状态。
    other.db.prepare("INSERT OR REPLACE INTO distill_state(k,v) VALUES ('fixture_write','warm')").run();
    let settled = await usage();
    for (let quiet = 0; quiet < 3;) {
      await Bun.sleep(500);
      const next = await usage();
      quiet = next?.requests === settled?.requests ? quiet + 1 : 0;
      settled = next;
    }
    // 采集端和整理进程每秒都在写记录，库的写入版本号一直在变。
    for (let i = 0; i < 30; i++) {
      other.db.prepare("INSERT OR REPLACE INTO distill_state(k,v) VALUES ('fixture_write',?)").run(String(i));
      await Bun.sleep(100);
    }
    await Bun.sleep(1_200);
    expect((await usage())?.by_kind).toEqual(settled!.by_kind);

    updateDeviceRole(other.db, phone.device, "view");
    await eventually(async () => ((await usage())?.requests ?? 0) > settled!.requests || undefined);
  } finally { other.close(); await hub.dispose(); relay.stop(true); }
}, 20_000);

test("a repeated detail request rechecks the entire scene, including a receipt from before the upgrade", async () => {
  const hub = await hubFixture(), relay = relayFixture({ limits: { ...defaultLimits } });
  try {
    await configure(hub, relay.url);
    const sender = await hub.pair(true);
    expect((await hub.admin("/v1/settings/devices/" + sender.device + "/role", "PUT", { role: "admin" })).status).toBe(200);
    const box = await deviceConfig(sender);
    const row = (i: number) => {
      const at = Date.parse("2026-01-05T10:00:00Z") + i * 60_000;
      return fixture({ device: sender.device!, source: "android.audio", kind: "span", capture: { method: "asr" },
        t_start: new Date(at).toISOString(), t_end: new Date(at + 10_000).toISOString(),
        source_ref: "synthetic-session-" + i, body: "[00:00:01] 对方 1：" + "温室合成样品".repeat(120) });
    };
    const rows = Array.from({ length: 160 }, (_, i) => row(i));
    expect(hub.db.ingest(rows, sender.device!).accepted).toBe(rows.length);
    const body = { record_id: rows[0]!.id, detail_pages: true };
    const previous = await reply<{ detail_page: { offset: number } }>(sender, box,
      await submit(box, sender, "conversations.detail", body, hub.time()));
    expect(previous.status).toBe(200);
    expect(previous.body.detail_page.offset).toBe(0);
    await hub.stop();
    const nonce = await submit(box, sender, "conversations.detail", body, hub.time());
    const restore = await holdRequestAfterRejectedReply(hub, relay, box, nonce);
    await hub.stop();
    // New receipts only remember the nonce and request hash. A pre-upgrade
    // receipt could still contain the previous reply, even for a live read.
    const receipt = hub.db.db.prepare("SELECT result FROM relay_receipts WHERE id=?").get(nonce) as { result: string };
    hub.db.db.prepare("UPDATE relay_receipts SET result=? WHERE id=?").run(JSON.stringify(previous), nonce);
    expect(hub.db.ingest([{ ...row(rows.length), sensitivity: "private" }], sender.device!).accepted).toBe(1);
    restore();
    hub.start();
    const retried = await reply(sender, box, nonce);
    expect(retried.status).toBe(404);
    expect(retried.body).not.toHaveProperty("detail_page");
    expect(receipt.result === "null").toBe(true);
  } finally { await hub.dispose(); await relay.stop(); }
}, 20_000);

test("record reads through the relay recheck repeated delivery without keeping quotes, marks or audit in receipts", async () => {
  const limits = { ...defaultLimits };
  const hub = await hubFixture(), relay = relayFixture({ limits });
  try {
    await configure(hub, relay.url);
    const admin = await hub.pair(true);
    expect((await hub.admin("/v1/settings/devices/" + admin.device + "/role", "PUT", { role: "admin" })).status).toBe(200);
    const box = await deviceConfig(admin);
    const record = fixture({ source: "manual.note", body: "Synthetic orchid label." });
    expect(hub.db.ingest([record]).accepted).toBe(1);
    const quote = { record_id: record.id, version_id: record.id, start: 0, end: record.body.length };
    expect((await reply(admin, box, await submit(box, admin, "records.quote", quote, hub.time()))).body)
      .toMatchObject({ text: record.body, version_id: record.id });

    async function redeliver(op: string, body: object, betweenDeliveries: () => Promise<void>) {
      await hub.stop();
      const nonce = await submit(box, admin, op, body, hub.time());
      const restoreRequest = await holdRequestAfterRejectedReply(hub, relay, box, nonce);
      expect(hub.db.db.prepare("SELECT result FROM relay_receipts WHERE id=?").get(nonce)).toEqual({ result: "null" });
      await betweenDeliveries();
      await hub.stop();
      restoreRequest();
      hub.start();
      return nonce;
    }

    const nonce = await redeliver("records.agent-reads", { record_id: record.id }, async () => {
      expect((await hub.admin("/v1/agent/get?tool=codex&id=" + record.id + "&level=detail")).status).toBe(200);
    });
    expect(await reply(admin, box, nonce)).toEqual({ status: 200, body: {
      reads: [{ tool: "codex", at: expect.any(String), kind: "get" }], next_cursor: null,
    } });

    const withdrawn = await redeliver("records.quote", quote, async () => {
      expect((await hub.admin("/v1/records/" + record.id, "DELETE")).status).toBe(200);
    });
    expect((await reply(admin, box, await submit(box, admin, "records.quote", quote, hub.time()))).status).toBe(404);
    expect((await remote(box, box.down, "GET", withdrawn)).status).toBe(404);

    const marked = fixture({ source: "manual.note", body: "Synthetic iris label." });
    expect(hub.db.ingest([marked]).accepted).toBe(1);
    const selection = { record_id: marked.id, version_id: marked.id, start: 0, end: marked.body.length };
    expect((await reply(admin, box, await submit(box, admin, "quote-marks.set", { ...selection, marked: true }, hub.time()))).body)
      .toEqual({ marked: true });
    const list = await reply(admin, box, await submit(box, admin, "quote-marks.list", { q: "iris" }, hub.time()));
    expect(list.body).toMatchObject({ marks: [{ text: marked.body, version_id: marked.id }] });
    const markID = (list.body as { marks: { id: string }[] }).marks[0]!.id;
    const privateReply = await redeliver("quote-marks.get", { id: markID }, async () => {
      expect(hub.db.ingest([fixture({ source: "manual.correction", corrects: marked.id, sensitivity: "private" })]).accepted).toBe(1);
    });
    expect((await reply(admin, box, await submit(box, admin, "quote-marks.get", { id: markID }, hub.time()))).status).toBe(404);
    expect((await remote(box, box.down, "GET", privateReply)).status).toBe(404);
  } finally { await hub.dispose(); await relay.stop(); }
}, 20_000);

test("an encrypted mailbox delivers offline capture events after the Hub restarts, with a durable receipt", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  try {
    await configure(hub,relay.url);
    const phone = await hub.pair(true), box = await deviceConfig(phone);
    const key = "ac".repeat(16), now = Date.now()-500;
    const events = ["intent","accepted","result"].map((phase,i) => ({
      trace_key:key, operation:"audio.transcribe",seq:i+1,at_ms:now+i,phase,
      outcome:i === 2 ? "failed" : "running",attrs:i === 2 ? {error_code:"storage"} : {},
    }));
    const batch = [...events, {trace_key:"ed".repeat(16), operation:"capture.state", seq:1, at_ms:now-60_000,
      phase:"result", outcome:"succeeded", attrs:{control:"permission",target:"audio",value:"denied"}}];
    await hub.stop();
    const nonce = await submit(box,phone,"operations.publish",{events:batch},hub.time());
    const envelope = relay.store.get(box.space,box.up,nonce)!;
    expect(Buffer.from(envelope).toString()).not.toContain(key);
    expect(Buffer.from(envelope).toString()).not.toContain("audio.transcribe");
    expect(Buffer.from(envelope).toString()).not.toContain("denied");
    hub.start();
    expect(await reply(phone,box,nonce)).toEqual({status:200,body:{accepted:4,gaps:0}});
    expect((await phone.send("operations.publish",{events:batch})).body).toEqual({accepted:4,gaps:0});
    const report = await hub.admin("/v1/diagnostic-cases","POST",{minutes:15,category:"audio"});
    expect(await report.json()).toMatchObject({summary:{trace_count:1,event_count:3,failures:[{step:"audio.transcribe",error_code:"storage"}]}});
    const capture = await hub.admin("/v1/diagnostic-cases","POST",{category:"capture",from:new Date(now-30_000).toISOString(),to:new Date(now).toISOString()});
    const { id } = await capture.json() as {id:string};
    const snapshot = await hub.admin("/v1/diagnostic-cases/"+id);
    expect(await snapshot.json()).toMatchObject({summary:{capture_count:1,failures:[]},
      capture_history:{before:[{control:"permission",target:"audio",value:"denied",at_ms:now-60_000}],during:[]}});
  } finally { await hub.dispose(); await relay.stop(); }
}, 15_000);

test("mailbox verifies a draft again on delivery and withdraws its projected copy after deletion", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  try {
    await configure(hub, relay.url);
    const invite = decodePairing((await (await hub.admin("/v1/settings/devices/pairing", "POST", { role: "admin" })).json()).uri);
    const admin = await DeviceClient.fromInvite(invite, hub.lan);
    expect((await admin.pair(invite, "mac")).status).toBe(200);
    const adminBox = await deviceConfig(admin);
    const viewer = await hub.pair(true), viewerBox = await deviceConfig(viewer);
    const start = localDayStartAt(Date.parse(hub.time()), -1) + 9 * 3_600_000, date = localDateString(start);
    const batch = (offset: number) => fixture({ source: "codex.session", source_ref: "mailbox-nursery#" + offset,
      kind: "span", title: "合成苗圃", body: "[我] 虚构苗圃的石桥标签已经核验。",
      t_start: toLocalIso(start + offset * 60_000), t_end: toLocalIso(start + (offset + 1) * 60_000) });
    const first = batch(0), second = batch(2);
    expect(hub.db.ingest([first]).accepted).toBe(1);
    const pull = async (cursor: number, epoch?: number) => (await viewer.send<ProjectionPage>("projection.pull", { cursor, epoch })).body;
    const initial = await pull(0);
    const draft = (initial.changes.find(change => change.kind === "day" && change.id === date)?.data as
      { drafts: { id: string; t_start: string; record_ids: string[]; excerpt: string }[] }).drafts[0]!;
    const old = { date, id: draft.id, t_start: draft.t_start, record_ids: draft.record_ids, expected_description: draft.excerpt };
    const description = "虚构苗圃的入口已完成最终核对。";
    const via = async (op: string, body: object, device = admin, box = adminBox) =>
      reply(device, box, await submit(box, device, op, body, hub.time()));
    expect((await via("segment.correct", { ...old, description }, viewer, viewerBox)).status).toBe(403);
    expect(await via("segment.correct", { ...old, description })).toMatchObject({ status: 200, body: { item: { excerpt: description } } });
    const cached = await pull(initial.cursor, initial.epoch);
    expect(cached.changes).toContainEqual(expect.objectContaining({ kind: "day", id: date, data: expect.objectContaining({
      drafts: [expect.objectContaining({ excerpt: description })],
    }) }));
    // Hold an old request in the mailbox until a second batch has arrived.
    await hub.stop();
    const stale = await submit(adminBox, admin, "segment.delete", old, hub.time());
    expect(hub.db.ingest([second]).accepted).toBe(1);
    hub.start();
    expect((await reply(admin, adminBox, stale)).status).toBe(409);
    expect(hub.db.get(first.id)).not.toBeNull();
    const current = { ...old, expected_description: description, record_ids: [first.id, second.id] };
    expect((await via("segment.delete", current, viewer, viewerBox)).status).toBe(403);
    expect(await via("segment.delete", current)).toEqual({ status: 200, body: { deleted: 2 } });
    expect((await via("segment.delete", current)).status).toBe(404);
    const withdrawn = await pull(cached.cursor, cached.epoch);
    expect(withdrawn.changes).toContainEqual(expect.objectContaining({ kind: "day", id: date, op: "delete" }));
    expect(withdrawn.changes).toContainEqual(expect.objectContaining({ kind: "record_gone", id: first.id, op: "delete" }));
  } finally { await hub.dispose(); relay.stop(true); }
});

test("a recording Mac submits relisten results through an encrypted mailbox", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  try {
    const mac = await hub.pair(true);
    await configure(hub, relay.url);
    const box = await deviceConfig(mac);
    const root = fixture({ device: mac.device!, source: "mac.audio", capture: { method: "asr" }, kind: "span",
      t_end: "2026-11-08T10:00:09+08:00", body: "[10:00:00] 我：晚市灯塔的底座已经固定。\n[10:00:05] 对方 1：あお" });
    expect((await mac.send("ingest", { records: [root] })).body).toMatchObject({ accepted: 1 });
    const input = { record_id: root.id, revision_id: root.id, batch_id: ulid(),
      lines: [{ line_index: 1, original_text: "あお", replacement: "点亮灯塔。" }] };
    const nonce = await submit(box, mac, "conversation.relisten.set", input, hub.time());
    expect(await reply(mac, box, nonce)).toEqual({ status: 200, body: { duplicate: false } });
    const read = await submit(box, mac, "records.get", { ids: [root.id], include_corrections: true }, hub.time());
    expect(await reply(mac, box, read)).toMatchObject({ status: 200, body: { records: [{
      body: root.body, relisten: { revision_id: root.id, lines: [{ line_index: 1, replacement: "点亮灯塔。" }] },
    }] } });
    const detail = await mac.send("conversations.detail", { record_id: root.id });
    expect(detail.body).toMatchObject({ records: [{ body: root.body }], turns: [
      { text: "晚市灯塔的底座已经固定。" }, { text: "点亮灯塔。" },
    ] });
  } finally { await hub.dispose(); await relay.server.stop(true); }
});

test("a recording Android device negotiates relistening and can only read or write its own original audio", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  try {
    const phone = await hub.pair(), other = await hub.pair(), mac = await hub.pair(true);
    updateDeviceRole(hub.db.db, phone.device!, "collect", { now: Date.now() });
    const audio = (device: string, source: "android.audio" | "mac.audio") => fixture({
      device, source, capture: { method: "asr" }, kind: "span",
      t_end: "2026-11-08T10:00:09+08:00", body: "[10:00:00] 我：温室的记录表放在桌上。\n[10:00:05] 对方 1：あお",
    });
    const own = audio(phone.device!, "android.audio");
    const gone = audio(phone.device!, "android.audio");
    const foreign = audio(other.device!, "android.audio");
    const macAudio = audio(mac.device!, "mac.audio");
    const privateAudio = { ...audio(phone.device!, "android.audio"), sensitivity: "private" as const,
      t_start: "2026-11-08T12:00:00+08:00", t_end: "2026-11-08T12:00:09+08:00" };
    expect((await phone.send("ingest", { records: [own, gone] })).body).toMatchObject({ accepted: 2 });
    expect((await other.send("ingest", { records: [foreign] })).body).toMatchObject({ accepted: 1 });
    expect((await mac.send("ingest", { records: [macAudio] })).body).toMatchObject({ accepted: 1 });
    expect(hub.db.ingest([privateAudio]).accepted).toBe(1);
    expect((await phone.send("delete", { ids: [gone.id] })).status).toBe(200);

    const oldSync = await phone.send("sync", { cursor: 0 });
    expect(oldSync.body).not.toHaveProperty("conversation_relisten");
    const sync = await phone.send("sync", { cursor: 0, conversation_relisten: 1 });
    expect(sync.body).toMatchObject({ conversation_relisten: 1 });

    const members = await phone.send("conversation.relisten.members", { record_id: own.id });
    expect(members.body).toMatchObject({ eligible: true, body: own.body, members: [{ record_id: own.id }] });
    const payload = (record_id: string) => ({ record_id, revision_id: record_id, batch_id: ulid(),
      lines: [{ line_index: 1, original_text: "あお", replacement: "核对温室的温度。" }] });
    for (const denied of [foreign, macAudio, privateAudio]) {
      expect((await phone.send("conversation.relisten.members", { record_id: denied.id })).status).toBe(403);
      expect((await phone.send("conversation.relisten.set", payload(denied.id))).status).toBe(403);
    }
    expect((await phone.send("conversation.relisten.members", { record_id: gone.id })).status).toBe(404);
    expect((await phone.send("conversation.relisten.set", payload(gone.id))).status).toBe(409);

    const upload = payload(own.id);
    expect(await phone.send("conversation.relisten.set", upload)).toEqual({ status: 200, body: { duplicate: false } });
    expect(await phone.send("conversation.relisten.set", upload)).toEqual({ status: 200, body: { duplicate: true } });
    await configure(hub, relay.url);
    const box = await deviceConfig(phone);
    const nonce = await submit(box, phone, "conversation.relisten.set", payload(own.id), hub.time());
    expect(await reply(phone, box, nonce)).toEqual({ status: 200, body: { duplicate: false } });
    const detail = await mac.send("conversations.detail", { record_id: own.id });
    expect(detail.body).toMatchObject({ records: [{ body: own.body }], turns: [
      { text: "温室的记录表放在桌上。" }, { text: "核对温室的温度。" },
    ] });
  } finally { await hub.dispose(); await relay.server.stop(true); }
});

test("跨端同步样例可从固定的测试身份重新生成", async () => {
  expect(await syncFixture()).toEqual(syncText);
});

function syncAPI(config: RelayConfig, method = "GET", body?: object, suffix = "") {
  return fetch(`${config.url}/v1/spaces/${config.space}/sync${suffix}`, {
    method, headers: { Authorization: "Bearer " + config.token },
    body: body && JSON.stringify(body),
  });
}

type SyncPage = { generation: string; epoch: number; grant: ResponseEnvelope;
  messages: { from: string; slot: string; rev: number; envelope: ResponseEnvelope }[] };
type SyncGrant = { expires: number; peers: { device: string; box: string; key: string }[] };

async function pairedDevice(hub: Awaited<ReturnType<typeof hubFixture>>, role: "admin" | "view", platform: string) {
  const response = await hub.admin("/v1/settings/devices/pairing", "POST", { role });
  expect(response.status).toBe(200);
  const pairing = decodePairing((await response.json() as { uri: string }).uri);
  expect(pairing.relay?.sync).toBeUndefined();
  const device = await DeviceClient.fromInvite(pairing, hub.lan);
  expect((await device.pair(pairing, platform)).status).toBe(200);
  return device;
}

test("Tacit Sync：信箱和收件设备慢十分钟时新授权仍能使用，到期立即失效", async () => {
  const hub = await hubFixture();
  let now = Date.parse(hub.time()) - 10 * 60_000;
  const relay = relayFixture({ now: () => now });
  try {
    const phone = await pairedDevice(hub, "view", "android");
    const desktop = await pairedDevice(hub, "admin", "mac");
    expect((await hub.admin(path, "PUT", { mode: "sync", url: relay.url })).status).toBe(200);
    const source = await deviceConfig(phone), dest = await deviceConfig(desktop);
    for (const [device, config] of [[phone, source], [desktop, dest]] as const) {
      const page = await (await syncAPI(config)).json() as SyncPage;
      const grant = await device.openPayload<SyncGrant>(page.grant, page.generation);
      expect(grant.expires - now).toBe(7 * dayMs);
    }
    now += 7 * dayMs;
    expect((await syncAPI(source)).status).toBe(403);
    expect((await syncAPI(dest)).status).toBe(403);
  } finally { await hub.dispose(); relay.stop(true); }
});

test("Tacit Sync：中枢停止期间手机只发一次，管理电脑可独立解密，确认后中枢仍能接收入库", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  try {
    const phone = await pairedDevice(hub, "view", "android");
    const viewer = await pairedDevice(hub, "view", "mac");
    const configured = await hub.admin(path, "PUT", { mode: "sync", url: relay.url });
    expect(await configured.json()).toMatchObject({ sync: true, mode: "custom", url: relay.url });
    const desktop = await pairedDevice(hub, "admin", "windows");
    const source = await deviceConfig(phone), dest = await deviceConfig(desktop);
    expect(source.sync).toBe(true);
    expect(dest.sync).toBe(true);
    expect((await syncAPI(await deviceConfig(viewer))).status).toBe(403);
    await hub.stop();

    const page = await (await syncAPI(source)).json() as SyncPage;
    const { generation, epoch } = page;
    const grant = await phone.openPayload<SyncGrant>(page.grant, generation);
    expect(grant).toMatchObject({ kind: "sync.grant", space: source.space, generation, epoch,
      device: phone.device, box: source.down, peers: [{ device: desktop.device, box: dest.down }] });
    const key = await suite.kem.deserializePublicKey(Buffer.from(grant.peers[0].key, "base64url"));
    const slot = id(), nonce = id();
    const record = fixture({ source: "android.audio", source_ref: "audio:fixture-sync", device: phone.device!,
      capture: { method: "asr" }, body: "微型温室的种子放在北面。", t_start: hub.time() });
    const plain = { kind: "sync.text", space: source.space, generation, from: source.down,
      to: dest.down, slot, rev: 1, deleted: false, record: { id: record.id, version_id: record.id,
        source: record.source, kind: record.kind, sensitivity: record.sensitivity, device: record.device,
        body: record.body, title: record.title, t_start: record.t_start } };
    const copy = await (await responseSealer(phone.keys, key, slot))(plain);
    const body = { records: [record] };
    const up = await phone.envelope({ op: phone.wireOperation("ingest", body), body, ts: hub.time(), nonce });
    const publication = { generation, slot, rev: 1, deleted: false, up: { id: nonce, envelope: up },
      copies: [{ to: dest.down, envelope: copy }] };
    expect(JSON.stringify(publication)).not.toContain(record.body);
    expect((await syncAPI(source, "PUT", publication)).status).toBe(200);
    expect(hub.db.stored(record.id)).toBeNull();
    const delivered = await (await syncAPI(dest)).json() as SyncPage;
    expect(JSON.stringify(delivered)).not.toContain(record.id);
    const recipient = await desktop.openPayload<SyncGrant>(delivered.grant, generation);
    expect(recipient.peers.map(p => p.device)).toEqual([phone.device!]);
    const peer = await suite.kem.deserializePublicKey(Buffer.from(recipient.peers[0].key, "base64url"));
    const reader = new DeviceClient(peer, desktop.keys);
    expect(await reader.openPayload(delivered.messages[0].envelope, slot)).toEqual(plain);
    await expect(reader.openPayload(delivered.messages[0].envelope, id())).rejects.toThrow();
    await expect(new DeviceClient(peer, viewer.keys).openPayload(copy, slot)).rejects.toThrow();
    expect((await syncAPI(dest, "POST", { generation, items: [{ from: source.down, slot, rev: 1 }] }, "/ack")).status).toBe(200);
    expect((await (await syncAPI(dest)).json() as SyncPage).messages).toEqual([]);
    expect((await list(source, source.up, hub.credentials.get(source.space)!)).map(m => m.id)).toEqual([nonce]);
    hub.start();
    expect(await reply(phone, source, nonce)).toMatchObject({ status: 200, body: { accepted: 1 } });
    expect(hub.db.stored(record.id)?.body).toBe(record.body);
    expect((await deviceConfig(phone)).sync).toBe(true);
  } finally { await hub.dispose(); relay.stop(true); }
});

test("Tacit Sync：重复保存相同服务不换空间，降权、重置、移除和关闭立即撤回，旧设备无法继续读取", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  try {
    await configure(hub, relay.url);
    const phone = await hub.pair();
    const original = await deviceConfig(phone);
    expect(original.sync).toBe(true);
    const mac = await pairedDevice(hub, "admin", "mac");
    const windows = await pairedDevice(hub, "admin", "windows");
    expect((await hub.admin(path, "PUT", { mode: "sync", url: relay.url })).status).toBe(200);
    const source = await deviceConfig(phone), dest = await deviceConfig(mac);
    expect(source).toEqual(original);
    const first = await (await syncAPI(source)).json() as SyncPage;
    expect((await hub.admin("/v1/settings/devices/" + mac.device + "/role", "PUT", { role: "view" })).status).toBe(200);
    expect((await syncAPI(dest)).status).toBe(403);
    const after = await (await syncAPI(source)).json() as SyncPage;
    expect(after.epoch).toBeGreaterThan(first.epoch);
    expect(after.generation).not.toBe(first.generation);
    const grant = await phone.openPayload<SyncGrant>(after.grant, after.generation);
    expect(grant.peers.map(p => p.device)).toEqual([windows.device!]);
    expect((await syncAPI(source, "PUT", { generation: first.generation })).status).toBe(409);
    await hub.stop();
    resetProjection(hub.db.db);
    hub.start();
    await eventually(async () => (await (await syncAPI(source)).json() as SyncPage).epoch > after.epoch || undefined);
    expect((await hub.admin("/v1/settings/devices/" + phone.device, "DELETE")).status).toBe(200);
    expect((await syncAPI(source)).status).toBe(401);
    const remaining = await deviceConfig(windows);
    expect((await hub.admin(path, "PUT", { mode: "off" })).status).toBe(200);
    expect((await syncAPI(remaining)).status).toBe(403);
  } finally { await hub.dispose(); relay.stop(true); }
});

test("Tacit Sync：不兼容的信箱不开通，不替换原来的地址和凭据", async () => {
  const hub = await hubFixture(), relay = relayFixture();
  let attempts = 0;
  const legacy = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (request.method !== "GET") attempts++;
    return Response.json({ tacit_relay: 1, limits: defaultLimits });
  } });
  try {
    const phone = await hub.pair();
    await configure(hub, relay.url);
    const current = await deviceConfig(phone);
    const denied = await hub.admin(path, "PUT", { mode: "sync", url: legacy.url.origin });
    expect(denied.status).toBe(400);
    expect(attempts).toBe(0);
    expect(await deviceConfig(phone)).toEqual(current);
    expect((await hub.admin(path + "/test", "POST", { url: legacy.url.origin })).status).toBe(400);
    expect((await hub.admin(path, "PUT", { mode: "custom", url: legacy.url.origin })).status).toBe(400);
    expect((await hub.admin(path, "PUT", { mode: "sync", code: "private-code" })).status).toBe(400);
    expect(await (await hub.admin(path)).json()).toMatchObject({ sync: true, url: relay.url });
  } finally { await legacy.stop(true); await hub.dispose(); relay.stop(true); }
});

test("Tacit Sync：首次配对才开通，重启保持自建选择，关闭后不随配对重开", async () => {
  const relay = relayFixture(), own = relayFixture();
  const hub = await hubFixture(undefined, undefined, undefined, relay.url);
  try {
    const { phone, pairing } = await hub.invite();
    expect(pairing.relay).toBeUndefined();
    expect(hub.credentials.size).toBe(0);
    expect((await phone.pair(pairing)).status).toBe(200);
    const active = await eventually(async () => (await deviceConfig(phone)) || undefined);
    expect(active).toMatchObject({ url: relay.url, sync: true });
    expect((await syncAPI(active)).status).toBe(200);
    await configure(hub, own.url);
    const saved = await deviceConfig(phone);
    await hub.stop();
    hub.start();
    expect(await deviceConfig(phone)).toEqual(saved);
    expect(saved).toMatchObject({ url: own.url, sync: true });
    expect((await hub.admin(path, "PUT", { mode: "off" })).status).toBe(200);
    await hub.stop();
    hub.start();
    const second = await hub.pair();
    expect(await deviceConfig(second)).toBeNull();
    expect(await (await hub.admin(path)).json()).not.toHaveProperty("sync_pending");
  } finally { await hub.dispose(); relay.stop(true); own.stop(true); }
});

test("Tacit Sync：普通信箱换址失败仍可用，重启后自动换址并通知原配对设备", async () => {
  const hub = await hubFixture(), legacy = relayFixture(), official = relayFixture();
  const offline = relayFixture({ createCode: "unavailable" });
  try {
    const phone = await hub.pair();
    await configure(hub, legacy.url);
    const old = await deviceConfig(phone);
    await hub.stop();
    // Pre-Sync builds stored the mailbox and credentials without a grant.
    hub.db.db.prepare("DELETE FROM distill_state WHERE k IN ('relay_default',?)").run("sync_grants:" + old.space);
    hub.start(offline.url);
    const pending = await deviceConfig(phone);
    expect(pending.space).toBe(old.space);
    expect(pending.sync).toBeUndefined();
    expect(await (await hub.admin(path)).json()).toMatchObject({ sync_pending: true, url: legacy.url });
    const delivered = await submit(old, phone, "sync", { cursor: 0 }, hub.time());
    expect(await reply(phone, old, delivered)).toMatchObject({ status: 200 });
    await hub.stop();
    hub.start(official.url);
    const current = await eventually(async () => {
      const config = await deviceConfig(phone);
      return config?.sync ? config : undefined;
    });
    expect(current.url).toBe(official.url);
    expect((await syncAPI(current)).status).toBe(200);
    const move = await eventually(async () => (await list(old)).find(item => item.id !== delivered)?.id);
    expect(await phone.openPayload(await replyWire(old, move), move)).toEqual({ kind: "relay.moved", relay: current });
    await hub.stop();
    hub.advance(7 * dayMs + 1);
    hub.start();
    await eventually(() => !hub.credentials.has(old.space) || undefined);
    expect((await remote(old, old.down)).status).toBe(401);
    expect(hub.credentials.has(current.space)).toBe(true);
  } finally { await hub.dispose(); legacy.stop(true); official.stop(true); offline.stop(true); }
});

test("Tacit Sync：首次配对时服务不可用不阻塞直连，等待重试时可永久关闭", async () => {
  const offline = relayFixture({ createCode: "unavailable" }), online = relayFixture();
  const hub = await hubFixture(undefined, undefined, undefined, offline.url);
  try {
    const phone = await hub.pair();
    expect(await deviceConfig(phone)).toBeNull();
    expect(await (await hub.admin(path)).json()).toMatchObject({ mode: "off", sync_pending: true });
    expect((await hub.admin(path, "PUT", { mode: "off" })).status).toBe(200);
    await hub.stop();
    hub.start(online.url);
    expect(await deviceConfig(phone)).toBeNull();
    expect(await (await hub.admin(path)).json()).not.toHaveProperty("sync_pending");
    expect(hub.credentials.size).toBe(0);
  } finally { await hub.dispose(); offline.stop(true); online.stop(true); }
});
