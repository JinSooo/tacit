import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sample from "../../schema/fixtures/drive-archive.json";
import { DriveInbox } from "../src/drive-inbox.ts";
import { writeArchive } from "../src/backup-archive.ts";

type Request = Record<string, unknown>;
const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const { catalog, pcm, computer } = sample.names;

async function run(fn: (api: ReturnType<typeof setup>) => Promise<void>, platform = "android") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "drive-objects-")));
  const api = setup(root, platform);
  try { await fn(api); }
  finally { api.stop(); rmSync(root, { force: true, recursive: true }); }
}

function setup(root: string, platform: string) {
  const work = join(root, "work"), path = join(root, "drive");
  mkdirSync(work); mkdirSync(path);
  const target = { path, scope: "fixture", archive: undefined as string | undefined, check() {} };
  const peer = { platform, role: "view", local_only: 0, role_revision: 3 };
  const state: any = { slot: sample.slot, platform, scope: target.scope, revision: peer.role_revision };
  let revision = "a".repeat(64);
  const proof = () => ({ revision, allowed: [], through: 8 });
  let data: any = state;
  let afterWrite = () => {}, afterPersist = () => {};
  const config = {
    work, archiveKey: randomBytes(32).toString("hex"), target: () => target,
    read: () => structuredClone(data),
    write(_device: string, next: unknown) { afterWrite(); data = structuredClone(next); afterPersist(); },
  };
  mkdirSync(join(path, "Devices"));
  let inbox = new DriveInbox(config);
  const call = (job: Request) => inbox.transfer("peer", peer, job, Date.now(), proof);
  async function send(job: Request): Promise<any> {
    const first = call(job);
    if (typeof first !== "function") return first;
    await first();
    const next = call(job);
    if (typeof next === "function") throw Error("unexpected extra round");
    return next;
  }
  let session: string | undefined;
  const slot = sample.slot;
  const req = (action: string, params: Request = {}): Request => ({
    action: "archive-" + action, slot, ...(platform === "android" ? { session } : { revision }), ...params,
  });
  const on = async () => {
    target.archive = randomBytes(32).toString("hex");
    const status = await send({ action: "status" });
    expect(status.archive).toBe(true);
    session = status.archive_session;
    if (platform !== "android") await send({ action: "proof", slot });
    else expect(session).toMatch(/^[a-f0-9]{64}$/);
  };
  const read = (name: string, head = true, offset = 0) => send(req("read", { name, head, offset }));
  async function stage(name: string, payload: Buffer, prior?: string) {
    const shape = { bytes: payload.length, sha256: hash(payload) };
    const { upload, chunk_bytes } = await send(req("begin", { name, ...shape, ...(prior ? { prior } : { create: true }) }));
    expect(chunk_bytes).toBe(sample.chunkBytes);
    for (let offset = 0; offset < payload.length; offset += chunk_bytes) {
      const data = payload.subarray(offset, offset + chunk_bytes).toString("base64url");
      expect((await send(req("chunk", { upload, offset, data }))).next).toBe(Math.min(payload.length, offset + chunk_bytes));
    }
    return req("finish", { upload, ...shape });
  }
  const folder = join(path, "Devices", platform === "android" ? sample.archive : sample.computer);
  return { root, work, path, folder, target, slot, peer, on, req, read, call, send, stage,
    offer: (direct = true) => inbox.describe("peer", peer, direct)?.join,
    restart() { inbox.stop(); inbox = new DriveInbox(config); },
    afterWrite(callback: () => void) { afterWrite = callback; },
    afterPersist(callback: () => void) { afterPersist = callback; },
    cut() { revision = "b".repeat(64); },
    stop() { inbox.stop(); },
  };
}

test("long-term objects require separate consent and never replace the rolling receipt", () => run(async api => {
  const { read, send, stage, on, req, slot, folder, work } = api;
  expect(await send({ action: "status" })).toEqual({ available: true, slot, file: sample.file });
  await expect(read(pcm)).rejects.toMatchObject({ status: 403 });
  await on();
  expect(await read(pcm)).toEqual({ found: false });
  for (const name of [...sample.deny, computer]) await expect(read(name)).rejects.toMatchObject({ status: 400 });
  const data = randomBytes(sample.chunkBytes + 55);
  const done = await stage(pcm, data);
  await expect(send({ action: "finish", upload: done.upload, slot })).rejects.toMatchObject({ status: 409 });
  expect(await send(done)).toEqual({ tag: hash(data), bytes: data.length });
  expect(readFileSync(join(folder, pcm))).toEqual(data);
  expect((await send({ action: "status" })).last).toBeUndefined();
  api.restart();
  expect(await read(pcm)).toEqual({ found: true, bytes: data.length, tag: hash(data) });
  const a = await read(pcm, false), b = await read(pcm, false, sample.chunkBytes);
  expect(Buffer.concat([Buffer.from(a.data, "base64url"), Buffer.from(b.data, "base64url")])).toEqual(data);
  await expect(send(req("read", { name: pcm, head: false, offset: -1 }))).rejects.toMatchObject({ status: 400 });
  await expect(stage(pcm, data)).rejects.toMatchObject({ status: 409 });
  await expect(stage(pcm, data, hash(data))).rejects.toMatchObject({ status: 400 });
  expect(readdirSync(work).filter(n => n.endsWith(".part"))).toEqual([]);
  expect(readdirSync(folder)).toEqual([pcm]);
}));

test("a phone learns its own current archive offer without sharing it with the device list", () => run(async api => {
  expect(api.offer()?.archive_session).toBeUndefined();
  await api.on();
  const first = api.offer()?.archive_session;
  expect(first).toMatch(/^[0-9a-f]{64}$/);
  expect(api.offer(false)?.archive_session).toBeUndefined();
  expect((await api.send({ action: "status" })).archive_session).toBe(first);
  await api.on();
  expect(api.offer()?.archive_session).not.toBe(first);
  expect(api.offer()?.slot).toBe(api.slot);
  await expect(api.send(api.req("read", { name: catalog, head: true, session: first }))).rejects.toMatchObject({ status: 403 });
}));

test("the phone catalog needs a matching prior version through the final rename", () => run(async api => {
  const { read, send, stage, on, folder, target } = api;
  await on();
  const one = randomBytes(68), two = randomBytes(89), other = randomBytes(68);
  await send(await stage(catalog, one));
  await expect(stage(catalog, two, hash(two))).rejects.toMatchObject({ status: 409 });
  const finish = await stage(catalog, two, hash(one));
  const file = join(folder, catalog);
  writeFileSync(file, other);
  await expect(send(finish)).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(file)).toEqual(other);
  await expect(read(catalog, false)).rejects.toMatchObject({ status: 409 });
  writeFileSync(file, one);
  await send(await stage(catalog, two, hash(one)));
  const old = await stage(catalog, one, hash(two));
  target.archive = undefined;
  await expect(send(old)).rejects.toMatchObject({ status: 403 });
  await on();
  await expect(send(old)).rejects.toMatchObject({ status: 403 });
  expect(readFileSync(file)).toEqual(two);
  writeFileSync(file, one);
  await expect(read(catalog, false)).rejects.toMatchObject({ status: 409 });
  unlinkSync(file);
  await expect(read(catalog)).rejects.toMatchObject({ status: 409 });
}));

test("lost publication response reconciles the flushed file only, and revocation interrupts a read", () => run(async api => {
  const { call, send, stage, req, read, on, folder, peer } = api;
  await on();
  const payload = randomBytes(72);
  const finish = await stage(catalog, payload);
  api.afterWrite(() => { if (existsSync(join(folder, catalog))) throw Error("interrupted"); });
  await expect(send(finish)).rejects.toThrow();
  api.afterWrite(() => {});
  api.restart();
  expect((await read(catalog)).tag).toBe(hash(payload));
  const request = req("read", { name: catalog, head: false, offset: 0 });
  const task = call(request);
  if (typeof task !== "function") throw Error("expected deferred read");
  await task();
  peer.role_revision++;
  expect(() => call(request)).toThrow();
}));

test("a missing archive with a lost receipt cannot block or replace the daily backup", () => run(async api => {
  const { afterWrite, send, stage, on, folder, target, slot, read } = api;
  await on();
  const data = randomBytes(96);
  const finish = await stage(catalog, data);
  afterWrite(() => { if (existsSync(join(folder, catalog))) throw Error("interrupted"); });
  await expect(send(finish)).rejects.toThrow();
  afterWrite(() => {});
  api.restart();
  renameSync(folder, folder + ".offline");
  const enabled = target.archive;
  target.archive = undefined;
  expect(await send({ action: "status" })).toEqual({ available: true, slot, file: sample.file });
  const { upload } = await send({ action: "begin", slot });
  expect(await send({ action: "abort", upload, slot })).toEqual({ ok: true });
  target.archive = enabled;
  await expect(read(catalog)).rejects.toMatchObject({ status: 409 });
  expect(existsSync(folder)).toBe(false);
  renameSync(folder + ".offline", folder);
  expect((await read(catalog)).tag).toBe(hash(data));
}));

test("a daily upload can recreate an absent Devices directory but never follows a replacement", () => run(async api => {
  const { path, slot, root, send } = api;
  const dir = join(path, "Devices");
  renameSync(dir, join(root, "previous"));
  const { upload } = await send({ action: "begin", slot });
  expect(await send({ action: "abort", slot, upload })).toEqual({ ok: true });
  renameSync(dir, join(root, "other"));
  symlinkSync(join(root, "other"), dir, process.platform === "win32" ? "junction" : "dir");
  await expect(send({ action: "begin", slot })).rejects.toThrow();
  expect(readdirSync(join(root, "other"))).toHaveLength(0);
}));

test("a disable during the final disk flush still protects the previous catalog", () => run(async api => {
  const { afterWrite, send, stage, on, target, folder, read } = api;
  await on();
  const previous = randomBytes(131);
  await send(await stage(catalog, previous));
  const interrupted = await stage(catalog, randomBytes(142), hash(previous));
  afterWrite(() => { target.archive = undefined; });
  await expect(send(interrupted)).rejects.toMatchObject({ status: 403 });
  afterWrite(() => {});
  expect(readFileSync(join(folder, catalog))).toEqual(previous);
  await on();
  expect((await read(catalog)).tag).toBe(hash(previous));
}));

test("only this activation can receive a deferred result or continue a staged object", () => run(async api => {
  const { call, send, stage, on, folder, req, slot, work } = api;
  await on();
  await send(await stage(catalog, randomBytes(384)));
  const job = req("read", { name: catalog, head: false });
  const task = call(job);
  if (typeof task !== "function") throw Error("expected deferred read");
  await task();
  const old = await stage(pcm, randomBytes(300));
  await expect(send({ action: "begin", slot })).rejects.toMatchObject({ status: 409 });
  await on();
  await expect(send(job)).rejects.toMatchObject({ status: 403 });
  await expect(send(old)).rejects.toMatchObject({ status: 403 });
  expect(readdirSync(folder)).toEqual([catalog]);
  expect(readdirSync(work).filter(n => n.endsWith(".part"))).toEqual([]);
}));

test("filesystem links, borrowed files, swapped folders and inactive plans never produce archive bytes", () => run(async api => {
  const { send, read, stage, on, folder, root, call, req } = api;
  await on();
  const file = join(folder, catalog), other = join(root, "moved");
  await send(await stage(catalog, randomBytes(91)));
  writeFileSync(join(folder, pcm), randomBytes(120));
  await expect(read(pcm, false)).rejects.toMatchObject({ status: 409 });
  const job = req("read", { name: catalog, head: false, offset: 0 });
  const prepared = call(job);
  if (typeof prepared !== "function") throw Error("expected deferred read");
  await prepared();
  renameSync(folder, other);
  mkdirSync(folder);
  linkSync(join(other, catalog), file);
  expect(() => call(job)).toThrow();
  await expect(read(catalog)).rejects.toThrow();
  unlinkSync(file);
  rmSync(folder, { recursive: true });
  symlinkSync(other, folder, process.platform === "win32" ? "junction" : "dir");
  await expect(read(catalog)).rejects.toThrow();
}));

test("linked computers can only check sealed recordings against a live audio proof", () => run(async api => {
  const { send, stage, on, read, work, folder } = api;
  await on();
  await expect(read(computer, false)).rejects.toMatchObject({ status: 400 });
  await expect(read(pcm)).rejects.toMatchObject({ status: 400 });
  const file = writeArchive(work, append => {
    append(randomBytes(60));
    return { index: { format: "tacit-recordings", version: 1, store: sample.slot,
      created_at: new Date().toISOString(), metadata: randomBytes(45).toString("base64") }, beforePublish() {} };
  }).path;
  const bytes = readFileSync(file);
  await send(await stage(computer, bytes));
  expect(await read(computer)).toEqual({ found: true, tag: hash(bytes), bytes: bytes.length });
  const next = await stage(computer.replace(/^e/, "a"), bytes);
  api.cut();
  await expect(send(next)).rejects.toMatchObject({ status: 409 });
  expect(readdirSync(folder)).toEqual([computer]);
}, "windows"));

for (const hook of ["afterWrite", "afterPersist"] as const) test(
  "a first folder interrupted at " + hook + " resumes with the original slot", () => run(async api => {
    await api.on();
    const data = randomBytes(103);
    api[hook](() => { throw Object.assign(Error("quota"), { code: "ENOSPC" }); });
    await expect(api.stage(pcm, data)).rejects.toMatchObject({ status: 507 });
    api[hook](() => {});
    api.restart();
    await api.on();
    expect(await api.read(pcm)).toEqual({ found: false });
    expect((await api.send(await api.stage(pcm, data))).tag).toBe(hash(data));
    expect(readdirSync(join(api.path, "Devices"))).toEqual([sample.archive]);
    expect((await api.read(pcm)).tag).toBe(hash(data));
  }));

test("a namesake directory cannot be adopted during interrupted first publication", () => run(async api => {
  await api.on();
  api.afterPersist(() => { throw Error("power loss"); });
  await expect(api.stage(pcm, randomBytes(91))).rejects.toThrow();
  api.afterPersist(() => {});
  api.restart();
  await api.on();
  if (existsSync(api.folder)) renameSync(api.folder, join(api.root, "aside"));
  mkdirSync(api.folder);
  const unrelated = join(api.folder, "unrelated");
  writeFileSync(unrelated, "keep me");
  await expect(api.stage(pcm, randomBytes(101))).rejects.toMatchObject({ status: 409 });
  expect(readFileSync(unrelated, "utf8")).toBe("keep me");
  expect(readdirSync(api.folder)).toEqual(["unrelated"]);
}));

test("the disk may fill after the phone catalog is published but before its receipt", () => run(async api => {
  await api.on();
  const data = randomBytes(118);
  const finish = await api.stage(catalog, data);
  api.afterWrite(() => {
    if (existsSync(join(api.folder, catalog))) throw Object.assign(Error("receipt"), { code: "ENOSPC" });
  });
  await expect(api.send(finish)).rejects.toMatchObject({ status: 507 });
  api.afterWrite(() => {});
  api.restart();
  await api.on();
  expect((await api.read(catalog)).tag).toBe(hash(data));
  expect(readFileSync(join(api.folder, catalog)).equals(data)).toBe(true);
}));

test("a known corrupt phone recording block is distinct from a catalog conflict or an unowned file", () => run(async api => {
  await api.on();
  for (const name of [pcm, catalog]) {
    const data = randomBytes(98);
    await api.send(await api.stage(name, data));
    writeFileSync(join(api.folder, name), randomBytes(data.length));
    await expect(api.read(name)).rejects.toMatchObject({ status: name === pcm ? 422 : 409 });
    await expect(api.read(name, false)).rejects.toMatchObject({ status: 409 });
  }
  const stranger = pcm.slice(0, -64) + hash(randomBytes(32));
  writeFileSync(join(api.folder, stranger), randomBytes(98));
  await expect(api.read(stranger)).rejects.toMatchObject({ status: 409 });
}));
