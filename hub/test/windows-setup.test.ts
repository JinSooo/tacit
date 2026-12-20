import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PORT } from "../src/hub-json.ts";
import { parseWindowsSetupArgs, setupWindows, windowsDistillEnabled, type WindowsSetupOptions } from "../src/setup.ts";
import { readWindowsDevice } from "../src/windows-device.ts";
import { HubDB, openHistoryReadOnly, verifyDbKey } from "../src/db.ts";
import { loadConfig } from "../src/config.ts";
import { base32 } from "../src/devices/envelope.ts";
import { fixture } from "./helpers.ts";

let root: string, data: string, options: WindowsSetupOptions;
const readJSON = (file: string) => JSON.parse(readFileSync(join(data, file), "utf8"));
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "tacit-windows-setup-"));
  const runtime = join(root, "runtime"), bun = join(root, "bun.exe");
  data = join(root, "data");
  for (const dir of [join("hub", "src"), "plugins", "packages", "node_modules"]) mkdirSync(join(runtime, dir), { recursive: true });
  writeFileSync(join(runtime, "hub", "src", "cli.ts"), "");
  writeFileSync(bun, "");
  options = {
    runtime, bun, version: "0.1.0", platform: "win32", bunVersion: "1.4.5",
    env: { RA_DATA_DIR: data, RA_PORT: "0", LocalAppData: "C:\\Fixture\\Local" }, home: root,
    // The platform runner is exercised separately. Here we use the real sealed store and database.
    runDpapi: (_command, _args, input) => ({ status: 0, stdout: input }),
    probePort: async port => port,
    isCliFile: file => file === "C:\\Fixture\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe",
    relocate: () => [],
    log: () => {},
  };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("Windows setup parses the launcher contract and rejects incomplete or duplicate flags", () => {
  const { runtime, bun, version } = options;
  const args = ["--windows-runtime", runtime, "--bun", bun, "--version", version];
  expect(parseWindowsSetupArgs([...args, "--install", "--no-distill"])).toEqual({ runtime, bun, version, install: true, noDistill: true });
  expect(() => parseWindowsSetupArgs(args.slice(0, -1))).toThrow();
  expect(() => parseWindowsSetupArgs([...args, "--bun", bun])).toThrow();
});

test("Windows setup rejects old Bun before touching the data directory", async () => {
  for (const bunVersion of ["1.3.14", "1.4.4", "1.4.5-canary.1"]) {
    await expect(setupWindows({ ...options, bunVersion })).rejects.toMatchObject({ reason: "bun_too_old" });
  }
  expect(existsSync(data)).toBe(false);
});

test("Windows setup initializes encrypted history, model selection, device and runtime configuration", async () => {
  const calls: string[][] = [];
  const run = (overrides: Partial<WindowsSetupOptions> = {}) =>
    setupWindows({ ...options, relocate(runtime, bun, home) { calls.push([runtime, bun, home]); return []; }, ...overrides });
  expect(await run({ noDistill: true })).toEqual({ full: true, restarted: false });
  const config = loadConfig(options.env, undefined, { platform: "win32", runDpapi: options.runDpapi });
  expect(config.mode).toBe("mac");
  expect(verifyDbKey(join(data, "history.db"), config.dbKey)).toBe(true);
  expect(existsSync(join(data, "logs", "setup.log"))).toBe(true);
  expect(existsSync(join(data, "token"))).toBe(true);
  expect(existsSync(join(data, "agent-token"))).toBe(true);
  const device = readWindowsDevice(data);
  expect(device).toMatch(/^win-[a-z2-7]{8}$/);
  expect(readJSON("windows-device.json")).toEqual({ device });
  expect(readJSON("collector.json")).toEqual({ repo: options.runtime, bun: options.bun });
  expect(readJSON("app-setup.json")).toEqual({ app: options.runtime, version: options.version, distill: false });
  expect(windowsDistillEnabled(data)).toBe(false);
  expect(readJSON("models.json").tiers.minute.provider).toBe("codex-cli");
  expect(calls).toEqual([[options.runtime, options.bun, root]]);
  writeFileSync(join(data, "collector.json"), JSON.stringify({ ...readJSON("collector.json"), keep: 42 }));
  writeFileSync(join(data, "models.json"), "{}");
  expect((await run()).full).toBe(false);
  expect(windowsDistillEnabled(data)).toBe(false);
  expect((await run({ version: "0.2.0", install: true })).full).toBe(true);
  expect(readJSON("collector.json").keep).toBe(42);
  expect(readJSON("models.json")).toEqual({});
  expect(readWindowsDevice(data)).toBe(device);
  expect(windowsDistillEnabled(data)).toBe(true);
  expect(calls).toHaveLength(2);
  await run({ install: true, noDistill: true });
  expect(windowsDistillEnabled(data)).toBe(false);
});

test.skipIf(process.platform !== "win32")("Windows setup migrates encrypted history beside an existing install", async () => {
  const install = join(root, "TaCiT"), program = join(install, "Tacit.exe");
  const legacy = join(root, "record-anything"), target = join(root, "tacit-data");
  mkdirSync(install);
  writeFileSync(program, "installed program");
  const configOptions = { platform: "win32" as const, runDpapi: options.runDpapi };
  const { dbKey } = loadConfig({ RA_DATA_DIR: legacy }, undefined, configOptions);
  const record = fixture({ source: "manual.note", body: "The greenhouse is ready." });
  const oldDb = new HubDB(join(legacy, "history.db"), dbKey);
  try {
    expect(oldDb.ingest([record]).accepted).toBe(1);
  } finally {
    oldDb.close();
  }

  const run = () => setupWindows({ ...options, env: { LOCALAPPDATA: root, RA_PORT: "0" } });
  for (const full of [true, false]) {
    expect(await run()).toEqual({ full, restarted: false });
    expect(existsSync(legacy)).toBe(false);
    const db = openHistoryReadOnly(join(target, "history.db"), dbKey);
    try {
      expect(db.prepare("SELECT id, body FROM records").all()).toEqual([{ id: record.id, body: record.body }]);
    } finally {
      db.close();
    }
    expect(readFileSync(program, "utf8")).toBe("installed program");
    expect(existsSync(join(install, "history.db"))).toBe(false);
  }
});

test("Windows first setup prefers Claude from mixed-case Path, native install, or npm over Codex", async () => {
  for (const claude of ["C:\\Custom\\claude.CMD", "C:\\Fixture\\.local\\bin\\claude.exe", "C:\\Roaming\\npm\\claude.cmd"]) {
    const dir = join(data, String(claude.length));
    const lookup: string[] = [];
    await setupWindows({ ...options, env: { ...options.env, RA_DATA_DIR: dir,
      Path: "C:\\Custom", Pathext: ".CMD;.EXE", UserProfile: "C:\\Fixture", AppData: "C:\\Roaming" },
      isCliFile: file => { lookup.push(file); return file === claude || options.isCliFile!(file); } });
    expect(lookup).toContain(claude);
    expect(existsSync(join(dir, "models.json"))).toBe(false);
  }
});

test("Windows setup chooses a fallback for the default port and preserves an occupied fixed port", async () => {
  const probePort = async (port: number) => port === DEFAULT_PORT ? null : port;
  await setupWindows({ ...options, env: { RA_DATA_DIR: data, RA_LAN_PORT: "0" }, probePort });
  expect(readJSON("hub.json").port).toBe(47825);
  writeFileSync(join(data, "hub.json"), JSON.stringify({ port: DEFAULT_PORT, timezone: "UTC" }));
  await expect(setupWindows({ ...options, env: { RA_DATA_DIR: data }, probePort, install: true })).rejects.toMatchObject({ reason: "port_in_use" });
  expect(readJSON("hub.json")).toEqual({ port: DEFAULT_PORT, timezone: "UTC" });
});

test("Windows setup leaves the frozen local library closed while this computer uses another backend", async () => {
  await setupWindows(options);
  const hubKey = Buffer.alloc(32, 7), id = base32(createHash("sha256").update(hubKey).digest().subarray(0, 16));
  writeFileSync(join(data, "hub-binding.json"), JSON.stringify({ version: 1, generation: 1, target: "remote", phase: "committed",
    remote: { hub_id: id, hub_pk: hubKey.toString("base64url"), dir: `remote-${id}` } }), { mode: 0o600 });
  const library = readFileSync(join(data, "history.db"));
  const probes: number[] = [];
  const updated = { ...options, version: "0.2.0", env: { ...options.env, RA_PORT: "47823" },
    probePort: async (port: number) => { probes.push(port); return null; } };
  expect(await setupWindows(updated)).toEqual({ full: true, restarted: false });
  expect(probes).toEqual([]);
  expect(readFileSync(join(data, "history.db")).equals(library)).toBe(true);
  expect(readJSON("app-setup.json").version).toBe("0.2.0");
});

test("Windows setup says the disk is full instead of blaming the database, and keeps the library", async () => {
  await setupWindows(options);
  const { dbKey } = loadConfig(options.env, undefined, { platform: "win32", runDpapi: options.runDpapi });
  const file = join(data, "history.db"), old = new HubDB(file, dbKey);
  old.db.exec("PRAGMA user_version=18"); // Any library that needs an upgrade.
  old.close();
  const library = readFileSync(file);
  const copy = spyOn(fs, "copyFileSync").mockImplementation(() => { throw Object.assign(new Error("synthetic"), { code: "ENOSPC" }); });
  try {
    await expect(setupWindows({ ...options, version: "0.2.0" })).rejects.toMatchObject({ reason: "disk_full" });
  } finally { copy.mockRestore(); }
  expect(readFileSync(file).equals(library)).toBe(true);
});
