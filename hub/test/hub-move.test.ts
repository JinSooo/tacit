import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "./helpers.ts";
import { HubDB } from "../src/db.ts";
import { identityFromRaw } from "../src/devices/envelope.ts";
import { sealedFileStore } from "../src/secrets/index.ts";
import { moveHub } from "../src/hub-move.ts";
import { mac } from "../src/segment-cut-marks.ts";

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "tacit-move-"));
  const source = join(root, "old"), target = join(root, "new"), bundle = join(root, "transfer"), keyFile = join(root, "transfer-key");
  const old = join(source, "history.db"), incoming = join(target, "history.db");
  mkdirSync(source);
  const sk = randomBytes(32), dk = randomBytes(32);
  const a = sealedFileStore({ dataDir: source }, sk), b = sealedFileStore({ dataDir: target }, dk);
  const key = randomBytes(32).toString("hex"), device = randomBytes(32).toString("hex");
  const hub = (await identityFromRaw(device)).hubID, cut = randomBytes(32);
  a.create("db-key", key);
  a.create("device-key", device);
  a.create("provider:synthetic", randomBytes(24).toString("hex"));
  a.create("cut-fingerprint-1", cut.toString("hex"));
  const db = new HubDB(old, key), record = fixture({ source: "manual.note", source_ref: "test-move" });
  db.ingest([record]);
  db.db.prepare("INSERT OR REPLACE INTO distill_state(k,v) VALUES('device_hub_id',?)").run(JSON.stringify(hub));
  db.db.prepare("INSERT INTO cut_keys VALUES(1,?,?)").run(hub, mac(cut, ["cut-key", hub, 1]));
  db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only) VALUES(?,?,?,?,1,1,?,?)")
    .run("win-test", "test","windows",randomBytes(32),"admin",0);
  db.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only) VALUES(?,?,?,?,1,1,?,?)")
    .run("agent-test", "test","agent",randomBytes(32),"agent",1);
  db.close();
  const run = (action: string, dir: string, otherBundle = bundle) =>
    moveHub({ action, dir, bundle: otherBundle, keyFile }, dir === source ? a : b);
  return { root, source, target, old, incoming, key, run, bundle, keyFile, a, b, record,
    done: () => rmSync(root, { recursive: true, force: true }) };
}

test("offline handoff locks the only writer, preserves device and deletion keys and refuses a second receiver", async () => {
  const { root, source, target, old, incoming, key, run, bundle, a, b, record, done } = await setup();
  try {
    const active = new HubDB(old, key);
    try { await expect(run("prepare", source)).rejects.toThrow("backup_database_in_use"); } finally { active.close(); }
    expect(await run("prepare", source)).toEqual({ phase: "prepared", records: 1 });
    expect(() => new HubDB(old, key)).toThrow("hub_move_locked");
    for (const file of ["history/history.db", "secrets.enc", "transfer.json"]) {
      const bytes = readFileSync(join(bundle, file));
      expect(bytes.includes(record.body)).toBe(false);
      expect(bytes.includes(key)).toBe(false);
    }
    expect(existsSync(join(bundle, "history/secrets.enc"))).toBe(false);
    const other = join(root, "copy"), standby = join(root, "standby");
    cpSync(bundle, other, { recursive: true });
    expect((await run("stage", target)).phase).toBe("staged");
    expect((await run("stage", target)).phase).toBe("staged");
    await run("stage", standby, other);
    expect(existsSync(incoming)).toBe(false);
    expect(b.has("db-key")).toBe(false);
    expect(() => new HubDB(incoming, key)).toThrow("hub_move_locked");
    await expect(run("activate", target)).rejects.toThrow("move_not_released");
    expect((await run("release", source)).phase).toBe("released");
    expect((await run("release", source)).phase).toBe("released");
    await expect(run("cancel", source)).rejects.toThrow("move_cannot_cancel");
    await expect(run("release", source, other)).rejects.toThrow("move_receiver_mismatch");
    await expect(run("activate", standby)).rejects.toThrow("move_not_released");
    expect((await run("activate", target)).phase).toBe("active");
    expect(() => new HubDB(old, key)).toThrow("hub_move_locked");
    for (const name of ["db-key", "device-key", "cut-fingerprint-1"]) expect(b.read(name) === a.read(name)).toBe(true);
    expect(b.has("provider:synthetic")).toBe(false);
    const db = new HubDB(incoming, key);
    try {
      expect(db.stored(record.id)?.body).toBe(record.body);
      expect(db.db.prepare("SELECT id FROM devices").all()).toEqual([{ id: "win-test" }]);
      db.ingest([fixture({ source: "manual.note", source_ref: "next" })]);
      expect(db.db.prepare("SELECT COUNT(*) FROM records").pluck().get()).toBe(2);
    } finally { db.close(); }
  } finally { done(); }
});

test("cancel before release restores old writer only, corruption or a populated destination never overwrites data", async () => {
  const { source, target, old, incoming, key, run, bundle, keyFile, done } = await setup();
  try {
    await run("prepare", source);
    mkdirSync(target);
    const original = Buffer.from("unrelated");
    writeFileSync(incoming, original);
    await expect(run("stage", target)).rejects.toThrow("move_target_not_empty");
    expect(readFileSync(incoming)).toEqual(original);
    rmSync(incoming);
    const file = join(bundle, "history/history.db"), before = readFileSync(file);
    const saved = readFileSync(keyFile);
    writeFileSync(keyFile, randomBytes(32));
    await expect(run("stage", target)).rejects.toThrow();
    writeFileSync(keyFile, saved);
    writeFileSync(file, before.subarray(0, before.length - 100));
    await expect(run("stage", target)).rejects.toThrow();
    writeFileSync(file, before);
    await run("stage", target);
    expect((await run("cancel", source)).phase).toBe("cancelled");
    const live = new HubDB(old, key);
    live.close();
    await expect(run("activate", target)).rejects.toThrow("move_not_released");
    expect(existsSync(incoming)).toBe(false);
  } finally { done(); }
});

test("a binding changed during handoff cannot retire the source or install over a new destination", async () => {
  const { source, target, incoming, run, b, done } = await setup();
  const interrupt = (dir: string) => writeFileSync(join(dir, "hub-binding.json"), "{", { mode: 0o600 });
  try {
    await run("prepare", source);
    await run("stage", target);
    interrupt(source);
    await expect(run("release", source)).rejects.toThrow();
    expect((await run("status", source)).phase).toBe("prepared");
    rmSync(join(source, "hub-binding.json"));
    await run("release", source);
    interrupt(target);
    await expect(run("activate", target)).rejects.toThrow();
    expect(existsSync(incoming)).toBe(false);
    expect(b.has("db-key")).toBe(false);
    rmSync(join(target, "hub-binding.json"));
    expect((await run("activate", target)).phase).toBe("active");
  } finally { done(); }
});

test("a truncated journal is safe but a journal with pending pages cannot release the source", async () => {
  const { source, old, run, target, done } = await setup();
  try {
    const journal = old + "-journal";
    writeFileSync(journal, "");
    await run("prepare", source);
    await run("stage", target);
    writeFileSync(journal, "pending");
    await expect(run("release", source)).rejects.toThrow("move_snapshot_changed");
    expect((await run("status", source)).phase).toBe("prepared");
    writeFileSync(journal, "");
    expect((await run("release", source)).phase).toBe("released");
  } finally { done(); }
});
