import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubDB } from "../src/db.ts";
import { exportKeys } from "../src/keys.ts";
import { DPAPI_FILE } from "../src/secrets/dpapi.ts";
import { sealedFileStore, SECRETS_FILE } from "../src/secrets/sealed-file.ts";
import { fixture } from "./helpers.ts";

const key = "2f".repeat(32);
const first = "2026-10-03T03:00:00.000Z", last = "2026-10-05T03:00:00.000Z";
let directory: string, liveDirectory: string, backupDirectory: string, file: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "tacit-verification-fixture-"));
  liveDirectory = join(directory, "pretend-live");
  backupDirectory = join(directory, "offline");
  mkdirSync(liveDirectory);
  mkdirSync(backupDirectory);
  file = join(backupDirectory, "history.db");
});
afterEach(() => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));

function seed(path: string) {
  const db = new HubDB(path, key);
  try {
    const records = [
      fixture({ t_start: last, body: "Synthetic private text", sensitivity: "private" }),
      fixture({ t_start: first, body: "Synthetic first event" }),
    ];
    expect(db.ingest(records).accepted).toBe(2);
  } finally { db.close(); }
}

function verify(secret: string, format = "database", selected = file) {
  const cli = join(import.meta.dir, "../src/cli.ts");
  const result = spawnSync(process.execPath, ["--no-install", cli, "history-verify"], {
    input: JSON.stringify({ file: selected, format, secret }), encoding: "utf8", windowsHide: true,
    env: { ...process.env, RA_DATA_DIR: liveDirectory, TMPDIR: directory, TMP: directory, TEMP: directory },
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  expect(result.stdout).not.toContain(selected);
  expect(result.stdout).not.toContain(key);
  expect(readdirSync(directory).sort()).toEqual(["offline", "pretend-live"]);
  return JSON.parse(result.stdout);
}

test("standalone verifier accepts the exported Mac command and preserves the live database and backup", () => {
  const live = join(liveDirectory, "history.db");
  seed(live);
  copyFileSync(live, file);
  if (process.platform !== "win32") chmodSync(file, 0o400);
  const statBefore = statSync(file);
  const liveEntries = readdirSync(liveDirectory).sort();
  const before = readFileSync(file);
  const exportText = exportKeys(() => ({ status: 0, value: key })).text;
  expect(verify(exportText)).toEqual({ status: "ok", count: 2, first, last });
  expect(verify("03".repeat(32))).toEqual({ status: "wrong_key" });
  expect(verify("invalid")).toEqual({ status: "invalid_key" });
  expect(verify(key, "database", live)).toEqual({ status: "live_database" });
  expect(readFileSync(live).equals(before)).toBe(true);
  expect(readFileSync(file).equals(before)).toBe(true);
  const statAfter = statSync(file);
  expect([statAfter.mode, statAfter.mtimeMs, statAfter.ctimeMs]).toEqual([statBefore.mode, statBefore.mtimeMs, statBefore.ctimeMs]);
  expect(readdirSync(liveDirectory).sort()).toEqual(liveEntries);
  expect(readdirSync(backupDirectory)).toEqual(["history.db"]);
  const alias = join(backupDirectory, "aliased.db");
  linkSync(live, alias);
  expect(verify(key, "database", alias)).toEqual({ status: "live_database" });
}, 30_000);

test("empty history, truncated or damaged pages, unrelated files and rollback sidecars cannot be confused", () => {
  new HubDB(file, key).close();
  // Windows keeps the empty journal of a finished commit until the library switches to WAL.
  const entries = () => readdirSync(backupDirectory).filter(name => name !== "history.db-journal").sort();
  const backupEntries = entries();
  expect(verify(key)).toEqual({ status: "ok", count: 0, first: null, last: null });
  const original = readFileSync(file);
  for (const cut of [2, 4096]) {
    writeFileSync(file, original.subarray(0, -cut));
    expect(verify(key)).toEqual({ status: "incomplete" });
  }
  const damaged = Buffer.from(original);
  damaged[4096 + 60] = damaged[4096 + 60]! ^ 255;
  writeFileSync(file, damaged);
  expect(verify(key)).toEqual({ status: "incomplete" });
  writeFileSync(file, original);
  const pending = new HubDB(file, key);
  try {
    pending.db.exec("BEGIN IMMEDIATE; CREATE TABLE verification_pending(x)");
    const journal = readFileSync(file + "-journal");
    expect(verify(key)).toEqual({ status: "incomplete" });
    expect(readFileSync(file).equals(original)).toBe(true);
    expect(readFileSync(file + "-journal").equals(journal)).toBe(true);
    pending.db.exec("ROLLBACK");
    // Even an empty/unpaired sidecar cannot be assumed to be benign.
    writeFileSync(file + "-wal", "");
    expect(verify(key)).toEqual({ status: "incomplete" });
    expect(statSync(file + "-wal").size).toBe(0);
    rmSync(file + "-wal");
    pending.db.pragma("journal_mode=WAL");
  } finally { pending.close(); }
  expect(entries()).toEqual(backupEntries);
  expect(verify(key)).toEqual({ status: "incomplete" });
  expect(entries()).toEqual(backupEntries);
  writeFileSync(file, "RIFF synthetic audio");
  expect(verify(key)).toEqual({ status: "not_history" });
}, 30_000);

test("a sealed Windows copy uses the exported master key without restoring DPAPI or writing to either directory", () => {
  seed(file);
  const root = Buffer.alloc(32, 47);
  const secretsPath = join(backupDirectory, SECRETS_FILE);
  expect(verify(root.toString("hex"), "sealed")).toEqual({ status: "missing_secrets" });
  sealedFileStore({ dataDir: backupDirectory }, root).write("db-key", key);
  const backupEntries = readdirSync(backupDirectory).sort();
  if (process.platform !== "win32") chmodSync(secretsPath, 0o400);
  const secrets = readFileSync(secretsPath), statBefore = statSync(secretsPath);
  const before = readFileSync(file);
  const exportText = [
    "# Tacit Windows 密钥备份。把下一行存进密码管理器，与数据备份分开保存。",
    root.toString("hex"), "# 恢复：拷回数据目录。",
  ].join("\r\n");
  expect(verify(exportText, "sealed")).toEqual({ status: "ok", count: 2, first, last });
  expect(verify(exportText.replaceAll("\r\n", " "), "sealed")).toEqual({ status: "ok", count: 2, first, last });
  expect(verify("11".repeat(32), "sealed")).toEqual({ status: "root_or_secrets" });
  expect(readFileSync(secretsPath).equals(secrets)).toBe(true);
  const statAfter = statSync(secretsPath);
  expect([statAfter.mode, statAfter.mtimeMs, statAfter.ctimeMs]).toEqual([statBefore.mode, statBefore.mtimeMs, statBefore.ctimeMs]);
  expect(readFileSync(file).equals(before)).toBe(true);
  expect(readdirSync(liveDirectory)).toEqual([]);
  expect(readdirSync(backupDirectory).sort()).toEqual(backupEntries);
  expect(readdirSync(backupDirectory)).not.toContain(DPAPI_FILE);
}, 30_000);
