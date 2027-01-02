import { test, expect, afterEach, spyOn } from "bun:test";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { closeSync, mkdtempSync, mkdirSync, openSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { openSecretStore } from "../src/secrets/index.ts";
import { seal as sealFixture } from "../src/backup-envelope.ts";
import { join } from "node:path";
import sample from "../../schema/fixtures/archive-playback.json";
import { ulid } from "../../packages/record/index.ts";
import { archivePlayback, type PlaybackArchive } from "../src/archive-playback.ts";
import * as desktop from "../src/incremental-backup.ts";
import { archiveOriginals, recoverOriginal, type OriginalSource, type Originals } from "../src/backup-originals.ts";
import { ingestLocalAudio } from "../src/record-sources.ts";
import { registerRecording } from "../src/segment-cut-registry.ts";
import { registrationSchema } from "../src/segment-cut-schema.ts";
import { absolute } from "../src/segment-cut-marks.ts";
import { HubDB } from "../src/db.ts";
import { AudioStore } from "../src/audio.ts";
import { loadConfig } from "../src/config.ts";
import { fixture } from "./helpers.ts";

const pending: Array<() => void> = [];
afterEach(() => { for (const close of pending.splice(0)) close(); });

function recording(windows: boolean, track = "mic", fractional = false) {
  const stamp = (time: string) => fractional ? time.replace("Z", ".625Z") : time;
  // In the partial first second the displayed 00 must still match 625 + 250 ms.
  const first = fractional ? 4000 : sample.first;
  const dir = mkdtempSync(join(tmpdir(), "archive-playback-history-")), file = join(dir, "history.db");
  const config = loadConfig({ RA_DATA_DIR: dir, RA_DB_KEY: randomBytes(32).toString("hex"), RA_PORT: "0" });
  const db = new HubDB(file, config.dbKey);
  pending.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const key = randomBytes(32), store = "fixture";
  const origin = ulid(), device = windows ? "win-abcdefgh" : "mac";
  const record = fixture({ source: windows ? "windows.audio" : "mac.audio", device, source_ref: origin,
    id: windows ? origin : ulid(), t_start: stamp(sample.start), t_end: sample.end, kind: "span", capture: { method: "asr" }, body: sample.body });
  const { id, t_start, t_end } = record;
  expect(ingestLocalAudio(db, device, () => db.ingest([record])).accepted).toBe(1);
  const sql = db.db;
  sql.exec(registrationSchema);
  const epoch = Number(absolute(t_start));
  function seal(data: Buffer, aad: string) {
    const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce);
    cipher.setAAD(Buffer.from(aad));
    return Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  }
  const root = join(dir, "audio", t_start.slice(0, 10), origin);
  mkdirSync(root, { recursive: true });
  const name = track + "-0001.enc";
  const data = Buffer.concat([windows ? Buffer.from("fLaC") : Buffer.from([255, 241]), randomBytes(256)]);
  const block = seal(data, "");
  writeFileSync(join(root, name), block);
  const lines = [{ file: name, frames: [first, sample.limit], index: sample.line }];
  const evidence = { body_digest: [...createHash("sha256").update(sample.body).digest()], device, lines, origin };
  const tag = createHash("sha256").update(block).digest("base64url");
  const segment = { dbfs: -30.25, file: name, sample_start_us: epoch, t_end: stamp(t_end!), t_start, track };
  const manifest = createHash("sha256").update(JSON.stringify([origin, t_start, t_end, 0,
    [[segment, tag, sample.frames]], evidence])).digest("base64url");
  writeFileSync(join(root, ".cut-lines"), windows
    ? Buffer.concat([Buffer.from("RAAE1"), seal(Buffer.from(JSON.stringify(evidence)), ".cut-lines")])
    : seal(Buffer.from(JSON.stringify(lines)), "tacit/audio-cut/1/" + origin + "/locators/" + id));
  registerRecording(db, "local", { capability: "audio_cut_v1", root: id, origin, generation: 0,
    manifest, start: String(epoch), span: [0, 2_000_000],
    lines: [{ line: sample.line, span: [first * 1e6 / sample.sample_rate, sample.to_us] }],
    tracks: [{ id: track + "-0", anchors: [[0, 0], [2_000_000, sample.frames]] }] });
  const meta = { id: origin, t_start, t_end, status: "done", saved_transcript_id: id, transcript_device: device,
    segments: [segment] };
  function save(object: unknown) {
    writeFileSync(join(root, "meta.json"), Buffer.concat([Buffer.from("RAAE1"), seal(Buffer.from(JSON.stringify(object)), "meta.json")]));
  }
  save(meta);
  if (!windows) {
    const proof = { configuration: "aac-lc-adts/16000/1/32000/test", input: sample.frames, startUs: epoch, endUs: epoch + 2e6, leading: 2112, trailing: 704, decoded: 34816,
      ciphertext: createHash("sha256").update(block).digest("base64") };
    writeFileSync(join(root, name + ".timing"), seal(Buffer.from(JSON.stringify(proof)), "tacit/audio-cut/1/" + origin + "/timing/" + name));
  }
  const index: Originals = { version: 1, files: [], counts: { pending: 0, recordings: 0, frames: 0 } };
  // Publish while the fixture is in retention, then let the ordinary
  // deadline pass. The archive selector is supplied by the desktop core.
  const archiveInput: (dir: string, file: string, key: string, store: string, index: Originals, scope: "audio",
    source: OriginalSource, allow: () => boolean) => ReturnType<typeof archiveOriginals> = archiveOriginals;
  function publish() {
    sql.prepare("INSERT OR REPLACE INTO audio_settings VALUES('retention_days','0')").run();
    try {
      return Array.from(archiveInput(dir, file, config.dbKey, store, index, "audio",
        { windows, audioKey: () => Buffer.from(key) }, () => true));
    } finally { sql.prepare("DELETE FROM audio_settings WHERE k='retention_days'").run(); }
  }
  const saved = publish();
  function republish() {
    index.files = [];
    saved.splice(0, saved.length, ...publish());
  }
  expect(saved).toHaveLength(2);
  const reads: Buffer[] = [];
  const flags = { activation: "internal-target-id", receipt: true, loads: 0, offline: false, afterRead: () => {} };
  const archive: PlaybackArchive = {
    desktopArchiveActivation: () => flags.activation || undefined,
    localArchivedOrigins: (_dir, ids) => flags.receipt && ids.includes(origin) ? [origin] : [],
    async withArchivedAudio(folder, which, use) {
      expect([folder, which]).toEqual([dir, origin]); flags.loads++;
      if (flags.offline) throw new Error("offline");
      const result = await use({ files: index.files, async read(item) {
        const plain = recoverOriginal(item, saved.find(e => item.hash === e.item.hash)!.bytes, config.dbKey, store);
        reads.push(plain);
        return plain;
      } });
      flags.afterRead();
      return result;
    },
  };
  const auth = { generation: 0, token: config.token, devices: [device] };
  const records = [{ id, revision: id }];
  const run = (body: object) => archivePlayback(dir, { ...auth, ...body }, archive, windows, () => config.dbKey, () => Buffer.from(key));
  const inspect = async () => JSON.parse((await run({ records })).toString());
  const select = async () => { const offers = await inspect(); expect(offers).toHaveLength(1); return offers[0]; };
  const setting = (key: string, value: unknown) =>
    sql.prepare("INSERT OR REPLACE INTO audio_settings VALUES(?,?)").run(key, JSON.stringify(value));
  return { id, origin, dir, db, device, setting, sql, data, flags, root, reads, records, run, inspect, select, saved,
    source: { windows, audioKey: () => Buffer.from(key) },
    meta, save, name, auth, config, republish, replaceAudio() {
      writeFileSync(join(root, name), seal(Buffer.concat([data.subarray(0, -1), Buffer.from([data.at(-1)! ^ 1])]), ""));
    } };
}

for (const windows of [false, true]) {
  test((windows ? "Windows" : "Mac") + " the actual backup publishes playback access only after consent and keeps it after local expiry", async () => {
    const f = recording(windows);
    const folder = mkdtempSync(join(tmpdir(), "archive-playback-drive-"));
    const env = { RA_DATA_DIR: f.dir, RA_SECRET_BACKEND: "sealed-file", RA_MASTER_KEY: randomBytes(32).toString("hex"),
      RA_HUB_MODE: "mac" };
    const prior = new Map([...Object.keys(env), "RA_MASTER_KEY_FILE"].map(k => [k, process.env[k]]));
    const command = async (action: string, plan?: string) => {
      const out = spyOn(console, "log").mockImplementation(() => {});
      try {
        await desktop.runIncrementalBackupCLI(["archive-" + action, "--data-dir", f.dir, ...(plan ? ["--plan", plan] : [])]);
        expect(out).toHaveBeenCalledTimes(1);
        return JSON.parse(String(out.mock.calls[0]![0]));
      } finally { out.mockRestore(); }
    };
    const run = (body: object) => archivePlayback(f.dir, { ...f.auth, ...body }, desktop, windows, undefined, f.source.audioKey);
    const selections = async () => JSON.parse((await run({ records: f.records })).toString());
    try {
      delete process.env.RA_MASTER_KEY_FILE;
      Object.assign(process.env, env);
      openSecretStore({ dataDir: f.dir, env }).create("db-key", f.config.dbKey);
      f.setting("retention_days", 0);
      const configured = desktop.saveIncrementalBackup(f.dir, folder, false, new Date(), "include", f.source, true)!;
      expect(configured.error).toBeUndefined();
      const offer = await command("status");
      expect(offer).toMatchObject({ eligible: true, enabled: false });
      expect(await selections()).toEqual([]);
      await command("enable", offer.plan);
      expect(await selections()).toEqual([]);
      const first = desktop.saveIncrementalBackup(f.dir, undefined, true, new Date(), undefined, f.source)!;
      expect(first.error).toBeUndefined();
      expect(await command("status")).toMatchObject({ enabled: true, recordings: 1 });
      rmSync(f.root, { recursive: true });
      f.setting("retention_days", 7);
      const next = desktop.saveIncrementalBackup(f.dir, undefined, false, new Date(), undefined, f.source)!;
      expect(next.error).toBeUndefined();
      const choices = await selections();
      expect(choices).toHaveLength(1);
      const selection = choices[0];
      const policy = new AudioStore(f.db);
      for (const retention_days of [365, 0]) {
        policy.updateSettings({ retention_days });
        expect(await selections()).toEqual(choices);
      }
      const result = await run({ selection });
      const split = result.indexOf(10);
      expect(JSON.parse(result.subarray(0, split).toString())).toMatchObject({ grant: selection.grant,
        codec: windows ? "flac" : "aac", first: sample.first, limit: sample.limit });
      expect(result.subarray(split + 1).equals(f.data)).toBe(true);
      result.fill(0);
      const state = await command("status");
      expect(state.recordings).toBe(1);
      expect((await command("disable", state.plan)).enabled).toBe(false);
      expect(await selections()).toEqual([]);
      await expect(run({ selection })).rejects.toThrow();
    } finally {
      for (const [name, value] of prior) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(folder, { recursive: true, force: true });
    }
  }, 30_000);

  test((windows ? "Windows" : "Mac") + " last syllable across a whole-second close uses the registered end", async () => {
    const f = recording(windows, "mic", true);
    const selection = await f.select();
    const data = await f.run({ selection });
    expect(JSON.parse(data.subarray(0, data.indexOf(10)).toString())).toMatchObject({
      first: 4000, limit: sample.limit, count: sample.frames,
    });
    data.fill(0);
    f.sql.prepare("UPDATE cut_roots SET end_us=end_us+1 WHERE root=?").run(f.id);
    await expect(f.inspect()).rejects.toThrow("playback_unavailable");
  });

  test((windows ? "Windows" : "Mac") + " registered local capture gives the native host one verified block and only the requested frames", async () => {
    const f = recording(windows);
    const selection = await f.select();
    expect(selection).toEqual({ ...f.records[0], line: sample.line, grant: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(f.flags.loads).toBe(0);
    const result = await f.run({ selection });
    const offset = result.indexOf(10);
    expect(JSON.parse(result.subarray(0, offset).toString())).toEqual({ codec: windows ? "flac" : "aac", count: sample.frames,
      bytes: f.data.length, first: sample.first, limit: sample.limit, grant: selection.grant });
    expect(result.subarray(offset + 1)).toEqual(f.data);
    expect(f.reads).toHaveLength(2);
    expect(f.reads.every(b => b.every(v => !v))).toBe(true);
    result.fill(0);
  }, 30_000);
}

for (const windows of [false, true]) {
  test((windows ? "Windows" : "Mac") + " extending retention does not open missing files before expiry or revive purged history", async () => {
    const f = recording(windows);
    const policy = new AudioStore(f.db);
    f.setting("retention_days", 365);
    const now = spyOn(Date, "now").mockReturnValue(Date.parse(sample.end) + 10 * 86_400_000);
    try { policy.updateSettings({ retention_days: 0 }); }
    finally { now.mockRestore(); }
    rmSync(f.root, { recursive: true });
    expect(await f.inspect()).toEqual([]);
    policy.updateSettings({ retention_days: 1 });
    expect(await f.inspect()).toHaveLength(1);
    policy.updateSettings({ retention_days: 0 });
    const selection = await f.select();
    policy.purge();
    expect(await f.inspect()).toEqual([]);
    await expect(f.run({ selection })).rejects.toThrow();
  });

  test((windows ? "Windows" : "Mac") + " freeing space, interruption and a durable purge acknowledgement remain different", async () => {
    const f = recording(windows);
    f.setting("retention_days", 0);
    expect(await f.inspect()).toEqual([]); // unexpired local audio wins
    f.save({ ...f.meta, removing_original_audio: true });
    expect(await f.inspect()).toEqual([]); // worker fenced, last unlink failed
    f.setting("retention_days", 7);
    expect(await f.inspect()).toEqual([]); // interruption even at the normal deadline
    f.setting("retention_days", 0);
    unlinkSync(join(f.root, f.name));
    const selection = await f.select();
    const before = readdirSync(f.root);
    const packet = await f.run({ selection });
    expect(packet.subarray(packet.indexOf(10) + 1)).toEqual(f.data);
    packet.fill(0);
    expect(readdirSync(f.root)).toEqual(before);
    for (const name of before) unlinkSync(join(f.root, name));
    expect(await f.inspect()).toEqual([selection]); // empty directory left by a successful cleanup
    writeFileSync(join(f.root, ".cut-fence"), "");
    expect(await f.inspect()).toEqual([]);
    unlinkSync(join(f.root, ".cut-fence"));
    f.setting("purge_before", sample.end);
    f.setting("purged:" + f.device, sample.end);
    expect(await f.inspect()).toEqual([]);
    await expect(f.run({ selection })).rejects.toThrow();
    expect(f.flags.loads).toBe(1);
    expect(readdirSync(f.root)).toEqual([]);
  }, 30_000);
}

test("untrusted inputs cannot nominate files, times, a different line, owner, binding or a replacement archive", async () => {
  const f = recording(false), selection = await f.select();
  for (const body of [
    { selection, file: "/tmp/recording" }, { selection: { ...selection, first: 0, limit: sample.frames } },
    { selection: { ...selection, path: "../../meta.json" } }, { selection: { ...selection, line: 1 } },
    { selection: { ...selection, revision: ulid() } }, { selection, token: "0".repeat(64) },
    { selection, generation: 1 }, { selection, devices: ["other-mac"] }, { selection, records: f.records },
  ]) await expect(f.run(body)).rejects.toThrow();
  f.flags.receipt = false;
  expect(await f.inspect()).toEqual([]);
  await expect(f.run({ selection })).rejects.toThrow();
  f.flags.receipt = true;
  f.flags.activation = "";
  expect(await f.inspect()).toEqual([]);
  f.flags.activation = "reactivated-original-target";
  expect(await f.select()).not.toEqual(selection);
  await expect(f.run({ selection })).rejects.toThrow();
  expect(f.flags.loads).toBe(0);
}, 30_000);

test("offline remains retryable, changed ciphertext and lost authorization never yield a partial response", async () => {
  const f = recording(false), selection = await f.select();
  f.flags.offline = true;
  await expect(f.run({ selection })).rejects.toThrow();
  f.flags.offline = false;
  const result = await f.run({ selection });
  expect(result.subarray(result.indexOf(10) + 1)).toEqual(f.data);
  result.fill(0);
  f.saved[0]!.bytes[32] ^= 1;
  await expect(f.run({ selection })).rejects.toThrow();
  f.saved[0]!.bytes[32] ^= 1;
  f.flags.afterRead = () => { throw new Error("archive changed after read"); };
  await expect(f.run({ selection })).rejects.toThrow();
  expect(f.reads.every(b => b.every(v => !v))).toBe(true);
}, 30_000);

test("the common registration, withdrawal and cut cases are checked against live history after reading", async () => {
  for (const scenario of sample.cases) {
    const f = recording(false), selection = await f.select();
    f.flags.afterRead = () => {
      if (scenario.name === "withdrawn") f.flags.activation = "";
      if (scenario.name === "cut") f.sql.prepare("UPDATE cut_origins SET generation=1 WHERE origin=?").run(f.origin);
    };
    if (scenario.authorized) (await f.run({ selection })).fill(0);
    else {
      await expect(f.run({ selection })).rejects.toThrow();
      expect(await f.inspect()).toEqual([]);
    }
    expect(f.reads).toHaveLength(2);
    expect(f.reads.every(b => b.every(v => !v))).toBe(true);
  }
}, 30_000);

test("a deletion during the read leaves only a tombstone and invalidates the pending grant", async () => {
  const f = recording(true), selection = await f.select();
  f.flags.afterRead = () => { expect(f.db.delete(f.id)).toBe(true); };
  await expect(f.run({ selection })).rejects.toThrow();
  expect(f.sql.prepare("SELECT 1 FROM tombstones WHERE id=?").get(f.id)).toBeDefined();
  expect(f.db.stored(f.id)).toBeNull();
  expect(await f.inspect()).toEqual([]);
  expect(f.reads.every(b => b.every(v => !v))).toBe(true);
}, 30_000);

test("an unchanged grant cannot survive a private, masked, hidden, corrected, overlapping or reprocessed line", async () => {
  const f = recording(false), selection = await f.select();
  const change = (field: string, value: string) => f.sql.prepare(`UPDATE records SET ${field}=? WHERE id=?`).run(value, f.id);
  change("sensitivity", "private");
  expect(await f.inspect()).toEqual([]);
  change("sensitivity", "normal");
  for (const body of [sample.body + " [已脱敏:口令]", sample.body + " [REDACTED]", sample.body.replace("10:00:00", "10:00:01")]) {
    change("body", body);
    expect(await f.inspect()).toEqual([]);
  }
  change("body", sample.body);
  f.sql.prepare("INSERT INTO conversation_lines VALUES(?,?,NULL,1)").run(f.origin, "10:00:00");
  expect(await f.inspect()).toEqual([]);
  f.sql.prepare("DELETE FROM conversation_lines WHERE conversation_ref=?").run(f.origin);
  f.sql.prepare("INSERT INTO conversation_relisten VALUES(?,?,?,'[]')").run(f.id, f.id, "batch");
  expect(await f.inspect()).toEqual([]);
  f.sql.prepare("DELETE FROM conversation_relisten WHERE record_id=?").run(f.id);
  const tracks = (ids: string[]) => f.sql.prepare("UPDATE cut_tracks SET tracks=? WHERE root=?")
    .run(JSON.stringify(ids.map(id => ({ id, anchors: [[0, 0], [2_000_000, sample.frames]] }))), f.id);
  tracks(["mic-0", "sys-1"]);
  expect(await f.inspect()).toEqual([]);
  tracks(["mic-0"]);
  expect(await f.inspect()).toEqual([selection]);
  f.flags.afterRead = () => {
    const correction = fixture({ source: "manual.correction", corrects: f.id, capture: { method: "manual" },
      sensitivity: "private", body: "只保留我能看到的新文字。", t_start: sample.end });
    expect(f.db.ingest([correction]).accepted).toBe(1);
  };
  await expect(f.run({ selection })).rejects.toThrow();
  expect(await f.inspect()).toEqual([]);
  expect(f.flags.loads).toBe(1);
}, 30_000);

test("system sound outside a proved meeting, an active cut, and local keep decisions all veto playback", async () => {
  const f = recording(true, "sys"), selection = await f.select();
  await expect(f.run({ selection })).rejects.toThrow();
  expect(f.reads).toHaveLength(1); // meeting permission was checked before any FLAC bytes
  writeFileSync(join(f.root, "retention.enc"), randomBytes(64));
  expect(await f.inspect()).toEqual([]);
  unlinkSync(join(f.root, "retention.enc"));
  f.sql.prepare("INSERT INTO cut_locks VALUES(?,?,?)").run(f.device, f.origin, "cut");
  expect(await f.inspect()).toEqual([]);
  await expect(f.run({ selection })).rejects.toThrow();
  expect(f.flags.loads).toBe(1);
}, 30_000);

test("re-encrypted equal-length audio cannot be substituted under an earlier registration on either desktop", async () => {
  for (const windows of [false, true]) {
    const f = recording(windows), selection = await f.select();
    f.replaceAudio();
    f.republish();
    await expect(f.run({ selection })).rejects.toThrow();
    expect(f.reads).toHaveLength(1);
    expect(f.reads[0]!.every(v => !v)).toBe(true);
  }
}, 30_000);

test("switching plans during a read or losing the local installation receipt invalidates that read", async () => {
  const f = recording(true), selection = await f.select();
  f.flags.afterRead = () => { f.flags.activation = "another-plan"; };
  await expect(f.run({ selection })).rejects.toThrow();
  expect(f.reads.every(b => b.every(v => !v))).toBe(true);
  const next = await f.select();
  expect(next).not.toEqual(selection);
  f.flags.afterRead = () => { f.sql.prepare("DELETE FROM local_audio_capture WHERE record_id=?").run(f.id); };
  await expect(f.run({ selection: next })).rejects.toThrow();
  expect(await f.inspect()).toEqual([]);
}, 30_000);

test.skipIf(!["win32", "darwin"].includes(process.platform))("native pipe sends only the selected encrypted fixture's response and refuses redirection", () => {
  const f = recording(process.platform === "win32");
  for (const name of readdirSync(f.root)) unlinkSync(join(f.root, name));
  const keys = mkdtempSync(join(tmpdir(), "archive-playback-keys-"));
  pending.push(() => rmSync(keys, { recursive: true, force: true }));
  const file = join(keys, "master");
  writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600 });
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SYSTEMROOT: process.env.SYSTEMROOT,
    RA_SECRET_BACKEND: "sealed-file", RA_MASTER_KEY_FILE: file, RA_DATA_DIR: f.dir, RA_HUB_MODE: "mac" };
  openSecretStore({ dataDir: f.dir, env }).create("db-key", f.config.dbKey);
  const sealed = sealFixture(f.saved.map(({ item, bytes }) => ({ item, bytes: bytes.toString("base64") })),
    f.config.dbKey, "test", "archive");
  writeFileSync(join(f.dir, "blocks.enc"), sealed, { mode: 0o600 });
  // This process mocks only the remote store. It uses real stdin, stdout,
  // local binding, sealed key, SQLCipher database, media index and decoder.
  const script = `
    import { mock } from "bun:test";
    import { readFileSync } from "node:fs";
    import { join } from "node:path";
    import { unseal } from "./hub/src/backup-envelope.ts";
    import { readSecretFile } from "./hub/src/backup.ts";
    import { recoverOriginal } from "./hub/src/backup-originals.ts";
    mock.module("./hub/src/incremental-backup.ts", () => ({
      desktopArchiveActivation: () => "fixture",
      localArchivedOrigins: (_, ids) => ids,
      async withArchivedAudio(dir, origin, use) {
        const key = readSecretFile(dir);
        const saved = unseal(readFileSync(join(dir, "blocks.enc"), "utf8"), key, "test", "archive");
        return use({ files: saved.map(s => s.item), read: async item => recoverOriginal(item,
          Buffer.from(saved.find(s => s.item === item).bytes, "base64"), key, "fixture") });
      },
    }));
    const { runArchivePlaybackCLI } = await import("./hub/src/archive-playback.ts");
    await runArchivePlaybackCLI(["--data-dir", process.env.RA_DATA_DIR]);
  `;
  const run = (args: object, out?: number) => spawnSync(process.execPath, ["--no-install", "-e", script], {
    cwd: new URL("../../", import.meta.url), env, timeout: 15_000,
    input: JSON.stringify({ ...f.auth, ...args }), stdio: ["pipe", out ?? "pipe", "pipe"],
  });
  const lookup = run({ records: f.records });
  expect(lookup.status).toBe(0);
  expect(lookup.stderr.length).toBe(0);
  const [selection] = JSON.parse(lookup.stdout.toString());
  const reply = run({ selection });
  expect(reply.status).toBe(0);
  expect(reply.stderr.length).toBe(0);
  expect(reply.stdout.subarray(reply.stdout.indexOf(10) + 1)).toEqual(f.data);
  const refused = run({ selection, token: "0".repeat(64) });
  expect(refused.status).not.toBe(0);
  expect(refused.stdout.length + refused.stderr.length).toBe(0);
  const empty = join(keys, "empty");
  const fd = openSync(empty, "wx", 0o600);
  try { expect(run({ selection }, fd).status).not.toBe(0); }
  finally { closeSync(fd); }
  expect(statSync(empty).size).toBe(0);
}, 20_000);
