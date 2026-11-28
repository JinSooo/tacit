import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DPAPI_FILE, type DpapiRun } from "../src/secrets/dpapi.ts";
import { openSecretStore, secretBackendOf, SECRETS_FILE } from "../src/secrets/index.ts";
import { exportKeysForBackend, importDbKey, importDpapiMasterKey } from "../src/keys.ts";
import { loadConfig } from "../src/config.ts";
import { HubDB } from "../src/db.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "tacit-dpapi-")); });
afterEach(() => { rmSync(dir, { force: true, recursive: true }); });

function dpapiRunner(user: string, systemRoot?: string): DpapiRun {
  return (command, args, input) => {
    expect(command).toMatch(/^[a-z]:\\.+\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i);
    if (systemRoot) expect(command).toBe(systemRoot + "\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
    expect(args[3]).toContain("Add-Type -AssemblyName System.Security");
    expect(args[3]).toContain("::CurrentUser");
    expect(args[3]).not.toContain(input);
    const bytes = Buffer.from(input, "base64");
    const prefix = Buffer.from(user);
    if (args[3]?.includes("::Protect(")) {
      expect(bytes.length).toBe(32);
      return { status: 0, stdout: Buffer.concat([prefix, Buffer.from(bytes).reverse()]).toString("base64") };
    }
    if (!bytes.subarray(0, prefix.length).equals(prefix)) return { status: 1, stdout: "" };
    return { status: 0, stdout: Buffer.from(bytes.subarray(prefix.length)).reverse().toString("base64") };
  };
}

test("DPAPI is the Windows default and wraps the sealed-file root with the current user", () => {
  const systemRoot = "D:\\Custom Windows";
  const run = dpapiRunner("user-one", systemRoot);
  const open = (runDpapi = run) => openSecretStore({ env: { systemRoot }, platform: "win32", dataDir: dir, runDpapi });
  expect(secretBackendOf({}, "win32")).toBe("dpapi");
  expect(secretBackendOf({ RA_SECRET_BACKEND: "sealed-file" }, "win32")).toBe("sealed-file");
  const store = open();
  expect(store.backend).toBe("dpapi");
  expect(store.create("db-key", "01".repeat(32))).toBe(true);
  store.write("provider:anthropic", "synthetic-api-key");
  store.write("agent-device-key", "02".repeat(32));
  const sealed = readFileSync(join(dir, SECRETS_FILE));
  expect(sealed.includes("synthetic-api-key")).toBe(false);
  expect(open().read("agent-device-key")).toBe("02".repeat(32));
  expect(open().read("provider:anthropic")).toBe("synthetic-api-key");
  expect(() => open(dpapiRunner("different-user"))).toThrow(expect.objectContaining({ code: "master_key_unreadable" }));
});

test("a missing Windows master key with existing history fails closed in the existing database-key category", () => {
  const env = { RA_DATA_DIR: dir, RA_PORT: "0" };
  writeFileSync(join(dir, "history.db"), "synthetic-existing-database");
  expect(() => loadConfig(env, undefined, { platform: "win32", runDpapi: () => { throw new Error("must not invoke DPAPI"); } }))
    .toThrow(expect.objectContaining({ code: "db_key_missing", message: expect.stringContaining("密钥备份") }));
  expect(existsSync(join(dir, DPAPI_FILE))).toBe(false);
  expect(existsSync(join(dir, SECRETS_FILE))).toBe(false);
});

test("DPAPI refuses to initialize when an encrypted store or database artifact uses uppercase letters", () => {
  const open = () => openSecretStore({ dataDir: dir, platform: "win32", env: {},
    runDpapi: () => { throw new Error("must not invoke DPAPI"); } });
  for (const name of ["SECRETS.ENC", "HISTORY.DB-WAL", "COPY.SQLITE3.BAK"]) {
    const file = join(dir, name);
    writeFileSync(file, "synthetic-encrypted-data");
    expect(open).toThrow(expect.objectContaining({ reason: "dpapi_backup_required" }));
    expect(existsSync(join(dir, DPAPI_FILE))).toBe(false);
    rmSync(file);
  }
});

test("explicit DB-key import can initialize DPAPI only after verifying the existing DB and checking for a sealed store", () => {
  const dbKey = "42".repeat(32);
  const dbFile = join(dir, "HISTORY.DB");
  new HubDB(dbFile, dbKey).close();
  const storeOptions = { dataDir: dir, env: {}, platform: "win32" as const, runDpapi: dpapiRunner("recovery-user") };
  const restore = (key: string) => importDbKey(key, storeOptions);
  expect(() => restore("43".repeat(32))).toThrow(expect.objectContaining({ code: "db_key_mismatch" }));
  expect(existsSync(join(dir, DPAPI_FILE))).toBe(false);
  const oldStore = join(dir, "SECRETS.ENC");
  writeFileSync(oldStore, "synthetic-existing-sealed-data");
  expect(() => restore(dbKey)).toThrow(expect.objectContaining({ reason: "dpapi_backup_required" }));
  expect(readFileSync(oldStore, "utf8")).toBe("synthetic-existing-sealed-data");
  expect(existsSync(join(dir, DPAPI_FILE))).toBe(false);
  rmSync(oldStore);
  const before = readFileSync(dbFile);
  expect(restore(dbKey)).toEqual({ backend: "dpapi", status: "imported" });
  expect(restore(dbKey)).toEqual({ backend: "dpapi", status: "unchanged" });
  expect(readFileSync(dbFile).equals(before)).toBe(true);
  expect(openSecretStore(storeOptions).read("db-key")).toBe(dbKey);
});

test.skipIf(process.platform !== "win32")("Windows CLI restores an existing encrypted DB using native DPAPI", () => {
  const dbKey = "42".repeat(32);
  const db = join(dir, "history.db");
  new HubDB(db, dbKey).close();
  const env = { ...process.env, RA_DATA_DIR: dir, RA_SECRET_BACKEND: "dpapi", TACIT_LANGUAGE: "en" };
  const cli = join(import.meta.dir, "../src/cli.ts");
  const restore = (key: string) => spawnSync(process.execPath, [cli, "keys", "import-db-key"], {
    env, input: key + "\n", encoding: "utf8", windowsHide: true,
  });
  const rejected = restore("43".repeat(32));
  expect(rejected.status).toBe(1);
  expect(rejected.stderr.trim()).toBe("The supplied key could not open the existing history.db. Import stopped.");
  expect(existsSync(join(dir, DPAPI_FILE))).toBe(false);
  const restored = restore(dbKey);
  expect(restored.status).toBe(0);
  expect(restored.stderr).toBe("");
  expect(restored.stdout.trim()).toBe("Imported the database key into secrets.enc.");
  expect(openSecretStore({ env }).read("db-key")).toBe(dbKey);
}, 15_000);

test("the exported root restores the sealed store and database under a different Windows user", () => {
  const env = { RA_DATA_DIR: dir, RA_PORT: "0" };
  const run = dpapiRunner("old-user");
  const destination = join(dir, "restored");
  mkdirSync(destination);
  const original = openSecretStore({ env, platform: "win32", runDpapi: run });
  const config = loadConfig(env, original);
  new HubDB(join(dir, "history.db"), config.dbKey).close();
  original.write("device-key", "03".repeat(32));
  const backup = exportKeysForBackend(env, "win32", run);
  expect(backup.missing).toEqual([]);
  const root = backup.text.split("\n")[1]!;
  expect(root).toMatch(/^[0-9a-f]{64}$/);
  for (const name of [SECRETS_FILE, "history.db"]) copyFileSync(join(dir, name), join(destination, name));
  const restore = dpapiRunner("new-user");
  expect(() => importDpapiMasterKey("01".repeat(32), destination, restore)).toThrow();
  expect(existsSync(join(destination, DPAPI_FILE))).toBe(false);
  importDpapiMasterKey(root, destination, restore);
  importDpapiMasterKey(root, destination, restore);
  const recovered = openSecretStore({ env, dataDir: destination, platform: "win32", runDpapi: restore });
  expect(recovered.read("db-key")).toBe(config.dbKey);
  expect(recovered.read("device-key")).toBe("03".repeat(32));
});
