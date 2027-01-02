import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HubDB, openHistoryReadOnly, verifyDbKey } from "../src/db.ts";
import { acquireHistoryAccess, recoverHistoryRestore, restoreDirectory } from "../src/history-access.ts";
import { versionReferences } from "../src/record-catalog.ts";
import { fixture, networkDenied } from "./helpers.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sourceKey = "b1".repeat(32);
const targetKey = "c2".repeat(32);
const bindDenied = await networkDenied();

function temporary() {
  const base = mkdtempSync(join(tmpdir(), "tacit-incremental-test-"));
  return { base, close: () => rmSync(base, { recursive: true, force: true }) };
}

function machine(base: string, name: string, key: string, timeout = 35_000) {
  const directory = join(base, name);
  const file = join(directory, "history.db");
  const root = randomBytes(32).toString("hex");
  const keyFile = join(base, name + ".key");
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(keyFile, root + "\n", { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SYSTEMROOT: process.env.SYSTEMROOT,
    RA_DATA_DIR: directory, RA_SECRET_BACKEND: "sealed-file", RA_MASTER_KEY_FILE: keyFile,
    RA_HUB_MODE: "mac", RA_PORT: "0", RA_LAN_PORT: "0", LANG: "en_US.UTF-8",
    RA_WITHOUT_AUDIO: "1", LC_ALL: "en_US.UTF-8",
  };
  const keyImport = spawnSync(process.execPath, [cli, "keys", "import-db-key"], { env, input: key, encoding: "utf8" });
  expect(keyImport.status).toBe(0);
  const init = spawnSync(process.execPath, [cli, "init"], { env, encoding: "utf8" });
  expect(init.status).toBe(0);
  const command = (action: string, args: string[] = [], input?: string) => spawnSync(
    process.execPath, [cli, "backup", action, "--data-dir", directory, ...args], { env, input, encoding: "utf8", timeout },
  );
  const run = (action: string, args: string[] = [], input?: string) => {
    const result = command(action, args, input);
    if (result.status !== 0) throw new Error(result.stderr || String(result.error));
    return JSON.parse(result.stdout);
  };
  const restore = (path: string, id?: string, format = "sealed") => ["--bundle", path, "--format", format, "--key-stdin", ...(id ? ["--point", id] : [])];
  return { root, directory, file, key, run, command, restore, env };
}

function crashPreload(base: string) {
  const file = join(base, "crash-preload.ts");
  writeFileSync(file, `
    import * as fs from "node:fs";
    import { mock, spyOn } from "bun:test";
    import { basename, dirname, join } from "node:path";
    const { copyFileSync, openSync, rmSync, renameSync, writeFileSync, existsSync } = fs;
    const { CRASH_PHASE: phase, CRASH_READY: ready } = process.env;
    const staged = new Map();
    function pause(path) {
      writeFileSync(ready + ".tmp", path);
      renameSync(ready + ".tmp", ready);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    mock.module("node:fs", () => ({
      ...fs,
      renameSync(from, to) {
        if (phase === "publish" && basename(dirname(from)) === ".history-restore" && basename(from) === "history.db") {
          pause(from);
        }
        return renameSync(from, to);
      },
      copyFileSync(source, target, flags) {
        copyFileSync(source, target, flags);
        if (phase === "snapshot" && basename(dirname(target)).startsWith(".incremental-backup-")) pause(target);
      },
      openSync(path, ...args) {
        const fd = openSync(path, ...args);
        if (phase === "reconstruct" && typeof path === "string" && basename(path) === "history.db" && basename(dirname(path)).startsWith(".restore-work-")) {
          staged.set(fd, path);
        }
        return fd;
      },
      rmSync(path, options) {
        if (typeof path !== "string") return rmSync(path, options);
        if (phase === "unavailable" && basename(path) === "history.db" && basename(dirname(path)).startsWith(".incremental-backup-")) {
          throw Object.assign(new Error("synthetic sharing violation"), { code: "EBUSY" });
        }
        const history = join(path, "history.db");
        if (phase === "discard" && basename(path).startsWith(".history-restore") && existsSync(history)) {
          rmSync(history);
          pause(path);
        }
        return rmSync(path, options);
      },
    }));
    // Pause only after the real sync, whether it used fcntl or fsync.
    const files = await import(${JSON.stringify(new URL("../src/file-operations.ts", import.meta.url).href)});
    const sync = files.fullSync;
    spyOn(files, "fullSync").mockImplementation(fd => {
      sync(fd);
      if (staged.has(fd)) pause(staged.get(fd));
    });
  `);
  return file;
}

async function whileInterrupted(
  preload: string, phase: string, target: ReturnType<typeof machine>,
  args: string[], inspect: (path: string) => void, input = "",
) {
  const ready = join(target.directory, "ready-" + phase);
  const child = Bun.spawn([process.execPath, "--preload", preload, cli, ...args], {
    env: { ...target.env, CRASH_PHASE: phase, CRASH_READY: ready },
    stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe",
  });
  try {
    for (let i = 0; i < 500 && child.exitCode === null && !existsSync(ready); i++) await Bun.sleep(20);
    if (!existsSync(ready)) {
      throw new Error(phase + " did not reach interruption point: " +
        (child.exitCode === null ? "still running" : await new Response(child.stderr).text()));
    }
    inspect(readFileSync(ready, "utf8"));
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  expect(child.exitCode).not.toBe(0);
}

async function readThroughService(target: ReturnType<typeof machine>, expected: string, timezone: string, expiredID?: string) {
  const child = Bun.spawn([process.execPath, cli, "serve"], { env: target.env, stdout: "pipe", stderr: "pipe" });
  const reader = new Response(child.stdout).body!.getReader();
  try {
    let stdout = "";
    let port: string | undefined;
    while (!port) {
      const { done, value } = await reader.read();
      if (done) throw new Error("the restored Hub did not start: " + await new Response(child.stderr).text());
      stdout += new TextDecoder().decode(value);
      port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)?.[1];
    }
    const token = readFileSync(join(target.directory, "token"), "utf8").trim();
    const request = (route: string) => fetch(`http://127.0.0.1:${port}${route}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const response = await request("/v1/records?limit=20");
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(expected);
    if (expiredID) {
      let expired = false;
      for (let attempt = 0; attempt < 100 && !expired; attempt++) {
        const record = await (await request("/v1/records/" + expiredID)).json();
        expired = record.body_expired === true && record.body === "";
        if (!expired) await Bun.sleep(20);
      }
      expect(expired).toBe(true);
    }
    const status = await request("/v1/status");
    expect(status.status).toBe(200);
    expect(await status.text()).toContain(timezone);
  } finally {
    child.kill();
    reader.releaseLock();
    await child.exited;
  }
}

test.skipIf(bindDenied)("a new incremental point verifies and restores screen text expired by service startup", async () => {
  const temp = temporary();
  try {
    const source = machine(temp.base, "source", sourceKey);
    const parent = join(temp.base, "portable-drive");
    mkdirSync(parent);
    writeFileSync(join(source.directory, "hub.json"), '{"timezone":"Asia/Kolkata"}\n');
    const record = fixture({ title: "Orchard notebook", body: "Synthetic orchard notes",
      t_start: new Date(Date.now() - 49 * 3_600_000).toISOString() });
    const db = new HubDB(source.file, sourceKey, { screenTextClock: () => 0 });
    let references;
    try {
      expect(db.ingest([record]).accepted).toBe(1);
      references = versionReferences(db.db, [record.id]);
    } finally { db.close(); }
    expect(source.run("save", ["--output", parent]).error).toBeUndefined();
    await readThroughService(source, record.title, "Asia/Kolkata", record.id);

    const saved = source.run("save");
    expect(saved.error).toBeUndefined();
    expect(saved.last.records).toBe(1);
    expect(saved.last.written_bytes).toBeGreaterThan(0);
    const points = source.run("points", ["--bundle", parent]);
    expect(points).toHaveLength(2);
    const verify = source.run("verify", source.restore(parent, points[0].id), source.root);
    expect(verify).toMatchObject({ key_verified: true, database: { records: 1 } });
    const restored = machine(temp.base, "restored", targetKey);
    restored.run("restore-local", restored.restore(parent, points[0].id), source.root);
    const copy = new HubDB(restored.file, targetKey);
    try {
      expect(copy.stored(record.id)).toMatchObject({ body: "", body_expired: true, title: record.title });
      expect(versionReferences(copy.db, [record.id])).toEqual(references);
      copy.checkRecordSearchIndex();
    } finally { copy.close(); }
  } finally { temp.close(); }
}, 90_000);

test.skipIf(bindDenied)("incremental desktop changeover reuses encrypted blocks and refuses a point before a deletion", async () => {
  const temp = temporary();
  try {
    const source = machine(temp.base, "source", sourceKey);
    const parent = join(temp.base, "portable-drive");
    mkdirSync(parent);
    writeFileSync(join(source.directory, "hub.json"), '{"timezone":"Asia/Kolkata"}\n');
    const deleted = fixture({ source: "manual.note", source_ref: "deleted-fixture", title: "Older entry", body: "Older synthetic entry" });
    const phone = fixture({ source: "android.audio", source_ref: "fixture-phone", device: "android-fixture", body: "Synthetic phone transcript", sensitivity: "private" });
    const corrected = fixture({ source: "manual.correction", source_ref: "fixture-correction", corrects: phone.id, body: "Corrected synthetic transcript", sensitivity: "private" });
    const newer = fixture({ source: "manual.note", source_ref: "new-fixture", title: "Newer entry", body: "Newer synthetic entry" });
    const db = new HubDB(source.file, sourceKey);
    try {
      expect(db.ingest([deleted, phone]).accepted).toBe(2);
      // Place >12 MiB of incompressible synthetic fixture data into DB pages that will not change.
      db.db.exec("CREATE TABLE fixture_large(payload BLOB);");
      const add = db.db.prepare("INSERT INTO fixture_large VALUES(?)");
      db.db.transaction(() => {
        for (let i = 0; i < 48; ++i) add.run(randomBytes(256 * 1024));
      }).immediate();
      db.db.prepare("INSERT INTO voice_samples VALUES(?,?,?,?,?,?)")
        .run("clip", "speaker", "request", "audio/wav", Buffer.alloc(512, 9), new Date().toISOString());
      writeFileSync(join(source.directory, "original-recording.wav"), "synthetic original");
      const first = source.run("save", ["--output", parent]);
      expect(first.error).toBeUndefined();
      expect(first.last.records).toBe(2);
      expect(first.last.written_bytes).toBeGreaterThan(12 * 1024 * 1024);

      expect(db.delete(deleted.id)).toBe(true);
      expect(db.ingest([newer, corrected]).accepted).toBe(2);
      const second = source.run("save");
      expect(second.error).toBeUndefined();
      expect(second.last.records).toBe(3);
      expect(second.last.written_bytes).toBeLessThan(first.last.written_bytes / 4);
      expect(second.last.written_bytes).toBeGreaterThan(0);
      const store = first.path as string;
      const bytes = readdirSync(join(store, "blocks")).flatMap(group =>
        readdirSync(join(store, "blocks", group)).map(block => statSync(join(store, "blocks", group, block)).size),
      ).reduce((sum, size) => sum + size, 0);
      expect(bytes).toBe(first.last.written_bytes + second.last.written_bytes);
      const points = source.run("points", ["--bundle", parent]);
      expect(points).toHaveLength(2);
      expect(source.run("scheduled").last).toEqual(second.last);
      const offline = parent + "-removed";
      renameSync(parent, offline);
      expect(source.run("status").error).toBe("backup_destination_unavailable");
      expect(source.run("scheduled").error).toBe("backup_destination_unavailable");
      expect(existsSync(parent)).toBe(false);
      renameSync(offline, parent);

      const latest = machine(temp.base, "latest", targetKey);
      const older = machine(temp.base, "older", targetKey);
      const token = readFileSync(join(latest.directory, "token"));
      const secrets = readFileSync(join(latest.directory, "secrets.enc"));
      const before = readFileSync(latest.file);
      const latestArgs = latest.restore(parent, points[0].id);
      const badKey = latest.command("restore-local", latestArgs, "ef".repeat(32));
      expect(badKey.stderr).toContain("backup_key_invalid");
      expect(readFileSync(latest.file).equals(before)).toBe(true);

      const pointFile = join(store, "points", points[0].id + ".json");
      const pointText = readFileSync(pointFile, "utf8");
      const point = JSON.parse(pointText);
      const hash = point.blocks.at(-1);
      const blockPath = join(store, "blocks", hash.slice(0, 2), hash);
      const intact = readFileSync(blockPath);
      writeFileSync(blockPath, Buffer.alloc(intact.length));
      const damaged = latest.command("restore-local", latestArgs, source.root);
      expect(damaged.stderr).toContain("backup_file_changed");
      expect(readFileSync(latest.file).equals(before)).toBe(true);
      writeFileSync(blockPath, intact);

      // Header/block ordering is authenticated, even if every referenced block still exists.
      writeFileSync(pointFile, JSON.stringify({ ...point, blocks: point.blocks.toReversed() }));
      expect(latest.command("restore-local", latestArgs, source.root).stderr).toContain("backup_file_changed");
      writeFileSync(pointFile, pointText);
      for (const secret of [sourceKey, source.root, phone.body, corrected.body]) expect(pointText).not.toContain(secret);
      expect(readFileSync(join(latest.directory, "secrets.enc")).equals(secrets)).toBe(true);

      // File-level integrity and exclusive access are both required before publication.
      const runningTarget = new HubDB(latest.file, targetKey);
      expect(latest.command("restore-local", latestArgs, source.root).stderr).toContain("backup_database_in_use");
      runningTarget.close();
      expect(readFileSync(latest.file).equals(before)).toBe(true);

      expect(latest.run("verify", ["--bundle", store, "--point", points[0].id, "--format", "sealed", "--key-stdin"], source.root))
        .toMatchObject({ database: { records: 3 }, key_verified: true });
      expect(latest.run("restore-local", latestArgs, source.root).database.records).toBe(3);
      const clean = readFileSync(older.file);
      const stale = older.command("restore-local", older.restore(store, points[1].id, "database"), sourceKey);
      expect(stale.stderr).toContain("backup_revocation_unverified");
      expect(readFileSync(older.file).equals(clean)).toBe(true);
      expect(readFileSync(join(latest.directory, "token")).equals(token)).toBe(true);
      expect(readFileSync(join(latest.directory, "secrets.enc")).equals(secrets)).toBe(true);
      expect(verifyDbKey(latest.file, sourceKey)).toBe(false);
      expect(existsSync(join(latest.directory, "original-recording.wav"))).toBe(false);
      await readThroughService(latest, newer.title, "Asia/Kolkata");
      const reopened = new HubDB(latest.file, targetKey);
      try {
        expect(reopened.get(deleted.id)).toBeNull();
        expect(reopened.get(phone.id)?.sensitivity).toBe("private");
        expect(reopened.get(corrected.id)?.body).toBe(corrected.body);
        expect(reopened.ingest([deleted])).toMatchObject({ accepted: 0, duplicates: 1 });
        expect(reopened.db.prepare("SELECT id FROM tombstones").pluck().all()).toContain(deleted.id);
        expect(reopened.db.prepare("SELECT count(*) FROM voice_samples").pluck().get()).toBe(0);
      } finally { reopened.close(); }
      const latestBefore = readFileSync(latest.file);
      expect(latest.command("restore-local", latestArgs, source.root).stderr).toContain("backup_target_not_empty");
      expect(readFileSync(latest.file).equals(latestBefore)).toBe(true);
      console.log(`Synthetic block storage: ${first.last.written_bytes} bytes first save + ${second.last.written_bytes} bytes second save`);
    } finally { db.close(); }
  } finally { temp.close(); }
}, 60_000);

test("desktop restoration supports v1 and preserves a target with tombstones only", () => {
  const temp = temporary();
  try {
    const source = machine(temp.base, "legacy", sourceKey);
    const destination = machine(temp.base, "fresh", targetKey);
    const protectedTarget = machine(temp.base, "only-tombstones", targetKey);
    const note = fixture({ source: "manual.note", source_ref: "v1-portable" });
    const live = new HubDB(source.file, sourceKey);
    const target = new HubDB(protectedTarget.file, targetKey);
    try {
      expect(live.ingest([note]).accepted).toBe(1);
      target.deleteMany([note.id], "android-fixture");
    } finally { live.close(); target.close(); }
    const path = join(temp.base, "legacy-package");
    source.run("create", ["--output", path]);
    const hub = join(destination.directory, "hub.json");
    writeFileSync(hub, '{"timezone":"America/Chicago","port":47899}\n');
    const before = readFileSync(protectedTarget.file);
    expect(protectedTarget.command("restore-local", protectedTarget.restore(path), source.root).stderr).toContain("backup_target_not_empty");
    expect(readFileSync(protectedTarget.file).equals(before)).toBe(true);
    expect(destination.run("restore-local", destination.restore(path), source.root).database.records).toBe(1);
    expect(JSON.parse(readFileSync(hub, "utf8"))).toEqual({ port: 47899 });
    const db = new HubDB(destination.file, targetKey);
    try { expect(db.get(note.id)?.body).toBe(note.body); }
    finally { db.close(); }
  } finally { temp.close(); }
}, 20_000);

test("desktop restore excludes other readers through replacement and can retry after an interrupted publication", async () => {
  const temp = temporary();
  try {
    const source = machine(temp.base, "source", sourceKey);
    const target = machine(temp.base, "initialized", targetKey);
    const note = fixture({ source: "manual.note", body: "Fictional garden inventory" });
    const db = new HubDB(source.file, sourceKey);
    try { expect(db.ingest([note]).accepted).toBe(1); }
    finally { db.close(); }
    const path = join(temp.base, "portable");
    source.run("create", ["--output", path]);
    const args = target.restore(path, undefined, "database");
    const before = readFileSync(target.file);
    const grants = join(target.directory, "mcp-access.enc");
    writeFileSync(grants, "target grants");
    await whileInterrupted(crashPreload(temp.base), "publish", target,
      ["backup", "restore-local", "--data-dir", target.directory, ...args], () => {
        expect(() => acquireHistoryAccess(target.directory, false, ".history-access", false)).toThrow("backup_database_in_use");
      }, sourceKey);
    recoverHistoryRestore(target.directory);
    expect(readFileSync(target.file).equals(before)).toBe(true);
    expect(readFileSync(grants, "utf8")).toBe("target grants");
    expect(existsSync(join(target.directory, restoreDirectory))).toBe(false);
    expect(target.run("restore-local", args, sourceKey).database.records).toBe(1);
    expect(existsSync(grants)).toBe(false);
    const restored = new HubDB(target.file, targetKey);
    try { expect(restored.get(note.id)?.body).toBe(note.body); }
    finally { restored.close(); }
  } finally { temp.close(); }
}, 60_000);

test("startup recovery discards a pre-commit stage and finishes a committed restore", () => {
  const temp = temporary();
  try {
    const machineDir = machine(temp.base, "interrupted", targetKey);
    const hub = join(machineDir.directory, "hub.json");
    const pending = join(machineDir.directory, restoreDirectory);
    const firstChoice = join(machineDir.directory, ".initial-history-choice");
    const grants = join(machineDir.directory, "mcp-access.enc");
    writeFileSync(grants, "target grants");
    writeFileSync(firstChoice, "pending\n");
    writeFileSync(hub, '{"port":47898}\n');
    for (const committed of [false, true]) {
      const release = acquireHistoryAccess(machineDir.directory, true);
      try {
        mkdirSync(pending, { mode: 0o700 });
        if (!committed) writeFileSync(join(pending, "history.db"), "staged");
        writeFileSync(join(pending, "hub.json"), '{"port":47899,"timezone":"Asia/Tokyo"}\n');
      } finally { release(); }
      new HubDB(machineDir.file, targetKey).close();
      expect(existsSync(pending)).toBe(false);
      expect(existsSync(firstChoice)).toBe(!committed);
      expect(existsSync(grants)).toBe(!committed);
      expect(JSON.parse(readFileSync(hub, "utf8"))).toEqual(committed
        ? { port: 47899, timezone: "Asia/Tokyo" } : { port: 47898 });
    }
  } finally { temp.close(); }
});

test("a scheduled retry keeps the requested media after the first local backup is interrupted", async () => {
  const temp = temporary();
  try {
    const src = machine(temp.base, "source", sourceKey);
    const external = join(temp.base, "external");
    mkdirSync(external);
    await whileInterrupted(crashPreload(temp.base), "snapshot", src,
      ["backup", "save", "--data-dir", src.directory, "--output", external, "--media", "include"],
      file => expect(existsSync(file)).toBe(true));
    const retry = src.run("scheduled");
    expect(retry.include_media).toBe(true);
    expect(retry.last.media).toMatchObject({ recordings: 0, frames: 0 });
  } finally { temp.close(); }
}, 20_000);

test("crash cleanup preserves active copies and chosen points, and leaves no local copy after deletion", async () => {
  const temp = temporary();
  let snapshot: string | undefined;
  let reconstruction: string | undefined;
  try {
    const preload = crashPreload(temp.base);
    const source = machine(temp.base, "crash-source", sourceKey);
    const destination = machine(temp.base, "crash-target", targetKey);
    const external = join(temp.base, "points");
    mkdirSync(external);
    const deleted = fixture({ source: "manual.note", source_ref: "crash-erase", body: "This invented sentence will be erased." });
    const retained = fixture({ source: "manual.note", source_ref: "crash-keep", body: "This invented sentence will remain." });
    const db = new HubDB(source.file, sourceKey);
    try { expect(db.ingest([deleted, retained]).accepted).toBe(2); }
    finally { db.close(); }

    expect(source.run("save", ["--output", external]).last.records).toBe(2);
    const list = () => source.run("points", ["--bundle", external]);
    const old = list()[0].id;
    await whileInterrupted(preload, "snapshot", source, ["backup", "save", "--data-dir", source.directory], file => {
      snapshot = file;
      recoverHistoryRestore(source.directory);
      const copy = openHistoryReadOnly(file, sourceKey);
      try { expect(copy.prepare("SELECT body FROM records WHERE id=?").pluck().get(deleted.id)).toBe(deleted.body); }
      finally { copy.close(); }
    });
    expect(existsSync(snapshot!)).toBe(true);

    const busy = spawnSync(process.execPath, ["--preload", preload, cli, "init"], {
      env: { ...source.env, CRASH_PHASE: "unavailable" }, encoding: "utf8",
    });
    expect(busy.status).toBe(0);
    expect(existsSync(snapshot!)).toBe(true);
    const restarted = new HubDB(source.file, sourceKey);
    try {
      expect(existsSync(dirname(snapshot!))).toBe(false);
      expect(restarted.delete(deleted.id)).toBe(true);
      expect(restarted.get(deleted.id)).toBeNull();
    } finally { restarted.close(); }
    expect(source.run("save").last.records).toBe(1);
    const [current, original] = list();
    expect(original.id).toBe(old);

    const oldArgs = destination.restore(external, old, "database");
    await whileInterrupted(preload, "reconstruct", destination,
      ["backup", "restore-local", "--data-dir", destination.directory, ...oldArgs], file => {
        reconstruction = file;
        expect(destination.run("restore-local", destination.restore(external, current.id, "database"), sourceKey).database.records).toBe(1);
        const copy = openHistoryReadOnly(file, sourceKey);
        try { expect(copy.prepare("SELECT body FROM records WHERE id=?").pluck().get(deleted.id)).toBe(deleted.body); }
        finally { copy.close(); }
      }, sourceKey);
    expect(existsSync(reconstruction!)).toBe(true);
    const unavailable = destination.restore(external + "-offline", old, "database");
    expect(destination.command("restore-local", unavailable, sourceKey).stderr).toContain("backup_destination_unavailable");
    expect(existsSync(dirname(reconstruction!))).toBe(false);

    const restored = new HubDB(destination.file, targetKey);
    try {
      expect(restored.get(deleted.id)).toBeNull();
      expect(restored.get(retained.id)?.body).toBe(retained.body);
      expect(restored.db.prepare("SELECT id FROM tombstones").pluck().all()).toContain(deleted.id);
    } finally { restored.close(); }
    expect(list().map((point: { id: string }) => point.id)).toEqual([current.id, old]);
  } finally { temp.close(); }
}, 45_000);

test("startup cleanup distinguishes legacy work, recent unowned restores, and user paths", () => {
  const temp = temporary();
  try {
    const target = machine(temp.base, "legacy-artifacts", targetKey);
    const legacyBackup = join(target.directory, ".incremental-backup-BaC123");
    const legacyRestore = join(target.directory, ".restore-work-ReS123");
    const recentRestore = join(target.directory, ".restore-work-New123");
    const user = join(target.directory, ".incremental-backup-AbC123");
    const external = join(temp.base, "user-files");
    for (const directory of [legacyBackup, legacyRestore, recentRestore, user, external]) mkdirSync(directory, { mode: 0o700 });
    for (const directory of [legacyBackup, legacyRestore, recentRestore, external]) {
      writeFileSync(join(directory, "history.db"), "fictional artifact");
    }
    writeFileSync(join(user, "notes.txt"), "user file");
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(join(legacyRestore, "history.db"), old, old);
    utimesSync(legacyRestore, old, old);
    const link = join(target.directory, ".restore-work-LiN123");
    symlinkSync(external, link, process.platform === "win32" ? "junction" : "dir");
    const nestedLink = join(target.directory, ".incremental-backup-LiN123");
    mkdirSync(nestedLink, { mode: 0o700 });
    symlinkSync(external, join(nestedLink, "history.db"), process.platform === "win32" ? "junction" : "dir");
    const owned = join(target.directory, ".restore-work-owned-LiN123");
    mkdirSync(owned, { mode: 0o700 });
    writeFileSync(join(owned, ".tacit-work"), "");
    symlinkSync(external, join(owned, "bundle"), process.platform === "win32" ? "junction" : "dir");
    const installing = acquireHistoryAccess(target.directory, true);
    try {
      recoverHistoryRestore(target.directory);
      expect(existsSync(legacyRestore)).toBe(true);
    } finally { installing(); }
    new HubDB(target.file, targetKey).close();
    expect(existsSync(legacyBackup)).toBe(false);
    expect(existsSync(legacyRestore)).toBe(false);
    expect(existsSync(recentRestore)).toBe(true);
    expect(existsSync(owned)).toBe(false);
    expect(readFileSync(join(user, "notes.txt"), "utf8")).toBe("user file");
    for (const path of [link, join(nestedLink, "history.db")]) {
      expect(readFileSync(join(path, "history.db"), "utf8")).toBe("fictional artifact");
    }
  } finally { temp.close(); }
});

test("a second crash while discarding an uncommitted restore never applies its settings", async () => {
  const temp = temporary();
  try {
    const target = machine(temp.base, "discard-crash", targetKey);
    const preload = crashPreload(temp.base);
    const pending = join(target.directory, restoreDirectory);
    const hub = join(target.directory, "hub.json");
    const models = join(target.directory, "models.json");
    const firstChoice = join(target.directory, ".initial-history-choice");
    const originalHub = '{"timezone":"Asia/Seoul"}\n';
    const originalModels = '{"synthetic":"original"}\n';
    writeFileSync(firstChoice, "pending\n");
    writeFileSync(hub, originalHub);
    writeFileSync(models, originalModels);
    mkdirSync(pending, { mode: 0o700 });
    writeFileSync(join(pending, "history.db"), "uncommitted test copy");
    writeFileSync(join(pending, "hub.json"), '{"timezone":"Asia/Tokyo"}\n');
    writeFileSync(join(pending, "models.json"), '{"synthetic":"staged"}\n');
    let discard: string | undefined;
    await whileInterrupted(preload, "discard", target, ["init"], path => {
      discard = path;
      expect(existsSync(join(path, "history.db"))).toBe(false);
      expect(existsSync(join(path, "models.json"))).toBe(true);
      expect(existsSync(pending)).toBe(false);
    });
    new HubDB(target.file, targetKey).close();
    expect(existsSync(discard!)).toBe(false);
    expect(readFileSync(hub, "utf8")).toBe(originalHub);
    expect(readFileSync(models, "utf8")).toBe(originalModels);
    expect(readFileSync(firstChoice, "utf8")).toBe("pending\n");
  } finally { temp.close(); }
}, 20_000);

// Set TACIT_TEST_LARGE_BACKUP=1 on Windows for the real disk-heavy SQLCipher regression.
test.skipIf(process.platform !== "win32" || process.env.TACIT_TEST_LARGE_BACKUP !== "1")(
  "Windows upgrades, backs up and restores encrypted pages on both sides of SQLite's 1 GiB lock",
  () => {
    const temp = temporary();
    try {
      const source = machine(temp.base, "large-source", sourceKey, 240_000);
      const target = machine(temp.base, "large-target", targetKey, 240_000);
      const external = join(temp.base, "large-points");
      mkdirSync(external);
      const note = fixture({ source: "manual.note", source_ref: "large-fixture", body: "A fictional archive for the Windows large-file test." });
      const tail = "Last synthetic page";
      const db = new HubDB(source.file, sourceKey);
      try {
        expect(db.ingest([note]).accepted).toBe(1);
        db.db.exec("CREATE TABLE synthetic_payload(id INTEGER PRIMARY KEY, payload BLOB)");
        const add = db.db.prepare("INSERT INTO synthetic_payload VALUES (?, zeroblob(?))");
        db.db.transaction(() => {
          for (let i = 1; i <= 260; i++) add.run(i, 4 * 1024 * 1024);
          db.db.prepare("INSERT INTO synthetic_payload VALUES (261, ?)").run(Buffer.from(tail));
        }).immediate();
        db.db.exec(`
          DROP TRIGGER history_import_excluded; DROP TRIGGER history_import_mapped_exclusion;
          DROP TRIGGER history_import_deleted; DROP TRIGGER history_import_private_0; DROP TRIGGER history_import_private_1;
          DROP TABLE history_import_sessions; DROP TABLE history_import_batches; DROP TABLE history_import_ids;
          DROP TABLE history_import_changes; DROP TABLE history_import_days; PRAGMA user_version=18;
        `);
      } finally { db.close(); }
      expect(statSync(source.file).size).toBeGreaterThan(1024 ** 3);
      const upgraded = new HubDB(source.file, sourceKey);
      try {
        expect(upgraded.db.pragma("user_version", { simple: true })).toBe(19);
        expect(upgraded.get(note.id)?.body).toBe(note.body);
        expect(upgraded.db.prepare("SELECT CAST(payload AS TEXT) FROM synthetic_payload WHERE id=261").pluck().get()).toBe(tail);
      } finally { upgraded.close(); }
      expect(existsSync(source.file + ".migration-v18.bak")).toBe(false);
      const size = statSync(source.file).size;
      const state = source.run("save", ["--output", external]);
      expect(state.error).toBeUndefined();
      expect(state.last.written_bytes).toBe(size);
      const [point] = source.run("points", ["--bundle", external]);
      expect(target.run("restore-local", target.restore(external, point.id, "database"), sourceKey).database.records).toBe(1);
      expect(statSync(target.file).size).toBe(size);
      expect(verifyDbKey(target.file, sourceKey)).toBe(false);
      const restored = new HubDB(target.file, targetKey);
      try {
        expect(restored.get(note.id)?.body).toBe(note.body);
        expect(restored.db.prepare("SELECT count(*), sum(length(payload)) FROM synthetic_payload").raw().get())
          .toEqual([261, 260 * 4 * 1024 * 1024 + tail.length]);
        expect(restored.db.prepare("SELECT CAST(payload AS TEXT) FROM synthetic_payload WHERE id=261").pluck().get()).toBe(tail);
      } finally { restored.close(); }
      console.log(`Windows SQLCipher readback: ${size} bytes, original record and final payload verified with the destination key`);
    } finally { temp.close(); }
  },
  540_000,
);
