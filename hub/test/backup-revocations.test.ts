import { expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "../../packages/record/index.ts";
import { AgentReads } from "../src/agent.ts";
import { createBackup, restoreBackup, verifyBackup } from "../src/backup.ts";
import { cutBackupSuffix } from "../src/backup-cut-keys.ts";
import { ensureBackupRevocations, revocations, watchBackupRevocations } from "../src/backup-revocations.ts";
import { HubDB } from "../src/db.ts";
import { exportHistory } from "../src/history-export.ts";
import { listBackupPoints, packBackup, restoreDesktopBackup, saveIncrementalBackup } from "../src/incremental-backup.ts";
import { exportKeys } from "../src/keys.ts";
import { openSecretStore } from "../src/secrets/index.ts";
import { windowsBackupLines } from "../src/secrets/windows-backup.ts";
import { fixture } from "./helpers.ts";

const blocked = "backup_revocation_unverified";
const key = () => randomBytes(32).toString("hex");

function isolated(run: (x: ReturnType<typeof library>) => void) {
  const base = mkdtempSync(join(tmpdir(), "tacit-revocations-"));
  const master = randomBytes(32), file = join(base, "test-master");
  const env = { RA_MASTER_KEY_FILE: file, RA_SECRET_BACKEND: "sealed-file", LC_ALL: "en_US.UTF-8" };
  const prior = new Map(Object.keys(env).map(k => [k, process.env[k]]));
  const opened: HubDB[] = [];
  try {
    writeFileSync(file, master, { mode: 0o600 });
    Object.assign(process.env, env);
    run(library(base, master, opened));
  } finally {
    for (const hub of opened) if (hub.db.open) hub.close();
    for (const [k, value] of prior) {
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    }
    master.fill(0);
    rmSync(base, { recursive: true, force: true });
  }
}

function library(base: string, master: Buffer, opened: HubDB[]) {
  const folder = () => { const dir = join(base, randomUUID()); mkdirSync(dir); return dir; };
  const machine = (dir = folder(), secret = key()) => {
    const file = join(dir, "history.db"), secrets = openSecretStore({ dataDir: dir });
    secrets.write("db-key", secret);
    const open = () => {
      const db = new HubDB(file, secret);
      opened.push(db);
      return db;
    };
    return { dir, file, secret, secrets, open };
  };
  const src = machine(), db = src.open(), sql = db.db, parent = folder();
  const note = fixture({ source: "manual.note", body: "Orchid journal" });
  const screen = fixture({ body: "Violet garden lantern", t_start: new Date().toISOString() });
  const voice = fixture({ source: "mac.audio", source_ref: ulid(), body: "Cerulean compass", capture: { method: "asr" } });
  expect(db.ingest([note, screen, voice]).accepted).toBe(3);
  const excerpt = ulid(), reference = ulid();
  const add = sql.prepare("INSERT INTO saved_passages(id,record_id,version_id,note_id,start,end,excerpt) VALUES(?,?,?,?,0,6,?)");
  add.run(excerpt, screen.id, screen.id, null, "Violet");
  add.run(reference, voice.id, voice.id, note.id, null);
  const pending = (hub: HubDB) => hub.db.prepare("SELECT pending FROM saved_passages ORDER BY pending").pluck().all();
  const point = (path: string) => listBackupPoints(path)[0]!.id!;
  const restore = (path: string, id: string, secret = src.secret, liveDir?: string) => {
    const dst = machine();
    dst.open().close();
    const before = readFileSync(dst.file);
    try {
      const info = restoreDesktopBackup(path, dst.dir, id, secret, "database", { liveDir });
      return { ...dst, db: dst.open(), info };
    } catch (error) {
      expect(readFileSync(dst.file).equals(before)).toBe(true);
      expect(existsSync(join(dst.dir, ".history-restore"))).toBe(false);
      throw error;
    }
  };
  return { src, db, sql, folder, machine, parent, master, note, screen, voice, excerpt, reference, pending, point, restore };
}

test("a managed point stays usable across additions, but a withdrawn excerpt invalidates older generations even on an empty machine", () => {
  isolated(({ db, sql, parent, src, restore, point, pending, excerpt, note }) => {
    const first = saveIncrementalBackup(src.dir, parent)!;
    expect(first.error).toBeUndefined();
    const id = point(first.path);
    const sidecar = join(first.path, "tacit-revocations.enc"), old = readFileSync(sidecar);
    expect(old.includes(excerpt)).toBe(false);
    expect(old.includes("Violet")).toBe(false);
    const head = revocations(sql);
    expect(() => sql.transaction(() => {
      sql.prepare("DELETE FROM saved_passages WHERE id=?").run(excerpt);
      throw Error("rollback");
    })()).toThrow("rollback");
    expect(revocations(sql)).toEqual(head);
    expect(db.ingest([fixture({ source: "manual.note" })]).accepted).toBe(1);
    expect(saveIncrementalBackup(src.dir)?.error).toBeUndefined();
    expect(pending(restore(first.path, id).db)).toEqual([0, 0]);
    sql.prepare("DELETE FROM saved_passages WHERE id=?").run(excerpt);
    expect(() => restore(first.path, id, src.secret, src.dir)).toThrow(blocked);
    expect(saveIncrementalBackup(src.dir, undefined, true)?.error).toBeUndefined();
    const latest = point(first.path), current = readFileSync(sidecar);
    expect(latest).not.toBe(id);
    expect(() => restore(first.path, id)).toThrow(blocked);
    writeFileSync(sidecar, old);
    expect(() => restore(first.path, id)).toThrow(blocked);
    writeFileSync(sidecar, randomBytes(100));
    expect(() => restore(first.path, latest)).toThrow(blocked);
    expect(saveIncrementalBackup(src.dir)?.error).toBe(blocked);
    writeFileSync(sidecar, current);
    const dst = restore(first.path, latest);
    expect(dst.db.stored(note.id)?.body).toBe(note.body);
    expect(pending(dst.db)).toEqual([0]);
    expect(dst.db.db.prepare("SELECT excerpt FROM saved_passages").pluck().get()).toBeNull();
  });
}, 60_000);

test("private corrections and ordinary deletions veto pre-withdrawal drive copies, preserving the user's own note", () => {
  isolated(({ src, db, parent, note, screen, voice, pending, restore, point }) => {
    const search = (hub: HubDB) => {
      const result = new AgentReads(hub).read("search", new URLSearchParams({ tool: "codex", q: "Cerulean" }));
      expect(result.status).toBe(200);
      return JSON.stringify(result.body);
    };
    expect(search(db)).toContain(voice.id);
    expect(exportHistory(src.file, src.secret).records.map(r => r.id)).toContain(voice.id);
    const drive = saveIncrementalBackup(src.dir, parent, false, new Date(), "include", undefined, true)!;
    expect(drive.error).toBeUndefined();
    const before = point(drive.path);
    db.db.transaction(() => db.withdrawHistoryPrivacy(voice.id, db.stored(voice.id)!)).immediate();
    expect(saveIncrementalBackup(src.dir, undefined, true)?.error).toBeUndefined();
    const middle = point(drive.path);
    expect(() => restore(drive.path, before)).toThrow(blocked);
    const privateCopy = restore(drive.path, middle);
    expect(privateCopy.db.effective(voice.id)?.sensitivity).toBe("private");
    expect(search(privateCopy.db)).not.toContain(voice.id);
    expect(exportHistory(privateCopy.file, privateCopy.secret).records.map(r => r.id)).not.toContain(voice.id);
    expect(pending(privateCopy.db)).toEqual([0]);
    expect(db.delete(screen.id)).toBe(true);
    expect(saveIncrementalBackup(src.dir, undefined, true)?.error).toBeUndefined();
    expect(() => restore(drive.path, middle)).toThrow(blocked);
    const dst = restore(drive.path, point(drive.path));
    expect(dst.db.stored(note.id)?.body).toBe(note.body);
    expect(dst.db.stored(screen.id)).toBeNull();
    expect(dst.db.list(new URLSearchParams({ q: "Violet" })).records).toHaveLength(0);
    expect(pending(dst.db)).toEqual([]);
  });
}, 50_000);

test("an unproven portable file keeps excerpts and links hidden, independent recovery material can prove or veto the file", () => {
  isolated(({ src, parent, master, pending, restore, point, sql, reference, note, machine }) => {
    const pack = packBackup(src.dir, parent), id = point(pack.path);
    const encrypted = readFileSync(pack.path);
    const mac = () => exportKeys(account => ({ status: 0, value: account === "db-key" ? src.secret : key() }), new Date(), src.dir).text;
    const suffix = cutBackupSuffix(src.dir, src.secrets);
    expect(suffix.length).toBeGreaterThan(40);
    expect(encrypted.includes(suffix.trim())).toBe(false);
    expect(encrypted.includes("Violet")).toBe(false);
    const hidden = restore(pack.path, id);
    expect(hidden.info.warning).toContain("kept hidden");
    expect(hidden.db.stored(note.id)?.body).toBe(note.body);
    expect(pending(hidden.db)).toEqual([1, 1]);
    // Restoring the unproven file once must not create an authority for it.
    expect(pending(restore(pack.path, id, src.secret, hidden.dir).db)).toEqual([1, 1]);
    const fresh = fixture({ body: "Amber", t_start: new Date().toISOString() });
    expect(hidden.db.ingest([fresh]).accepted).toBe(1);
    hidden.db.db.prepare("INSERT INTO saved_passages(id,record_id,version_id,start,end,excerpt) VALUES(?,?,?,0,5,'Amber')")
      .run(ulid(), fresh.id, fresh.id);
    const again = saveIncrementalBackup(hidden.dir, parent)!;
    expect(again.error).toBeUndefined();
    const second = machine();
    const restored = restoreDesktopBackup(again.path, second.dir, point(again.path), hidden.secret, "database", { liveDir: undefined });
    expect(restored.warning).toContain("kept hidden");
    expect(pending(second.open())).toEqual([0, 1, 1]);
    expect(hidden.db.delete(note.id)).toBe(true);
    expect(() => restore(pack.path, id, src.secret, hidden.dir)).toThrow(blocked);
    expect(pending(restore(pack.path, id, mac()).db)).toEqual([0, 0]);
    const win = machine();
    const windowsKey = windowsBackupLines(master, null)[1] + suffix;
    expect(restoreDesktopBackup(pack.path, win.dir, id, windowsKey, "sealed", { liveDir: undefined }).records).toBe(3);
    expect(pending(win.open())).toEqual([0, 0]);
    sql.prepare("DELETE FROM saved_passages WHERE id=?").run(reference);
    expect(() => restore(pack.path, id, mac())).toThrow(blocked);
    expect(() => restore(pack.path, id, src.secret, src.dir)).toThrow(blocked);
    expect(readFileSync(pack.path).equals(encrypted)).toBe(true);
  });
}, 55_000);

test("standalone restore quarantines only the staged file, and a live veto leaves the entire target empty", () => {
  isolated(({ parent, src, db, note, folder, pending, machine }) => {
    const bundle = join(parent, "full");
    const before = createBackup(src.dir, bundle, src.secret);
    const raw = readFileSync(join(bundle, "history.db"));
    const dest = folder();
    const restored = restoreBackup(bundle, dest, src.secret, "database", { liveDir: undefined });
    expect(restored.warning).toContain("made private");
    expect(restored.files.find(f => f.path === "history.db")!.sha256).not.toBe(before.files.find(f => f.path === "history.db")!.sha256);
    expect(pending(machine(dest, src.secret).open())).toEqual([1, 1]);
    const after = exportKeys(account => ({ status: 0, value: account === "db-key" ? src.secret : key() }), new Date(), dest);
    const other = folder();
    expect(restoreBackup(bundle, other, after.text, "database", {}).warning).toContain("kept hidden");
    expect(pending(machine(other, src.secret).open())).toEqual([1, 1]);
    expect(db.delete(note.id)).toBe(true);
    const vetoed = folder();
    expect(() => restoreBackup(bundle, vetoed, src.secret, "database", { liveDir: src.dir })).toThrow(blocked);
    expect(readdirSync(vetoed)).toEqual([]);
    expect(verifyBackup(bundle, src.secret).key_verified).toBe(true);
    expect(readFileSync(join(bundle, "history.db")).equals(raw)).toBe(true);
  });
}, 25_000);

test("a restored writer cannot replace an authenticated head with a shorter or equally long divergent history", () => {
  isolated(({ src, sql, parent, machine, excerpt, reference }) => {
    const fork = machine(undefined, src.secret);
    copyFileSync(src.file, fork.file);
    sql.prepare("DELETE FROM saved_passages WHERE id=?").run(excerpt);
    const initial = saveIncrementalBackup(src.dir, parent)!;
    expect(initial.error).toBeUndefined();
    const path = join(initial.path, "tacit-revocations.enc"), head = readFileSync(path);
    expect(saveIncrementalBackup(fork.dir, parent)?.error).toBe(blocked);
    const branch = fork.open();
    branch.db.prepare("DELETE FROM saved_passages WHERE id=?").run(reference);
    expect(revocations(branch.db)?.seq).toBe(revocations(sql)?.seq);
    expect(saveIncrementalBackup(fork.dir, parent)?.error).toBe(blocked);
    expect(readFileSync(path).equals(head)).toBe(true);
    rmSync(path);
    expect(saveIncrementalBackup(fork.dir, parent)?.error).toBe(blocked);
    expect(existsSync(path)).toBe(false);
    expect(() => restoreDesktopBackup(initial.path, machine().dir, listBackupPoints(initial.path)[0]!.id!, src.secret, "database",
      { liveDir: src.dir })).not.toThrow();
    expect(listBackupPoints(initial.path)).toHaveLength(1);
  });
}, 25_000);

test("only committed withdrawals wake the scheduler, once per batch, with no persistent function dependency", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-wake-")), file = join(dir, "history.db"), secret = key();
  const db = new HubDB(file, secret);
  try {
    const rows = [fixture(), fixture(), fixture()];
    expect(db.ingest(rows).accepted).toBe(3);
    const wakes: number[] = [];
    watchBackupRevocations(db.db, () => wakes.push(revocations(db.db)!.seq));
    expect(() => db.db.transaction(() => {
      db.delete(rows[0]!.id);
      throw Error("rollback");
    })()).toThrow("rollback");
    await Promise.resolve();
    expect(wakes).toEqual([]);
    expect(db.deleteMany(rows.slice(0, 2).map(r => r.id))).toBe(2);
    expect(wakes).toEqual([]);
    await Promise.resolve();
    expect(wakes).toEqual([2]);
    const other = new HubDB(file, secret);
    try {
      expect(other.delete(rows[2]!.id)).toBe(true);
      expect(revocations(other.db)?.seq).toBe(3);
    } finally { other.close(); }
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

for (const mode of ["folder", "drive", "portable"]) test(mode + " rechecks withdrawals during media reads, even on interruption", () => {
  isolated(({ src, db, sql, parent, excerpt, point, restore }) => {
    const frame = fixture({ context: { extra: { visual_frame: 1 } } });
    expect(db.ingest([frame]).accepted).toBe(1);
    const dir = join(src.dir, "visual-frames");
    mkdirSync(dir);
    const path = join(dir, frame.id + ".frame");
    writeFileSync(path, randomBytes(64));
    utimesSync(path, new Date(0), new Date(0));
    let removed = 0;
    const source = { windows: false, audioKey: () => randomBytes(32), frameDays: () => {
      removed += sql.prepare("DELETE FROM saved_passages WHERE id=?").run(excerpt).changes;
      if (mode === "folder") throw Error("interrupted");
      return 1; // Skip expired frames after the concurrent withdrawal.
    } };
    if (mode === "portable") {
      expect(() => packBackup(src.dir, parent, source)).toThrow("backup_file_changed");
      expect(readdirSync(parent)).toEqual([]);
    } else {
      const before = saveIncrementalBackup(src.dir, parent, false, new Date(), "exclude", undefined, mode === "drive")!;
      expect(before.error).toBeUndefined();
      const old = point(before.path);
      const result = saveIncrementalBackup(src.dir, undefined, false, new Date(), "frames", source);
      expect(result?.error).toBe(mode === "folder" ? "backup_failed" : "backup_file_changed");
      expect(listBackupPoints(before.path)).toHaveLength(1);
      expect(() => restore(before.path, old)).toThrow(blocked);
      expect(saveIncrementalBackup(src.dir, undefined, true, new Date(), "exclude")?.error).toBeUndefined();
      expect(restore(before.path, point(before.path)).db.db.prepare("SELECT 1 FROM saved_passages WHERE id=?").get(excerpt)).toBeUndefined();
    }
    expect(removed).toBe(1);
  });
}, 25_000);

test("a pre-upgrade encrypted bundle warns without an authority, then respects deletions already present on upgrade", () => {
  isolated(({ src, db, sql, parent, note, folder, point, restore }) => {
    for (const { name } of sql.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'backup_*'").all()) sql.exec("DROP TRIGGER " + name);
    sql.exec("DROP TABLE backup_revocations; DROP TABLE saved_passages; DROP TABLE withdrawn_passages");
    for (const { name } of sql.prepare<[], { name: string }>(
      "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'saved_passages_*'").all()) sql.exec("DROP TRIGGER " + name);
    const bundle = join(parent, "old");
    createBackup(src.dir, bundle, src.secret);
    const first = restoreBackup(bundle, folder(), src.secret, "database", { liveDir: undefined });
    expect(first.database.records).toBe(3);
    expect(first.warning).toContain("made private");
    const old = saveIncrementalBackup(src.dir, parent)!;
    expect(old.error).toBeUndefined();
    const previous = point(old.path);
    db.close();
    const active = src.open();
    expect(active.delete(note.id)).toBe(true);
    // Model a previous version that already has a tombstone on first launch.
    active.db.exec("DROP TABLE backup_revocations");
    active.db.transaction(() => ensureBackupRevocations(active.db)).immediate();
    expect(revocations(active.db)?.legacy).toBeTruthy();
    const target = folder();
    expect(() => restoreBackup(bundle, target, src.secret, "database", { liveDir: src.dir })).toThrow(blocked);
    expect(readdirSync(target)).toEqual([]);
    expect(saveIncrementalBackup(src.dir)?.error).toBeUndefined();
    // A sync client received the new index before the independent mirror.
    rmSync(join(old.path, "tacit-revocations.enc"));
    expect(() => restore(old.path, previous)).toThrow(blocked);
    expect(restore(old.path, point(old.path)).db.stored(note.id)).toBeNull();
  });
}, 20_000);
