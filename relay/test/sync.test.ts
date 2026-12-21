import { afterEach, expect, test } from "bun:test";
import { startRelay } from "../src/bun.ts";
import { defaultLimits, randomID } from "../src/core.ts";
import vector from "../../schema/fixtures/sync-text.json";

let relay: ReturnType<typeof startRelay>;
afterEach(() => relay.stop(true));

async function setup() {
  let now = vector.now;
  relay = startRelay({ port: 0, hostname: "127.0.0.1", limits: { ...defaultLimits }, now: () => now });
  const { store } = relay;
  const space = vector.space;
  const owner = await store.createSpace(space);
  const send = (token: string, method = "GET", body?: unknown, suffix = "") =>
    fetch(`http://127.0.0.1:${relay.server.port}/v1/spaces/${space}/sync${suffix}`, {
      method, headers: { Authorization: "Bearer " + token }, body: body === undefined ? undefined : JSON.stringify(body),
    });
  const members = [];
  for (const device of [vector.phone, vector.mac, vector.windows]) {
    const up = randomID(), box = device.box;
    store.createBoxes(space, [up, box]);
    const { id, token } = await store.createToken(space, [up], [box], null);
    members.push({ up, box, id, token, grant: device.grant.wire.grant });
  }
  const [phone, mac, windows] = members;
  const grants = { epoch: 1, generation: vector.generation, expires: vector.expires,
    members: members.map(m => ({ box: m.box, token_id: m.id, send: m === phone, grant: m.grant })) };
  expect((await send(owner, "PUT", grants, "/grants")).status).toBe(200);
  const up = { id: randomID(), envelope: { ...vector.mac.create.message.envelope, device: vector.phone.device } };
  const change = (kind: "create" | "correct" | "withdraw") => {
    const { rev, deleted, slot } = vector.mac[kind].message;
    return { generation: vector.generation, slot, rev, deleted, up: rev === 1 ? up : undefined,
      copies: [vector.mac, vector.windows].map(d => ({ to: d.box, envelope: d[kind].message.envelope })) };
  };
  const ack = (rev: number, token = mac.token) => send(token, "POST", { generation: vector.generation,
    items: [{ from: phone.box, slot: vector.slot, rev }] }, "/ack");
  const messages = async (t: string) => {
    const reply = await send(t);
    expect(reply.status).toBe(200);
    return (await reply.json() as {messages: object[]}).messages;
  };
  return { owner, send, phone, mac, windows, grants, change, up, space, ack, messages, expire: () => now = vector.expires };
}

test("休眠订阅只允许本代收件方，握手前到达的消息、换代和撤权不能漏掉", async () => {
  const { phone, mac, windows, send, space, owner, change, ack, grants } = await setup();
  const { store } = relay;
  const authorize = (token: string) => store.authorize(space, "Bearer " + token);
  const generation = vector.generation;
  const watch = new URL(vector.watch.path, "https://sync.example.test");
  const receiver = await authorize(mac.token);
  const subscribe = () => store.sync.watch(space, receiver, watch.searchParams.get("generation"));
  for (const token of [phone.token, owner]) {
    const denied = await authorize(token);
    expect(() => store.sync.watch(space, denied, generation)).toThrow();
  }
  expect(subscribe()).toEqual({ generation, pending: false });
  // A server without the hibernation adapter never offers the upgrade.
  const response = await store.sync.receive(space, receiver, new Request(watch, { headers: { [vector.watch.header]: "1" } }));
  expect(response).not.toHaveProperty("watch");
  expect((await send(phone.token, "PUT", change("create"))).status).toBe(200);
  expect(subscribe().pending).toBe(true);
  await ack(1);
  expect(subscribe().pending).toBe(false);
  expect(store.sync.watch(space, await authorize(windows.token), generation).pending).toBe(true);
  const next = { ...grants, generation: randomID(), epoch: 2 };
  expect((await send(owner, "PUT", next, "/grants")).status).toBe(200);
  expect(subscribe()).toEqual({ generation: next.generation, pending: true });
  store.revokeToken(space, mac.id);
  expect(subscribe).toThrow();
});

test("所有接收方和中枢一起落盘；配对令牌、别人的令牌、缺项和伪造上行均不能写入", async () => {
  const { phone, mac, grants, owner, send, space, change, messages } = await setup();
  const { store } = relay;
  const other = await store.createToken(space, [phone.up], [phone.box], null);
  expect((await send(other.token)).status).toBe(403);
  expect((await send(mac.token, "PUT", grants, "/grants")).status).toBe(403);
  expect((await send(owner)).status).toBe(403);
  const body = change("create");
  expect((await send(mac.token, "PUT", body)).status).toBe(403);
  expect((await send(phone.token, "PUT", { ...body, copies: body.copies.slice(1) })).status).toBe(400);
  expect((await send(phone.token, "PUT", { ...body, up: undefined })).status).toBe(400);
  expect((await send(phone.token, "PUT", { ...body, up: { id: randomID(), envelope: {} } })).status).toBe(400);
  store.limits.space_bytes = 100;
  expect((await send(phone.token, "PUT", body)).status).toBe(507);
  expect(await messages(mac.token)).toEqual([]);
  expect(store.list(space, phone.up, 0, 10).messages).toEqual([]);
});

test("唤醒等待者；各自确认不删中枢信件，旧回执不删更正，已撤回版本不能复活", async () => {
  const { phone, mac, windows, send, space, change, messages, ack, up } = await setup();
  const waiting = send(mac.token, "GET", undefined, "?wait=20&generation=" + vector.generation);
  await Bun.sleep(30);
  expect((await send(phone.token, "PUT", change("create"))).status).toBe(200);
  expect(await (await waiting).json()).toMatchObject({ messages: [vector.mac.create.message] });
  expect((await ack(1)).status).toBe(200);
  expect((await send(phone.token, "PUT", change("create"))).status).toBe(200);
  expect(await messages(mac.token)).toEqual([]);
  expect(await messages(windows.token)).toEqual([vector.windows.create.message]);
  expect(relay.store.list(space, phone.up, 0, 10).messages.map(m => m.id)).toEqual([up.id]);
  expect((await send(phone.token, "PUT", { ...change("correct"), rev: 5 })).status).toBe(200);
  expect((await ack(1)).status).toBe(200);
  expect(await messages(mac.token)).toEqual([{ ...vector.mac.correct.message, rev: 5 }]);
  expect((await send(phone.token, "DELETE", { ...change("withdraw"), rev: 6 })).status).toBe(200);
  expect(await messages(windows.token)).toEqual([{ ...vector.windows.withdraw.message, rev: 6 }]);
  expect((await send(phone.token, "PUT", { ...change("correct"), rev: 7 })).status).toBe(409);
});

test("撤回可以早于首次投递，且不受普通空间配额和每日限流阻挡", async () => {
  const { phone, mac, send, change, messages } = await setup();
  expect((await send(phone.token, "DELETE", change("withdraw"))).status).toBe(200);
  expect((await send(phone.token, "PUT", change("create"))).status).toBe(409);
  const slot = randomID();
  expect((await send(phone.token, "PUT", { ...change("create"), slot })).status).toBe(200);
  relay.store.limits.space_bytes = relay.store.limits.daily_requests = 1;
  expect((await send(phone.token)).status).toBe(429);
  expect((await send(phone.token, "DELETE", { ...change("withdraw"), slot })).status).toBe(200);
  relay.store.limits.daily_requests = defaultLimits.daily_requests;
  expect(await messages(mac.token)).toEqual([{ ...vector.mac.withdraw.message, slot }]);
});

test("撤销令牌唤醒长轮询，旧授权不能回写；过期后立即拒绝，不等定时清理", async () => {
  const { phone, mac, windows, send, space, owner, grants, expire } = await setup();
  const waiting = send(mac.token, "GET", undefined, "?wait=20&generation=" + vector.generation);
  await Bun.sleep(30);
  relay.store.revokeToken(space, windows.id);
  expect((await waiting).status).toBe(403);
  expect((await send(owner, "PUT", grants, "/grants")).status).toBe(409);
  const newer = { ...grants, epoch: 2, generation: randomID(), members: grants.members.slice(0, 2) };
  expect((await send(owner, "PUT", newer, "/grants")).status).toBe(200);
  expect((await send(owner, "PUT", grants, "/grants")).status).toBe(409);
  expect((await send(phone.token)).status).toBe(200);
  expire();
  expect((await send(mac.token)).status).toBe(403);
  relay.store.sweep();
  expect((await send(phone.token)).status).toBe(403);
});
