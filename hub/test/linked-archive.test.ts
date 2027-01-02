import { expect, test } from "bun:test";
import { createCipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "../../packages/record/index.ts";
import sample from "../../schema/fixtures/linked-recording-archive.json";
import { seal } from "../src/backup-envelope.ts";
import { DriveInbox } from "../src/drive-inbox.ts";
import { base32, WireError } from "../src/devices/envelope.ts";
import { recordingArchiveName, recordingFile, recordingSecret } from "../src/linked-archive.ts";
import { linkedBackup } from "../src/linked-backup.ts";
import type { AudioReceipt } from "../src/linked-audio-proof.ts";
import type { Message } from "../src/linked-upload.ts";

const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const ok = (body: Message) => ({ status: 200, body });
const denied = { status: 403, body: {} }, interrupted = { status: 503, body: {} };
const start = Date.parse(sample.result.archive_last);
const day = 86_400_000;

// A private, create-only receiving directory and the real linked writer. No
// system keychain, existing library, paired devices or network are involved.
function fixture(windows = false) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "linked-archive-"))), source = join(folder, "recorder");
  const device = windows ? "win-abcde234" : "mac-abcde234", generation = 3;
  const key = randomBytes(32), pk = randomBytes(32), hub_id = base32(createHash("sha256").update(pk).digest().subarray(0, 16));
  const remote = { hub_id, hub_pk: pk.toString("base64url"), dir: "remote-" + hub_id };
  const route = join(source, remote.dir), active = join(route, "audio-generation-" + generation);
  const root = windows ? active : join(active, "audio");
  const target = join(folder, "Tacit Backups", "Devices", "Computer-" + sample.enable.slot.slice(0, 8) + ".archive");
  const profile = join(source, "linked-audio-backup.json"), receipts = join(source, "linked-audio-receipts");
  const rolling = join(target, "..", recordingFile(sample.enable.slot));
  mkdirSync(route, { recursive: true });
  mkdirSync(target, { recursive: true });
  const bind = (n: number) => writeFileSync(join(source, "hub-binding.json"),
    JSON.stringify({ version: 1, target: "remote", generation: n, phase: "committed", remote }), { mode: 0o600 });
  const role = (role: string) => writeFileSync(join(route, "collector-link.json"),
    JSON.stringify({ ...remote, mode: "remote", role, device_id: device }), { mode: 0o600 });
  bind(generation);
  role("admin");
  const proofs: AudioReceipt[] = [];
  const encrypt = (data: Buffer, aad = "") => {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(aad));
    return Buffer.concat([iv, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  };
  function add(mode: "done" | "cut" | "pending" | "alien" | "old" | "missing" | "removing" | "withdrawn" = "done") {
    const id = ulid(), record = windows ? id : ulid(), date = "2026-12-25";
    const base = mode === "old" ? join(route, "audio-generation-2", windows ? "" : "audio") : root;
    const dir = join(base, date, id), times = { t_start: date + "T08:45:00+08:00", t_end: date + "T08:47:00+08:00" };
    mkdirSync(dir, { recursive: true });
    const row = { id, root: record, start: Date.parse(times.t_start), end: Date.parse(times.t_end) };
    const meta = { ...times, id, status: mode === "pending" ? "open" : "done", removing_original_audio: mode === "removing",
      transcript_device: mode === "alien" ? "win-aaaaaaaa" : device, saved_transcript_id: mode === "alien" ? ulid() : record,
      segments: ["mic", "sys"].map(track => ({ ...times, track, file: track + "-0001.enc" })) };
    writeFileSync(join(dir, "meta.json"), Buffer.concat([Buffer.from("RAAE1"), encrypt(Buffer.from(JSON.stringify(meta)), "meta.json")]));
    const clips = meta.segments.map(({ file }, i) => {
      const bytes = Buffer.concat([windows ? Buffer.from("fLaC") : Buffer.from([255, 241]), randomBytes(i ? 123 : 530_000)]);
      if (!i || mode !== "missing") writeFileSync(join(dir, file), encrypt(bytes));
      return bytes;
    });
    if (mode === "cut") writeFileSync(join(dir, ".cut-fence"), "");
    if (mode !== "withdrawn") proofs.push(row);
    return { id, row, clips, dir };
  }

  const calls: Message[] = [];
  const peer: {
    archive?: boolean; available: boolean; slot: string; now: number;
    before?: (request: Message) => ReturnType<typeof ok> | undefined;
    after?: (request: Message, reply: ReturnType<typeof ok>) => ReturnType<typeof ok> | undefined;
  } = { available: true, slot: sample.enable.slot, now: start };
  let proof: string | undefined;
  let tx: { upload: string; name?: string; data: Buffer; bytes?: unknown; sha256?: unknown } | undefined;
  function receive(req: Message) {
    const { action, name, revision } = req;
    const { slot, available, archive } = peer;
    if (action === "status") return ok({ available, slot, file: recordingFile(slot), archive,
      archive_session: archive ? sample.enable.archive_session : undefined });
    if (!available || req.slot !== slot) return denied;
    if (action === "proof") {
      proof = sha(JSON.stringify(proofs));
      return ok({ revision: proof, allowed: [...proofs] });
    }
    const permanent = String(action).startsWith("archive-");
    if (permanent && !archive) return denied;
    if (action === "archive-abort" || action === "abort") { tx = undefined; return ok({ ok: true }); }
    if (!proof || proof !== sha(JSON.stringify(proofs))) return { status: 409, body: {} };
    if (action === "chunk" || action === "archive-chunk") {
      if (!tx || tx.upload !== req.upload || tx.data.length !== req.offset || permanent !== !!tx.name) return denied;
      tx.data = Buffer.concat([tx.data, Buffer.from(String(req.data), "base64url")]);
      return ok({ next: tx.data.length });
    }
    if (revision !== proof) return denied;
    if (action === "archive-read" || action === "archive-begin") {
      if (typeof name !== "string" || !/^[a-f0-9]{64}\.tacit-backup$/.test(name)) return denied;
      const path = join(target, name);
      if (action === "archive-read") {
        if (req.head !== true) return denied;
        if (!existsSync(path)) return ok({ found: false });
        const bytes = readFileSync(path);
        return ok({ found: true, bytes: bytes.length, tag: sha(bytes) });
      }
      if (req.create !== true || existsSync(path)) return { status: 409, body: {} };
    }
    if (action === "archive-begin" || action === "begin") {
      tx = { upload: randomUUID(), name: name as string | undefined, data: Buffer.alloc(0), bytes: req.bytes, sha256: req.sha256 };
      return ok({ upload: tx.upload, chunk_bytes: 524288 });
    }
    if (!tx || req.upload !== tx.upload || req.bytes !== tx.data.length || req.sha256 !== sha(tx.data)) return denied;
    if (action === "archive-finish" && tx.name && req.bytes === tx.bytes && req.sha256 === tx.sha256) {
      writeFileSync(join(target, tx.name), tx.data, { flag: "wx" });
      tx = undefined;
      return ok({ bytes: req.bytes, tag: req.sha256 });
    }
    if (action !== "finish" || tx.name) return denied;
    writeFileSync(rolling, tx.data);
    tx = undefined;
    proof = undefined;
    return ok({ slot, file: recordingFile(slot), bytes: req.bytes, sha256: req.sha256, recordings: req.recordings,
      pending: req.pending, last: new Date(peer.now).toISOString() });
  }
  const call = (action: string, slot?: string, n = generation) => linkedBackup(source,
    { generation: n, hub_id, device_id: device, action, slot,
      archive_session: action === "archive-enable" ? sample.enable.archive_session : undefined }, async request => {
      calls.push(request);
      const response = peer.before?.(request) ?? receive(request);
      return peer.after?.(request, response) ?? response;
    }, { windows, audioKey: () => Buffer.from(key) }, peer.now);
  const enable = async () => {
    const first = await call("prepare", peer.slot);
    if (!first.secret) throw Error("missing recording key");
    const result = await call("enable", peer.slot);
    expect(result.enabled).toBe(true);
    expect(!result.archive_enabled).toBe(true);
    return first.secret;
  };
  const actions = () => calls.map(row => row.action);
  const reset = () => { calls.length = 0; peer.before = peer.after = undefined; };
  return { folder, source, profile, target, rolling, receipts, key, peer, add, call, bind, role, proofs, enable,
    identity: { generation, hub_id, device_id: device },
    actions, reset, calls, close: () => rmSync(folder, { recursive: true, force: true }) };
}

async function restore(folder: string, path: string, key: string, clips: Buffer[], windows: boolean) {
  const fresh = join(folder, "new-computer"), output = join(folder, "export");
  mkdirSync(fresh, { recursive: true });
  mkdirSync(output, { recursive: true });
  const cli = async (command: string, args: string[] = [], secret = key, reject = false) => {
    const processHandle = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/cli.ts"),
      "backup", command, "--data-dir", fresh, "--bundle", path, "--point", "recordings", "--key-stdin", "--format", "database", ...args],
      { stdin: Buffer.from(secret), stderr: "pipe", stdout: "pipe", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
        RA_SECRET_BACKEND: "sealed-file", RA_HUB_MODE: "mac", RA_DATA_DIR: fresh } });
    const [code, out, err] = await Promise.all([processHandle.exited, new Response(processHandle.stdout).text(),
      new Response(processHandle.stderr).text()]);
    expect((out + err).includes(secret)).toBe(false);
    if (reject) { expect(code).not.toBe(0); return; }
    expect(code).toBe(0);
    return JSON.parse(out);
  };
  await cli("verify-recovery", [], recordingSecret(), true);
  expect(await cli("verify-recovery")).toMatchObject({ recordings_only: true, media_check: "verified", media: { recordings: 1 } });
  const choices = await cli("recordings");
  expect(choices).toHaveLength(1);
  expect(choices[0]).toMatchObject({ day: "2026-12-25", time: "08:45:00" });
  const result = await cli("export-media", ["--recording", choices[0].token, "--output", output]);
  for (const [index, track] of ["mic", "sys"].entries()) {
    expect(readFileSync(join(result.folder, track + "-0001." + (windows ? "flac" : "aac"))).equals(clips[index]!)).toBe(true);
  }
  expect(existsSync(join(fresh, "history.db"))).toBe(false);
  const damaged = readFileSync(path);
  damaged[3] ^= 1;
  writeFileSync(path, damaged);
  await cli("verify-recovery", [], key, true);
  await cli("export-media", ["--recording", choices[0].token, "--output", output], key, true);
  expect(readdirSync(output)).toHaveLength(1);
}

for (const windows of [false, true]) test((windows ? "Windows" : "Mac") + " joins separately, sends only new sessions and restores with its existing key", async () => {
  const f = fixture(windows);
  try {
    const first = f.add();
    for (const mode of ["pending", "alien", "old", "missing", "cut", "removing", "withdrawn"] as const) f.add(mode);
    const key = await f.enable();
    expect((await f.call("archive-enable", f.peer.slot)).issue).toBe("changed");
    f.peer.archive = true;
    expect((await f.call("status")).archive_available).toBe(true);
    expect((await f.call("archive-enable", randomUUID())).issue).toBe("changed");
    expect(readdirSync(f.target)).toHaveLength(0);
    const original = readFileSync(f.rolling);
    f.reset();
    const enabled = await f.call(sample.enable.action, sample.enable.slot);
    expect(enabled).toMatchObject({ ...sample.result, archive_count: 1 });
    expect(f.actions()).not.toContain("begin");
    expect(f.actions().filter(a => a === "archive-chunk")).toHaveLength(2);
    const name = recordingArchiveName(key, f.peer.slot, first.row), single = join(f.target, name);
    expect(readdirSync(f.target)).toEqual([name]);
    expect(readFileSync(f.rolling).equals(original)).toBe(true);
    const encrypted = readFileSync(single);
    for (const raw of [first.id, key, first.clips[0]!.subarray(0, 100)]) expect(encrypted.includes(raw)).toBe(false);
    expect(JSON.stringify(f.calls).includes(key)).toBe(false);
    expect(JSON.stringify(f.calls).includes(first.id)).toBe(false);
    expect(f.actions().every(a => ["status", "proof", ...sample.operations.direct].includes(String(a)))).toBe(true);
    const [receipt] = readdirSync(f.receipts);
    const receiptBytes = readFileSync(join(f.receipts, receipt!));
    for (const raw of [key, first.id, name, sha(encrypted)]) {
      expect(receiptBytes.includes(raw) || readFileSync(f.profile).includes(raw)).toBe(false);
    }
    f.reset();
    await f.call("scheduled");
    expect(f.actions()).toEqual(["status", "proof", "status"]);
    f.reset();
    const second = f.add();
    await f.call("scheduled");
    expect(f.actions().filter(a => a === "archive-begin")).toHaveLength(1);
    expect(readdirSync(f.target)).toHaveLength(2);
    expect(readFileSync(single).equals(encrypted)).toBe(true);
    expect(readFileSync(f.rolling).equals(original)).toBe(true);
    f.peer.now += day;
    f.reset();
    const third = f.add();
    await f.call("scheduled");
    expect(f.actions().filter(a => a === "proof")).toHaveLength(2);
    expect(f.actions().filter(a => a === "archive-begin")).toHaveLength(1);
    expect(f.actions()).toContain("finish");
    expect(readFileSync(f.rolling).equals(original)).toBe(false);
    expect(readFileSync(single).equals(encrypted)).toBe(true);
    expect((await f.call("prepare", f.peer.slot)).secret === key).toBe(true);
    expect((await f.call("stop")).archive_enabled).toBe(false);
    expect((await f.call("prepare", f.peer.slot)).secret === key).toBe(true);
    // A replacement computer receives one file and the original daily key.
    rmSync(f.source, { recursive: true });
    rmSync(f.rolling);
    for (const other of [second, third]) rmSync(join(f.target, recordingArchiveName(key, f.peer.slot, other.row)));
    await restore(f.folder, single, key, first.clips, windows);
  } finally { f.close(); }
}, 30_000);

test("a missing or stale archive session never grants long-term access to daily backups", async () => {
  const f = fixture();
  try {
    f.add();
    await f.enable();
    f.peer.archive = true;
    for (const value of [undefined, "not-a-session", ""]) {
      f.reset();
      f.peer.after = (req, reply) => req.action === "status"
        ? ok({ ...reply.body, archive_session: value }) : reply;
      expect((await f.call("status")).archive_available).toBe(false);
      expect((await f.call("archive-enable", f.peer.slot)).issue).toBe("changed");
      expect(f.actions()).not.toContain("proof");
    }
    f.reset();
    let seen = 0;
    f.peer.after = (req, reply) => req.action === "status" && ++seen === 2
      ? ok({ ...reply.body, archive_session: "d".repeat(64) }) : reply;
    expect((await f.call("archive-enable", f.peer.slot)).archive_issue).toBe("changed");
    expect(f.actions()).toEqual(["status", "proof", "status"]);
    expect(readdirSync(f.target)).toHaveLength(0);
    expect(existsSync(f.rolling)).toBe(true);
  } finally { f.close(); }
});

test("daily checks rotate through authorized files after local expiry and never repair over a changed file", async () => {
  const f = fixture();
  try {
    const first = f.add(), second = f.add();
    await f.enable();
    f.peer.archive = true;
    expect((await f.call("archive-enable", f.peer.slot)).archive_count).toBe(2);
    const [a, b] = readdirSync(f.target).sort();
    for (const part of [first, second]) rmSync(part.dir, { recursive: true });
    const check = async (name: string) => {
      f.peer.now += day;
      f.reset();
      const result = await f.call("scheduled");
      expect(f.calls.filter(item => item.action === "archive-read").map(item => item.name)).toEqual([name]);
      expect(f.actions()).not.toContain("archive-begin");
      return result;
    };
    expect((await check(a!)).archive_issue).toBeUndefined();
    f.reset();
    await f.call("scheduled");
    expect(f.actions()).not.toContain("archive-read");
    expect((await check(b!)).archive_issue).toBeUndefined();
    const copy = readFileSync(join(f.target, a!));
    writeFileSync(join(f.target, a!), "damaged");
    expect((await check(a!)).archive_issue).toBe("changed");
    expect(readFileSync(join(f.target, a!), "utf8")).toBe("damaged");
    f.reset();
    expect((await f.call("scheduled")).archive_issue).toBe("changed");
    expect(f.actions()).not.toContain("archive-read");
    expect((await check(b!)).archive_issue).toBe("changed");
    writeFileSync(join(f.target, a!), copy);
    expect((await check(a!)).archive_issue).toBeUndefined();
    f.proofs.length = 0;
    f.reset();
    await f.call("scheduled");
    expect(f.actions()).not.toContain("archive-read");
  } finally { f.close(); }
});

test("a rejected archived digest cannot stall rotation, hide another loss, or authorize a rewrite", async () => {
  const f = fixture();
  try {
    const originals = [f.add(), f.add(), f.add()];
    await f.enable();
    f.peer.archive = true;
    expect((await f.call("archive-enable", f.peer.slot)).archive_count).toBe(3);
    const [a, b, c] = readdirSync(f.target).sort() as [string, string, string];
    for (const part of originals) rmSync(part.dir, { recursive: true });
    // Real inboxes reject an unrecognized digest with 409 instead of
    // disclosing the digest of a file the sender did not write.
    const broken = new Set([a, b]);
    const sample = async (expected: string, action = "scheduled") => {
      if (action === "scheduled") f.peer.now += day;
      f.reset();
      f.peer.before = req => req.action === "archive-read" && broken.has(String(req.name))
        ? { status: 409, body: {} } : undefined;
      const result = await f.call(action);
      expect(f.calls.filter(item => item.action === "archive-read").map(item => item.name)).toEqual([expected]);
      expect(f.actions()).not.toContain("archive-begin");
      return result.archive_issue;
    };
    expect(await sample(a)).toBe("changed");
    expect(await sample(b)).toBe("changed");
    expect(await sample(c)).toBe("changed");
    broken.delete(a);
    expect(await sample(a, "run")).toBe("changed");
    broken.delete(b);
    expect(await sample(b, "run")).toBeUndefined();
    expect(await sample(a)).toBeUndefined();
  } finally { f.close(); }
});

test("a pre-archive daily profile stays opt-in and its original key restores a single file", async () => {
  const f = fixture();
  try {
    const first = f.add(), key = recordingSecret(), slot = f.peer.slot;
    f.peer.archive = true;
    const old = { ...f.identity, slot, key, enabled: true, last: new Date(start).toISOString(), recordings: 1 };
    writeFileSync(f.profile, JSON.stringify(seal(old, f.key.toString("hex"),
      "linked-audio-backup/v1", "linked-audio-backup.json")), { mode: 0o600 });
    const original = readFileSync(f.profile);
    const locked = await linkedBackup(f.source, { ...f.identity, action: "scheduled" },
      async request => { f.calls.push(request); return denied; }, { windows: false, audioKey: () => randomBytes(32) }, start);
    expect(locked.issue).toBe("failed");
    expect((await f.call("scheduled")).archive_enabled).toBeFalsy();
    expect((await f.call("prepare", slot)).secret === key).toBe(true);
    expect(f.calls).toHaveLength(0);
    expect(readFileSync(f.profile).equals(original)).toBe(true);
    expect((await f.call("archive-enable", slot)).archive_count).toBe(1);
    const path = join(f.target, recordingArchiveName(key, slot, first.row));
    rmSync(f.source, { recursive: true });
    await restore(f.folder, path, key, first.clips, false);
  } finally { f.close(); }
}, 30_000);

for (const stage of ["status", "chunk", "finish"] as const) {
  test("a stopped plan cannot be reinstated from a stale daily " + stage + " response", async () => {
    const f = fixture();
    try {
      f.peer.archive = true;
      f.add();
      await f.enable();
      await f.call("archive-enable", f.peer.slot);
      const before = readdirSync(f.target);
      f.add();
      f.peer.now += day;
      f.reset();
      f.peer.after = request => {
        if (request.action === stage) {
          f.peer.after = undefined;
          renameSync(f.profile, f.profile + ".stopped");
        }
        return undefined;
      };
      const report = await f.call("scheduled");
      expect(report.issue).toBe("changed");
      expect(existsSync(f.profile)).toBe(false);
      expect(f.actions().at(-1)).toBe(stage);
      expect(readdirSync(f.target)).toEqual(before);
      f.reset();
      await f.call("scheduled");
      expect(f.actions()).toHaveLength(0);
    } finally { f.close(); }
  });
}

test("both consents are required, disabling locally needs no connection and a stopped plan never opts back in", async () => {
  const f = fixture();
  try {
    f.peer.archive = true;
    f.add();
    expect((await f.call("archive-enable", f.peer.slot)).issue).toBe("changed");
    await f.call("prepare", f.peer.slot);
    expect((await f.call("archive-enable", f.peer.slot)).issue).toBe("changed");
    const key = await f.enable();
    expect(readdirSync(f.target)).toHaveLength(0);
    expect((await f.call("archive-enable")).issue).toBe("changed");
    expect((await f.call("archive-enable", f.peer.slot)).archive_enabled).toBe(true);
    f.reset();
    f.peer.before = () => interrupted;
    expect(await f.call(sample.disable.action)).toMatchObject({ enabled: true, archive_enabled: false });
    f.add();
    await f.call("scheduled");
    expect(f.actions()).toHaveLength(0);
    f.reset();
    await f.call("run");
    expect(f.actions()).not.toContain("archive-begin");
    expect((await f.call("archive-enable", f.peer.slot)).archive_count).toBe(1);
    expect(readdirSync(f.target)).toHaveLength(2);
    f.reset();
    f.peer.before = () => interrupted;
    expect(await f.call("stop")).toMatchObject({ enabled: false, archive_enabled: false });
    expect((await f.call("prepare", f.peer.slot)).secret === key).toBe(true);
    expect(f.actions()).toHaveLength(0);
    f.reset();
    f.add();
    expect((await f.call("enable", f.peer.slot)).archive_enabled).toBe(false);
    expect(readdirSync(f.target)).toHaveLength(2);
    expect(f.actions()).not.toContain("archive-begin");
  } finally { f.close(); }
});

test("a different recording generation, drive grant or role cannot inherit a schedule", async () => {
  const f = fixture(true);
  try {
    f.peer.archive = true;
    f.add();
    const key = await f.enable();
    const initial = f.peer.slot;
    await f.call("archive-enable", initial);
    f.add();
    f.reset();
    f.bind(4);
    expect((await f.call("scheduled")).issue).toBe("changed");
    expect((await f.call("scheduled", undefined, 4)).enabled).toBe(false);
    f.bind(3);
    f.role("capture");
    expect((await f.call("scheduled")).issue).toBe("changed");
    expect(f.actions()).toHaveLength(0);
    f.role("view");
    f.peer.slot = randomUUID();
    expect(await f.call("scheduled")).toMatchObject({ enabled: false, archive_enabled: false, issue: "changed" });
    expect(f.actions()).toEqual(["status"]);
    expect((await f.call("archive-enable", initial)).issue).toBe("changed");
    expect((await f.call("prepare", f.peer.slot)).secret === key).toBe(false);
    expect((await f.call("enable", f.peer.slot)).archive_enabled).toBe(false);
    expect(readdirSync(f.target)).toHaveLength(1);
  } finally { f.close(); }
});

test("main computer pauses archives, then removes the grant without deleting older files", async () => {
  const f = fixture();
  try {
    f.add();
    f.peer.archive = true;
    const key = await f.enable();
    await f.call("archive-enable", f.peer.slot);
    f.reset();
    f.add();
    f.peer.archive = undefined;
    expect(await f.call("scheduled")).toMatchObject({ enabled: true, archive_enabled: false, archive_issue: "changed" });
    expect(f.actions()).toEqual(["status"]);
    f.peer.archive = true;
    await f.call("scheduled");
    expect(f.actions()).toEqual(["status"]);
    await f.call("archive-enable", f.peer.slot);
    expect(readdirSync(f.target)).toHaveLength(2);
    f.peer.available = false;
    expect(await f.call("scheduled")).toMatchObject({ enabled: false, archive_enabled: false });
    f.reset();
    f.peer.available = true;
    await f.call("scheduled");
    expect(f.actions()).toHaveLength(0);
    expect((await f.call("prepare", f.peer.slot)).secret === key).toBe(true);
    expect(readdirSync(f.target)).toHaveLength(2);
  } finally { f.close(); }
});

for (const loss of ["before", "after", "wrong-tag", "wrong-size"] as const) {
  test("a lost or invalid finish is reconciled from local ciphertext evidence: " + loss, async () => {
    const f = fixture();
    try {
      const first = f.add();
      f.peer.archive = true;
      const key = await f.enable();
      const name = recordingArchiveName(key, f.peer.slot, first.row);
      if (loss === "before") f.peer.before = req => req.action === "archive-finish" ? interrupted : undefined;
      else f.peer.after = (req, reply) => {
        if (req.action !== "archive-finish") return;
        if (loss === "after") return interrupted;
        return ok({ ...reply.body, ...(loss === "wrong-tag" ? { tag: "0".repeat(64) } : { bytes: 1 }) });
      };
      const unknown = await f.call("archive-enable", f.peer.slot);
      expect(unknown.archive_issue).toBe(loss.startsWith("wrong") ? "failed" : "waiting");
      expect(unknown.archive_count).toBeUndefined();
      expect(f.actions()).toContain("archive-abort");
      expect(readdirSync(f.target)).toHaveLength(loss === "before" ? 0 : 1);
      f.reset();
      const recovered = await f.call("scheduled");
      expect(recovered.archive_issue).toBeUndefined();
      expect(recovered.archive_count).toBe(1);
      expect(f.actions().slice(0, 4)).toEqual(["status", "proof", "status", "archive-read"]);
      expect(f.actions().includes("archive-begin")).toBe(loss === "before");
      expect(readdirSync(f.target)).toEqual([name]);
      f.reset();
      await f.call("scheduled");
      expect(f.actions()).toEqual(["status", "proof", "status"]);
    } finally { f.close(); }
  });
}

for (const withdrawn of [false, true]) {
  test("an unacknowledged file outlives local expiry and respects withdrawal: " + withdrawn, async () => {
    const f = fixture();
    try {
      const first = f.add();
      f.peer.archive = true;
      await f.enable();
      f.peer.after = request => request.action === "archive-finish" ? interrupted : undefined;
      expect((await f.call("archive-enable", f.peer.slot)).archive_issue).toBe("waiting");
      expect(readdirSync(f.target)).toHaveLength(1);
      const pending = readdirSync(f.receipts)[0]!;
      expect(pending.endsWith(".pending")).toBe(true);
      const contents = readFileSync(join(f.receipts, pending));
      rmSync(first.dir, { recursive: true });
      if (withdrawn) f.proofs.length = 0;
      f.peer.now += day;
      f.reset();
      const result = await f.call("scheduled");
      expect(result.issue).toBe("empty");
      expect(result.archive_count).toBe(withdrawn ? undefined : 1);
      expect(f.actions().includes("archive-read")).toBe(!withdrawn);
      expect(f.actions()).not.toContain("archive-begin");
      if (!withdrawn) {
        // Recreate a crash after the final receipt fsync, before cleanup.
        writeFileSync(join(f.receipts, pending), contents);
        f.reset();
        await f.call("scheduled");
        expect(f.actions()).not.toContain("archive-begin");
        expect(f.actions()).not.toContain("archive-read");
        expect(readdirSync(f.receipts)).toHaveLength(1);
      }
    } finally { f.close(); }
  });
}

test("duplicate local or proof identities never authorize a long-term copy", async () => {
  const f = fixture();
  try {
    const first = f.add(), second = f.add();
    f.peer.archive = true;
    await f.enable();
    mkdirSync(join(first.dir, "..", "..", "2026-12-26", first.id), { recursive: true });
    f.proofs.push({ ...second.row, root: ulid() });
    f.reset();
    await f.call("archive-enable", f.peer.slot);
    expect(f.actions()).toEqual(["status", "proof", "status"]);
    expect(readdirSync(f.target)).toHaveLength(0);
  } finally { f.close(); }
});

test("a conflicting name, a tampered receipt or a manual removal cannot be accepted or overwritten", async () => {
  const f = fixture();
  try {
    const first = f.add();
    const key = await f.enable();
    f.peer.archive = true;
    const path = join(f.target, recordingArchiveName(key, f.peer.slot, first.row));
    writeFileSync(path, "other");
    f.reset();
    expect((await f.call("archive-enable", f.peer.slot)).archive_issue).toBe("changed");
    expect(readFileSync(path, "utf8")).toBe("other");
    expect(f.actions()).not.toContain("archive-begin");
    rmSync(path);
    expect((await f.call("scheduled")).archive_count).toBe(1);
    rmSync(path);
    f.reset();
    expect((await f.call("run")).archive_issue).toBe("changed");
    expect((await f.call("scheduled")).archive_issue).toBe("changed");
    expect(f.actions()).not.toContain("archive-begin");
    expect(existsSync(path)).toBe(false);
    const receipt = readdirSync(f.receipts).find(file => file.endsWith(".json"));
    expect(receipt).toBeDefined();
    writeFileSync(join(f.receipts, receipt!), JSON.stringify("tampered"));
    expect((await f.call("scheduled")).archive_issue).toBe("failed");
    expect(f.actions()).not.toContain("archive-begin");
    // One damaged receipt must not prevent later, independent sessions.
    f.add();
    const retry = await f.call("scheduled");
    expect(retry.archive_count).toBe(1);
    expect(retry.archive_issue).toBe("failed");
    expect(readdirSync(f.target)).toHaveLength(1);
  } finally { f.close(); }
});

for (const change of ["cut", "withdraw", "revoke", "generation", "profile", "disconnect"] as const) {
  test("interruption between chunks cannot publish or replay stale audio: " + change, async () => {
    const f = fixture();
    try {
      const first = f.add();
      f.peer.archive = true;
      await f.enable();
      f.reset();
      f.peer.after = req => {
        if (req.action !== "archive-chunk") return;
        if (change === "cut") writeFileSync(join(first.dir, ".cut-fence"), "");
        if (change === "withdraw") f.proofs.length = 0;
        if (change === "revoke") f.peer.available = false;
        if (change === "generation") f.bind(4);
        if (change === "profile") renameSync(f.profile, f.profile + ".stopped");
        if (change === "disconnect") return interrupted;
      };
      const stopped = await f.call("archive-enable", f.peer.slot);
      expect(stopped.issue ?? stopped.archive_issue).toBeTruthy();
      expect(f.actions()).not.toContain("archive-finish");
      expect(readdirSync(f.target)).toHaveLength(0);
      if (change === "cut" || change === "profile" || change === "generation") {
        expect(f.actions().filter(x => x === "archive-chunk")).toHaveLength(1);
      }
      if (change === "profile") expect(existsSync(f.profile)).toBe(false);
      if (change === "disconnect") f.proofs.length = 0;
      f.reset();
      await f.call("scheduled");
      expect(f.actions()).not.toContain("archive-begin");
      expect(readdirSync(f.target)).toHaveLength(0);
      expect(readdirSync(f.source).some(name => name.startsWith(".incremental-backup-owned-"))).toBe(false);
    } finally { f.close(); }
  });
}

for (const windows of [false, true]) test((windows ? "Windows" : "Mac") + " sends through the drive inbox with revocation and proof fences", async () => {
  const f = fixture(windows);
  const work = join(f.folder, "main"), path = join(f.folder, "receiver");
  mkdirSync(work);
  mkdirSync(path);
  const device = f.identity.device_id;
  const peer = { platform: windows ? "windows" : "mac", role: "view", role_revision: 1, local_only: 0 };
  let saved: unknown, epoch: string | undefined;
  const inbox = new DriveInbox({
    work, archiveKey: randomBytes(32).toString("hex"),
    target: () => ({ path, scope: "drive", archive: epoch, check: () => {} }),
    read: () => structuredClone(saved), write: (_, value) => { saved = structuredClone(value); },
  });
  const grant = (enabled: boolean) => inbox.configure(device, peer, { selection: inbox.describe(device, peer)!.selection, enabled });
  const calls: string[] = [];
  let before: ((action: string) => void) | undefined, loseAck = false;
  const transfer = async (request: Message) => {
    calls.push(String(request.action));
    before?.(String(request.action));
    const send = () => inbox.transfer(device, peer, request, Date.now(), (through = f.proofs.length) => {
      const allowed = f.proofs.slice(0, through);
      return { through, revision: sha(JSON.stringify(allowed)), allowed };
    });
    try {
      let reply = send();
      for (let n = 0; n < 3 && typeof reply === "function"; n++) { await reply(); reply = send(); }
      if (typeof reply === "function") throw Error("unfinished drive operation");
      if (loseAck && request.action === "archive-finish") return interrupted;
      return ok(reply);
    } catch (error) {
      if (error instanceof WireError) return { status: error.status, body: {} };
      throw error;
    }
  };
  try {
    grant(true);
    const { slot, file } = inbox.describe(device, peer)!.join!;
    const archive = join(path, "Devices", "Computer-" + slot.slice(0, 8) + ".archive");
    const call = (action: string, archive_session?: string) => linkedBackup(f.source,
      { ...f.identity, action, archive_session, slot: ["enable", "prepare", "archive-enable"].includes(action) ? slot : undefined },
      transfer, { audioKey: () => Buffer.from(f.key), windows });
    const first = f.add(), second = f.add();
    const key = (await call("prepare")).secret!;
    expect((await call("enable")).recordings).toBe(2);
    const original = readFileSync(join(path, "Devices", file));
    expect(existsSync(archive)).toBe(false);
    epoch = "one";
    const consent = (await call("status")).archive_session;
    expect(consent).toMatch(/^[0-9a-f]{64}$/);
    expect((await call("archive-enable", sample.enable.archive_session)).issue).toBe("changed");
    expect(await call("archive-enable", consent)).toMatchObject({ archive_enabled: true, archive_count: 2 });
    const names = [first, second].map(item => recordingArchiveName(key, slot, item.row)).sort();
    expect(readdirSync(archive).sort()).toEqual(names);
    expect(readFileSync(join(path, "Devices", file)).equals(original)).toBe(true);
    const third = f.add();
    // Drive rehydrated the daily file with the same bytes but a new
    // identity. Its conflict cannot consume the separate archive grant.
    const daily = join(path, "Devices", file);
    renameSync(daily, daily + ".original");
    writeFileSync(daily, original);
    calls.length = 0;
    loseAck = true;
    expect(await call("run")).toMatchObject({ issue: "changed", archive_issue: "waiting" });
    expect(readFileSync(daily).equals(original)).toBe(true);
    expect(calls.filter(a => a === "proof")).toHaveLength(2);
    expect(calls).toContain("archive-finish");
    rmSync(daily);
    renameSync(daily + ".original", daily);
    loseAck = false;
    calls.length = 0;
    expect((await call("scheduled")).archive_count).toBe(1);
    expect(calls).toContain("archive-read");
    expect(calls).not.toContain("archive-begin");
    const single = join(archive, recordingArchiveName(key, slot, third.row));
    const fourth = f.add();
    before = action => { if (action === "proof") epoch = "two"; };
    calls.length = 0;
    expect((await call("scheduled")).archive_issue).toBe("changed");
    expect(calls).not.toContain("archive-begin");
    before = undefined;
    expect(await call("scheduled")).toMatchObject({ archive_enabled: false, enabled: true });
    expect((await call("archive-enable", consent)).issue).toBe("changed");
    const renewed = (await call("status")).archive_session;
    // Same daily slot and unchanged proof revision. A toggle after the HEAD
    // must invalidate the snapshot before the receiver accepts any bytes.
    before = action => { if (action === "archive-begin") epoch = "three"; };
    calls.length = 0;
    expect((await call("archive-enable", renewed)).archive_issue).toBe("changed");
    expect(calls).toContain("archive-read");
    expect(calls).toContain("archive-begin");
    expect(calls).not.toContain("archive-chunk");
    expect(readdirSync(archive)).toHaveLength(3);
    before = undefined;
    const current = (await call("status")).archive_session;
    expect(current).not.toBe(renewed);
    // The main computer can withdraw a recording after the last packet.
    before = action => { if (action === "archive-finish") f.proofs.pop(); };
    expect((await call("archive-enable", current)).archive_issue).toBe("changed");
    expect(existsSync(join(archive, recordingArchiveName(key, slot, fourth.row)))).toBe(false);
    before = undefined;
    f.add();
    before = action => {
      if (action === "archive-chunk") { before = undefined; grant(false); }
    };
    calls.length = 0;
    expect((await call("scheduled")).archive_issue).toBe("changed");
    expect(calls).not.toContain("archive-finish");
    expect((await call("scheduled")).enabled).toBe(false);
    expect(readdirSync(archive)).toHaveLength(3);
    expect(readdirSync(work).some(file => file.endsWith(".part"))).toBe(false);
    inbox.stop();
    rmSync(f.source, { recursive: true });
    rmSync(work, { recursive: true });
    await restore(f.folder, single, key, third.clips, windows);
  } finally { inbox.stop(); f.close(); }
}, 30_000);

test("a conflicted pending receipt does not block checks of confirmed, expired recordings", async () => {
  const f = fixture();
  try {
    const good = f.add();
    f.peer.archive = true;
    const key = await f.enable();
    expect((await f.call("archive-enable", f.peer.slot)).archive_count).toBe(1);
    const other = f.add();
    f.proofs.reverse();
    f.peer.after = request => request.action === "archive-finish" ? interrupted : undefined;
    expect((await f.call("scheduled")).archive_issue).toBe("waiting");
    const pending = recordingArchiveName(key, f.peer.slot, other.row);
    const confirmed = recordingArchiveName(key, f.peer.slot, good.row);
    for (const row of [other, good]) rmSync(row.dir, { recursive: true });
    const conflict = readFileSync(join(f.target, pending));
    const reads: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      f.reset();
      f.peer.now += day;
      f.peer.before = req => req.action === "archive-read" && req.name === pending ? { status: 409, body: {} } : undefined;
      expect((await f.call("scheduled")).archive_issue).toBe("changed");
      reads.push(...f.calls.filter(c => c.action === "archive-read").map(c => c.name));
      expect(f.actions()).not.toContain("archive-begin");
    }
    expect(reads).toContain(confirmed);
    expect(reads).toContain(pending);
    expect(readdirSync(f.receipts).some(name => name.endsWith(".pending"))).toBe(true);
    expect(readFileSync(join(f.target, pending)).equals(conflict)).toBe(true);
    f.reset();
    expect((await f.call("run")).archive_issue).toBeUndefined();
    expect(f.actions()).not.toContain("archive-begin");
    expect(readdirSync(f.receipts).every(n => n.endsWith(".json"))).toBe(true);
  } finally { f.close(); }
});

test("expired receipts audit earlier uploads but never authorize a new local extension", async () => {
  const f = fixture();
  try {
    f.peer.archive = true;
    const saved = f.add();
    const key = await f.enable();
    expect((await f.call("archive-enable", f.peer.slot)).archive_count).toBe(1);
    const retained = f.add();
    writeFileSync(join(retained.dir, "retention.enc"), randomBytes(48));
    const expired = f.proofs.splice(0);
    const fresh = f.add();
    f.reset();
    f.peer.after = (request, reply) => request.action === "proof" ? ok({ ...reply.body, expired }) : undefined;
    expect(await f.call("run")).toMatchObject({ recordings: 1, pending: 0, archive_count: 1 });
    const name = (item: typeof saved) => recordingArchiveName(key, f.peer.slot, item.row);
    const checks = f.calls.filter(c => c.action === "archive-read").map(c => c.name);
    expect(checks).toContain(name(saved));
    expect(checks).not.toContain(name(retained));
    expect(readdirSync(f.target).sort()).toEqual([name(saved), name(fresh)].sort());
  } finally { f.close(); }
});
