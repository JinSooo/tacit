import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionDirectories } from "../../plugins/agent-sessions/adapter-fixture.ts";
import type { State } from "../../plugins/agent-sessions/main.ts";
import { HubDB } from "../src/db.ts";
import * as fileOperations from "../src/file-operations.ts";
import { jsonLines } from "../src/jsonl.ts";
import { runPlugin, type PluginStdioTransport } from "../src/run-plugin.ts";
import { openSessionCheckpoint } from "../src/session-checkpoint.ts";
import { openSecretStore } from "../src/secrets/index.ts";

const MINUTE = 60_000;
const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000 - 3_600_000;
const pendingText = "synthetic pending conversation in a fictional workshop";
const syntheticToken = "sk-synthetic_123456789012345";
const account = "session-checkpoint-key";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function setup() {
  const root = fs.mkdtempSync(join(tmpdir(), "ra-session-checkpoint-"));
  const dataDir = join(root, "data");
  const stateDir = join(dataDir, "plugins", "agent-sessions");
  const stateFile = join(stateDir, "state.json");
  const pendingFile = join(stateDir, "pending.jsonl");
  const masterKey = join(root, "master-key");
  fs.writeFileSync(masterKey, Buffer.alloc(32, 0x42), { mode: 0o600 });
  const directories = sessionDirectories(root);
  const overrides = Object.fromEntries(Object.entries(directories).map(([key, value]) => [
    `RA_${key.replace(/Dir$/, "").toUpperCase()}_DIR`, value,
  ]));
  const env = { ...overrides, RA_DATA_DIR: dataDir, RA_SECRET_BACKEND: "sealed-file", RA_MASTER_KEY_FILE: masterKey };
  const clock = join(root, "clock.ts");
  fs.writeFileSync(clock, 'Date.now = () => Number(process.env.RA_TEST_SESSION_NOW);\n');
  const command = [process.execPath, "--preload", clock, join(import.meta.dir, "../../plugins/agent-sessions/main.ts")];
  const db = new HubDB(join(root, "synthetic-receiver.db"), "synthetic-db-key-0123456789");
  cleanup.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const folder = join(directories.claudeDir, "projects", "example");
  fs.mkdirSync(folder, { recursive: true });
  const source = join(folder, "session.jsonl");
  const append = (text: string, minute: number, modified = minute) => {
    fs.appendFileSync(source, JSON.stringify({
      type: "user", sessionId: "synthetic-session", timestamp: new Date(hour + minute * MINUTE).toISOString(),
      message: { role: "user", content: [{ type: "text", text }] },
    }) + "\n");
    fs.utimesSync(source, (hour + modified * MINUTE) / 1000, (hour + modified * MINUTE) / 1000);
  };
  const run = (minute: number, options: Partial<Parameters<typeof runPlugin>[0]> = {}) =>
    runPlugin({ db, dataDir, name: "agent-sessions", command, ...options,
      env: { ...env, RA_TEST_SESSION_NOW: String(hour + minute * MINUTE), ...options.env } });
  const stored = () => db.db.prepare("SELECT device, source_ref, body, title, sensitivity, redactions FROM records ORDER BY source_ref").all();
  const inspect = () => {
    const store = openSessionCheckpoint(stateDir, { dataDir, env });
    try { return JSON.parse(store.input()) as State; }
    finally { store.close(); }
  };
  return { root, stateDir, stateFile, pendingFile, dataDir, command, masterKey, env, source, append, run, stored, inspect, db };
}

test("waiting session text is redacted and encrypted, then delivered once even after the source disappears", async () => {
  const s = setup();
  s.append(`${syntheticToken} ${pendingText}`, 1);
  expect(await s.run(2)).toMatchObject({ accepted: 0, stateWritten: true });
  const raw = fs.readFileSync(s.stateFile, "utf8");
  expect(JSON.parse(raw)).toMatchObject({ version: 3, sealed: expect.any(String) });
  expect(raw).not.toContain(pendingText);
  expect(raw).not.toContain(syntheticToken);
  const state = s.inspect();
  expect(state.files[s.source]!.offset).toBe(fs.statSync(s.source).size);
  expect(state.sessions["claude:synthetic-session"]!.buckets[String(hour)]!.messages).toEqual([
    { role: "user", time: hour + MINUTE, text: `[已脱敏:OpenAI] ${pendingText}`, redactions: 1 },
  ]);
  fs.unlinkSync(s.source);
  expect(await s.run(4)).toMatchObject({ accepted: 1, stateWritten: true });
  expect(await s.run(5)).toMatchObject({ accepted: 0, duplicates: 0 });
  expect(s.stored()).toEqual([expect.objectContaining({
    source_ref: `synthetic-session#${new Date(hour).toISOString()}`,
    body: `[我] [已脱敏:OpenAI] ${pendingText}`, sensitivity: "redacted",
  })]);
  expect(JSON.stringify(s.stored())).not.toContain(syntheticToken);
  expect(fs.existsSync(s.pendingFile)).toBe(false);
});

test("an unavailable key store keeps progress untouched; a lost or wrong key restarts from the session files", async () => {
  const s = setup();
  s.append(pendingText, 1);
  const failure = { exitCode: 1, failure: "storage", warnings: ["session_state_key"], accepted: 0, stateWritten: false };
  expect(await s.run(2, { env: { RA_MASTER_KEY_FILE: join(s.root, "missing-key") } })).toMatchObject(failure);
  const baseline = JSON.parse(fs.readFileSync(s.stateFile, "utf8"));
  expect(baseline).toEqual({ version: 3, since: expect.any(Number) });
  expect(fs.existsSync(s.pendingFile)).toBe(false);
  expect(await s.run(2)).toMatchObject({ accepted: 0, stateWritten: true });
  const sealed = fs.readFileSync(s.stateFile, "utf8");
  const secretStore = openSecretStore({ env: s.env, dataDir: s.dataDir });
  const nextText = "synthetic note appended during the key outage";
  s.append(nextText, 3);
  // The store cannot answer: nothing is replaced and the ciphertext stays as it was.
  expect(await s.run(4, { env: { RA_MASTER_KEY_FILE: join(s.root, "missing-key") } })).toMatchObject(failure);
  expect(fs.readFileSync(s.stateFile, "utf8")).toBe(sealed);
  // The store answers and the key is gone: the old progress can never be read again.
  secretStore.remove(account);
  expect(await s.run(5)).toMatchObject({ exitCode: 0, stateWritten: true });
  expect(secretStore.has(account)).toBe(true);
  expect(fs.readFileSync(s.stateFile, "utf8")).not.toBe(sealed);
  // A different key no longer authenticates the progress either.
  secretStore.write(account, "a3".repeat(32));
  expect(await s.run(6)).toMatchObject({ exitCode: 0 });
  expect(await s.run(7)).toMatchObject({ exitCode: 0 });
  expect(s.stored()).toEqual([expect.objectContaining({ body: `[我] ${pendingText}\n\n[我] ${nextText}` })]);
  expect(await s.run(8)).toMatchObject({ accepted: 0, duplicates: 0 });
});

test("a damaged pending batch is dropped and its messages are read again from the session file", async () => {
  const s = setup();
  s.append(pendingText, 1);
  expect(await s.run(2)).toMatchObject({ accepted: 0, stateWritten: true });
  const store = openSessionCheckpoint(s.stateDir, { dataDir: s.dataDir, env: s.env });
  const state = JSON.parse(store.input()) as State;
  const staged = store.stage();
  staged.record({ id: "0".repeat(26), schema: 1, device: "synthetic", source: "claude.session", source_ref: "synthetic-damaged",
    kind: "span", t_start: new Date(hour).toISOString(), t_end: new Date(hour + MINUTE).toISOString(), context: {},
    title: "synthetic", body: "synthetic body", capture: { method: "file" }, sensitivity: "normal" } as never);
  expect(staged.publish(state)).toBe(false);
  store.close();
  const lines = fs.readFileSync(s.pendingFile, "utf8").split("\n");
  lines[1] = lines[1]!.slice(0, -8) + "AAAAAAAA";
  fs.writeFileSync(s.pendingFile, lines.join("\n"));
  expect(await s.run(4)).toMatchObject({ exitCode: 0, accepted: 1 });
  expect(fs.existsSync(s.pendingFile)).toBe(false);
  expect(s.stored()).toEqual([expect.objectContaining({ body: `[我] ${pendingText}` })]);
});

test("a disconnected stdio receiver preserves the encrypted batch until the connection recovers", async () => {
  const s = setup();
  s.append(pendingText, 1);
  const disconnected: PluginStdioTransport = { input: (async function* () {})(), write() {} };
  expect(await s.run(4, { db: undefined, transport: "stdio", stdio: disconnected })).toMatchObject({
    failure: "storage", accepted: 0, rejected: 1, stateWritten: false,
  });
  expect(fs.existsSync(s.stateFile)).toBe(false);
  expect(fs.readFileSync(s.pendingFile, "utf8")).not.toContain(pendingText);
  fs.unlinkSync(s.source);
  expect(await s.run(5)).toMatchObject({ accepted: 1, stateWritten: true });
  expect(s.stored()).toEqual([expect.objectContaining({ body: `[我] ${pendingText}` })]);
  expect(fs.existsSync(s.pendingFile)).toBe(false);
});

test("a killed runner replays the frozen batch after lost ACK before sending a late earlier message", async () => {
  const s = setup();
  s.append(pendingText, 2);
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "run-plugin", "agent-sessions",
    "--transport", "stdio", "--", ...s.command], {
    env: { ...s.env, RA_TEST_SESSION_NOW: String(hour + 5 * MINUTE) },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  try {
    const lines = jsonLines(child.stdout);
    const input = await lines.next();
    expect(input.done).toBe(false);
    const request = JSON.parse(input.value!);
    expect(request.type).toBe("ingest");
    expect(s.db.ingest(request.records).accepted).toBe(1);
    expect(fs.existsSync(s.pendingFile)).toBe(true);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
  }
  const late = "synthetic late event with an earlier timestamp";
  s.append(late, 1, 6);
  expect(await s.run(9)).toMatchObject({ accepted: 1, duplicates: 1, stateWritten: true });
  const ref = `synthetic-session#${new Date(hour).toISOString()}`;
  expect(s.stored()).toEqual([
    expect.objectContaining({ source_ref: ref, body: `[我] ${pendingText}` }),
    expect.objectContaining({ source_ref: `${ref}#2`, body: `[我] ${late}` }),
  ]);
  expect(await s.run(10)).toMatchObject({ accepted: 0, duplicates: 0 });
});

function legacyState(text = pendingText) {
  return {
    version: 2, since: hour, replaySince: hour, files: {},
    sessions: {
      "claude:synthetic-session": {
        id: "synthetic-session", provider: "claude", cwd: null, mtime: hour + MINUTE, seen: {},
        buckets: { [hour]: { part: 4, messages: [{ role: "user", time: hour + MINUTE, text }] } },
      },
    },
  };
}

test("legacy migration keeps the newest complete checkpoint and removes old cleartext after commit", async () => {
  const s = setup();
  fs.mkdirSync(s.stateDir, { recursive: true });
  fs.writeFileSync(s.stateFile, JSON.stringify(legacyState("old synthetic placeholder")));
  fs.utimesSync(s.stateFile, hour / 1000, hour / 1000);
  const leftover = join(s.stateDir, ".state-123-0123456789abcdef.tmp");
  fs.writeFileSync(leftover, JSON.stringify(legacyState(`${syntheticToken} ${pendingText}`)));
  expect(await s.run(2)).toMatchObject({ accepted: 0, stateWritten: true });
  expect(fs.existsSync(leftover)).toBe(false);
  const migrated = fs.readFileSync(s.stateFile, "utf8");
  expect(JSON.parse(migrated)).toMatchObject({ version: 3, sealed: expect.any(String) });
  expect(migrated).not.toContain(pendingText);
  expect(migrated).not.toContain(syntheticToken);
  expect(await s.run(4)).toMatchObject({ accepted: 1, stateWritten: true });
  expect(s.stored()).toEqual([expect.objectContaining({
    source_ref: `synthetic-session#${new Date(hour).toISOString()}#5`,
    body: `[我] [已脱敏:OpenAI] ${pendingText}`,
  })]);
});

test("failure between syncing and replacing the migrated state keeps the original recoverable", async () => {
  const s = setup();
  fs.mkdirSync(s.stateDir, { recursive: true });
  const old = JSON.stringify(legacyState());
  fs.writeFileSync(s.stateFile, old);
  const replace = fileOperations.replaceFile;
  let reachedCommit = false;
  const fail = spyOn(fileOperations, "replaceFile").mockImplementation((from, to) => {
    if (to === s.stateFile) {
      reachedCommit = true;
      expect(fs.readFileSync(from, "utf8")).not.toContain(pendingText);
      throw new Error("synthetic replacement failure");
    }
    return replace(from, to);
  });
  try {
    expect(await s.run(4)).toMatchObject({
      exitCode: 1, accepted: 0, stateWritten: false, warnings: ["session_state_storage"],
    });
  } finally { fail.mockRestore(); }
  expect(reachedCommit).toBe(true);
  expect(fs.readFileSync(s.stateFile, "utf8")).toBe(old);
  expect(fs.readdirSync(s.stateDir).sort()).toEqual(["state.json", "state.lock"]);
  expect(await s.run(4)).toMatchObject({ accepted: 1, stateWritten: true });
  expect(s.stored()).toEqual([expect.objectContaining({ body: `[我] ${pendingText}` })]);
});

test("Windows built-in stdio runner reopens the checkpoint with the DPAPI-backed store", async () => {
  const s = setup();
  s.append(pendingText, 1);
  const transform = (input: string) => Buffer.from(Buffer.from(input, "base64").map(byte => byte ^ 0x95)).toString("base64");
  let protectedKeys = 0, unprotectedKeys = 0;
  let response = "";
  const stdio: PluginStdioTransport = {
    input: { async *[Symbol.asyncIterator]() { yield response; } },
    write(line) {
      const request = JSON.parse(line);
      response = JSON.stringify({ type: "ingest_result", id: request.id, ok: true, result: s.db.ingest(request.records) }) + "\n";
    },
  };
  const options = {
    db: undefined, platform: "win32" as const, device: "win-abcd2345", transport: "stdio" as const, stdio,
    env: { RA_SECRET_BACKEND: "dpapi" },
    sessionSecrets: { runDpapi(_command: string, args: string[], input: string) {
      if (args[3]?.includes("::Protect(")) protectedKeys++;
      else unprotectedKeys++;
      return { status: 0, stdout: transform(input) };
    } },
  };
  expect(await s.run(2, options)).toMatchObject({ accepted: 0, stateWritten: true });
  expect(fs.readFileSync(s.stateFile, "utf8")).not.toContain(pendingText);
  expect(await s.run(4, options)).toMatchObject({ accepted: 1, stateWritten: true });
  expect(protectedKeys).toBe(1);
  expect(unprotectedKeys).toBe(1);
  expect(s.stored()).toEqual([expect.objectContaining({ device: "win-abcd2345", body: `[我] ${pendingText}` })]);
});
