import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBackup } from "../src/backup.ts";
import { HubDB, verifyDbKey } from "../src/db.ts";
import { acquireHistoryAccess, restoreDirectory } from "../src/history-access.ts";
import { fixture, networkDenied } from "./helpers.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const sourceKey = "b1".repeat(32);
const targetKey = "c2".repeat(32);
const bindDenied = await networkDenied();

function temporary() {
  const base = mkdtempSync(join(tmpdir(), "tacit-incremental-test-"));
  return { base, close: () => rmSync(base, { recursive: true, force: true }) };
}

function machine(base: string, name: string, key: string) {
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
    process.execPath, [cli, "backup", action, "--data-dir", directory, ...args], { env, input, encoding: "utf8", timeout: 35_000 },
  );
  const run = (action: string, args: string[] = [], input?: string) => {
    const result = command(action, args, input);
    if (result.status !== 0) throw new Error(result.stderr || String(result.error));
    return JSON.parse(result.stdout);
  };
  const restore = (path: string, id?: string, format = "sealed") => ["--bundle", path, "--format", format, "--key-stdin", ...(id ? ["--point", id] : [])];
  return { root, directory, file, key, run, command, restore, env };
}

async function readThroughService(target: ReturnType<typeof machine>, expected: string, timezone: string) {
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
    const status = await request("/v1/status");
    expect(status.status).toBe(200);
    expect(await status.text()).toContain(timezone);
  } finally {
    child.kill();
    reader.releaseLock();
    await child.exited;
  }
}

test.skipIf(bindDenied)("incremental desktop changeover reuses encrypted blocks and starts serving the chosen versions", async () => {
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
      expect(older.run("restore-local", older.restore(store, points[1].id, "database"), sourceKey).database.records).toBe(2);
      expect(readFileSync(join(latest.directory, "token")).equals(token)).toBe(true);
      expect(readFileSync(join(latest.directory, "secrets.enc")).equals(secrets)).toBe(true);
      expect(verifyDbKey(latest.file, sourceKey)).toBe(false);
      expect(existsSync(join(latest.directory, "original-recording.wav"))).toBe(false);
      await readThroughService(latest, newer.title, "Asia/Kolkata");
      await readThroughService(older, deleted.title, "Asia/Kolkata");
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
    createBackup(source.directory, path, sourceKey);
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

test("startup recovery discards a pre-commit stage and finishes a committed restore", () => {
  const temp = temporary();
  try {
    const machineDir = machine(temp.base, "interrupted", targetKey);
    const hub = join(machineDir.directory, "hub.json");
    const pending = join(machineDir.directory, restoreDirectory);
    const firstChoice = join(machineDir.directory, ".initial-history-choice");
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
      expect(JSON.parse(readFileSync(hub, "utf8"))).toEqual(committed
        ? { port: 47899, timezone: "Asia/Tokyo" } : { port: 47898 });
    }
  } finally { temp.close(); }
});
