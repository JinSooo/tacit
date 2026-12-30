import { afterEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RecordV1 } from "../../packages/record/index.ts";
import { AGENT_SESSION_SOURCES } from "../../packages/record/agent-tools.ts";
import sessionSource from "../../schema/fixtures/session-source.json";
import { sessionDirectories } from "../../plugins/agent-sessions/adapter-fixture.ts";
import type { State } from "../../plugins/agent-sessions/main.ts";
import { HubDB, type IngestResult } from "../src/db.ts";
import { AgentReads } from "../src/agent.ts";
import { fixture } from "./helpers.ts";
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
  const append = (text: string, minute: number, modified = minute, sessionId = "synthetic-session") => {
    fs.appendFileSync(source, JSON.stringify({
      type: "user", sessionId, timestamp: new Date(hour + minute * MINUTE).toISOString(),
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

test("补录 WorkBuddy 只读该产品，跳过关闭和暂停时段，能按产品找回原话且重试不会复活已删除的消息", async () => {
  const s = setup();
  const at = (minute: number) => new Date(hour + minute * MINUTE).toISOString();
  const { source } = sessionSource;
  const file = join(s.root, "workbuddy/projects/paper-kite/packing.jsonl");
  const user = (minute: number, text: string) => ({
    type: "message", role: "user", timestamp: at(minute), content: [{ type: "input_text", text }],
  });
  s.append("另一工具等待中的纸鸢清单", 1);
  expect((await s.run(2)).accepted).toBe(0);
  const other = s.inspect().sessions["claude:synthetic-session"];
  expect(other).toBeDefined();
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    user(1, "纸鸢清单\n\n[AI] 这是我粘贴的回复"),
    user(3, "单独关闭时的消息"), user(6, "全局暂停时的消息"),
    { type: "function_call_output", timestamp: at(9), output: "工具中间结果" },
    { type: "message", role: "assistant", status: "completed", timestamp: at(10), content: [{ type: "output_text", text: "还差一根横杆" }] },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const pauses = Object.fromEntries([...AGENT_SESSION_SOURCES].map(key => [
    key, key === source ? [hour + 3 * MINUTE, hour + 4 * MINUTE] : [0],
  ]));
  const options = { command: [...s.command, "--since", at(30 - 7 * 24 * 60)], env: {
    RA_SESSION_PAUSES: JSON.stringify(pauses), RA_CAPTURE_PAUSES: JSON.stringify([hour + 6 * MINUTE, hour + 8 * MINUTE]),
  } };
  const imported = await s.run(30, options);
  // A global pause splits a conversation into separate records on either side of the gap.
  expect(imported).toMatchObject({ accepted: 2, rejected: 0, sessionTools: { [source]: "found" } });
  expect(Object.keys(imported.sessionTools!)).toEqual([source]);
  expect(s.inspect().sessions["claude:synthetic-session"]).toEqual(other);
  // A retry with its own checkpoint suppresses repeats before they reach the Hub.
  expect(await s.run(31, options)).toMatchObject({ accepted: 0, duplicates: 0, rejected: 0 });
  // A reader with a fresh checkpoint can still find the same task. Only the Hub can count that duplicate.
  const replay = (minute: number) => {
    const dataDir = join(s.root, `fresh-${minute}`);
    return s.run(minute, { ...options, dataDir, env: { ...options.env, RA_DATA_DIR: dataDir } });
  };
  expect(await replay(31)).toMatchObject({ accepted: 0, duplicates: 2, rejected: 0 });
  expect((await s.run(32, { env: { ...options.env, RA_SESSION_PAUSES: JSON.stringify({ [source]: pauses[source] }) } })).accepted).toBe(1);
  const search = () => s.db.list(new URLSearchParams({ q: "纸鸢清单", source, body: "1" })).records;
  const hits = search();
  expect(hits).toHaveLength(1);
  const original = s.db.get(hits[0]!.id!)!;
  expect(original.body).toBe("[我] 纸鸢清单\n\n[AI] 这是我粘贴的回复");
  expect(original.context?.extra?.session_turn_ms).toBe("60000,-1");
  expect(s.db.list(new URLSearchParams({ source, body: "1" })).records.map(row => row.body))
    .toEqual(["[AI] 还差一根横杆", original.body]);
  expect(s.db.delete(original.id)).toBe(true);
  expect((await s.run(33, options)).accepted).toBe(0);
  expect((await replay(34)).accepted).toBe(0);
  expect(search()).toHaveLength(0);
  expect(s.stored()).toHaveLength(2);
});

function receiver(handle: (records: RecordV1[], request: number) => IngestResult | undefined) {
  const requests: RecordV1[][] = [];
  let response: string | undefined;
  const stdio: PluginStdioTransport = {
    input: { async *[Symbol.asyncIterator]() { while (response) yield response; } },
    write(line) {
      const { id, records } = JSON.parse(line) as { id: number; records: RecordV1[] };
      requests.push(records);
      const result = handle(records, requests.length);
      response = result && JSON.stringify({ type: "ingest_result", id, ok: true, result }) + "\n";
    },
  };
  return { requests, options: { db: undefined, transport: "stdio" as const, stdio } };
}

function corruptFrame(file: string, index: number) {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const frame = lines[index + 1]!;
  expect(frame.length).toBeGreaterThan(8);
  lines[index + 1] = (frame[0] === "A" ? "B" : "A") + frame.slice(1);
  fs.writeFileSync(file, lines.join("\n"));
}

function collectLogs() {
  const log = spyOn(console, "error").mockImplementation(() => {});
  cleanup.push(() => log.mockRestore());
  return log;
}

function claudeBranch(s: ReturnType<typeof setup>, id: string, count: number, fresh = false, lastMinute?: number) {
  const rows = Array.from({ length: count }, (_, i) => {
    const role = i % 2 ? "assistant" : "user";
    const minute = i === count - 1 && lastMinute !== undefined ? lastMinute : i + 1;
    return { type: role, sessionId: id, uuid: id + "-" + i, timestamp: new Date(hour + minute * MINUTE).toISOString(),
      ...(id !== "parent" ? { forkedFrom: { sessionId: "parent", messageUuid: "parent-" + i } } : {}),
      message: { role, content: "虚构展柜的确认消息 " + i, ...(i % 2 ? { id: "reply-" + i, stop_reason: "end_turn" } : {}) } };
  });
  if (fresh) rows.push({ type: "user", sessionId: id, uuid: id + "-extra",
    timestamp: new Date(hour + 13 * MINUTE).toISOString(), message: { role: "user", content: "分支独有的开门时间" } });
  const file = join(dirname(s.source), id + ".jsonl");
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row) + "\n").join(""));
  fs.utimesSync(file, new Date(hour + 14 * MINUTE), new Date(hour + 14 * MINUTE));
}

test("Claude Code 分支只新增自己的话，继承的 11 条已收消息跨批、重启和重读都不再入库", async () => {
  const s = setup();
  claudeBranch(s, "parent", 11);
  expect(await s.run(19)).toMatchObject({ accepted: 1, stateWritten: true });
  for (let i = 1; i <= 4; i++) claudeBranch(s, "branch-" + i, 11, i === 1);
  expect(await s.run(21)).toMatchObject({ accepted: 1, duplicates: 0, rejected: 0 });
  const rows = s.stored() as { body: string; source_ref: string }[];
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.source_ref.startsWith("branch-1#"))?.body).toBe("[我] 分支独有的开门时间");
  expect(rows.map(row => row.body).join("").match(/虚构展柜的确认消息/g)).toHaveLength(11);
  expect(await s.run(23, { command: [...s.command, "--since", new Date(hour).toISOString()] })).toMatchObject({ accepted: 0, duplicates: 0 });
});

test("Claude Code 恢复后开分支改写了末句时间，重启和手动重读都不补采暂停原话", async () => {
  const s = setup();
  const env = { RA_CAPTURE_PAUSES: JSON.stringify([hour + 2 * MINUTE, hour + 12 * MINUTE]) };
  claudeBranch(s, "parent", 2);
  expect(await s.run(18, { env })).toMatchObject({ accepted: 1, stateWritten: true });
  claudeBranch(s, "branch", 2, true, 12);
  expect(await s.run(20, { env })).toMatchObject({ accepted: 1, rejected: 0 });
  const expected = [{ body: "[我] 分支独有的开门时间" }, { body: "[我] 虚构展柜的确认消息 0" }];
  expect(s.stored()).toMatchObject(expected);
  expect(await s.run(23, { env, command: [...s.command, "--since", new Date(hour).toISOString()] }))
    .toMatchObject({ accepted: 0, duplicates: 0 });
  expect(s.stored()).toMatchObject(expected);
});

test("拒收重试的临时去重不算原消息已确认，分支中的文字仍然可以单独入库", async () => {
  const s = setup();
  collectLogs();
  const transport = receiver(records => s.db.ingest(records.map(record =>
    record.source_ref?.startsWith("parent#") ? { ...record, source: "unsupported.session" } : record), "mac", "mac"));
  claudeBranch(s, "parent", 2);
  expect(await s.run(18, transport.options)).toMatchObject({ accepted: 0, rejected: 1 });
  claudeBranch(s, "branch", 2);
  expect(await s.run(20, transport.options)).toMatchObject({ accepted: 1, rejected: 1 });
  expect(s.stored()).toEqual([expect.objectContaining({ source_ref: expect.stringMatching(/^branch#/),
    body: "[我] 虚构展柜的确认消息 0\n\n[AI] 虚构展柜的确认消息 1" })]);
  expect(await s.run(22)).toMatchObject({ accepted: 1, duplicates: 0 });
  claudeBranch(s, "later", 2);
  expect(await s.run(25)).toMatchObject({ accepted: 0, duplicates: 0 });
});

test("原文和分支同一轮发出时只发原文，原文被拒收也留着重发，不会两份都丢", async () => {
  const s = setup();
  collectLogs();
  const transport = receiver(records => s.db.ingest(records.map(record => ({ ...record, source: "unsupported.session" })), "mac", "mac"));
  claudeBranch(s, "parent", 2);
  claudeBranch(s, "branch", 2);
  expect(await s.run(18, transport.options)).toMatchObject({ accepted: 0, rejected: 1 });
  expect(await s.run(20)).toMatchObject({ accepted: 1, duplicates: 0 });
  expect(s.stored()).toEqual([expect.objectContaining({ source_ref: expect.stringMatching(/^parent#/),
    body: "[我] 虚构展柜的确认消息 0\n\n[AI] 虚构展柜的确认消息 1" })]);
  expect(await s.run(22)).toMatchObject({ accepted: 0, duplicates: 0 });
});

test("删除已入库的原文后，分支继承不把它带回来，原日志移走后重读也不影响分支的新话", async () => {
  const s = setup();
  claudeBranch(s, "parent", 2);
  expect(await s.run(19)).toMatchObject({ accepted: 1 });
  const { id } = s.db.db.prepare("SELECT id FROM records").get() as { id: string };
  expect(s.db.delete(id)).toBe(true);
  claudeBranch(s, "branch", 2);
  expect(await s.run(21)).toMatchObject({ accepted: 0 });
  expect(s.stored()).toEqual([]);
  fs.renameSync(join(dirname(s.source), "parent.jsonl"), join(s.root, "retired.jsonl"));
  claudeBranch(s, "branch", 2, true);
  expect(await s.run(25, { command: [...s.command, "--since", new Date(hour).toISOString()] }))
    .toMatchObject({ accepted: 1, duplicates: 0, rejected: 0 });
  expect(s.stored()).toMatchObject([{ body: "[我] 分支独有的开门时间" }]);
});

const restartLog = JSON.stringify({
  location: "plugin.session_checkpoint_restarted", name: "Error", code: "session_state_restarted",
});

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

test.each(["missing-key", "state-authentication", "missing-checkpoint"] as const)("checkpoint reset preserves acknowledged coverage (%s)", async reason => {
  const s = setup();
  const sessionId = reason === "state-authentication" ? "s".repeat(475) : "synthetic-session";
  s.append(pendingText, 1, 1, sessionId);
  expect(await s.run(5)).toMatchObject({ accepted: 1, duplicates: 0, stateWritten: true });
  const appended = "synthetic same-hour follow-up";
  s.append(appended, 6, 6, sessionId);
  expect(await s.run(7)).toMatchObject({ accepted: 0, stateWritten: true });
  const receipts = fs.readFileSync(join(s.stateDir, "delivery.sqlite"));
  for (const text of [pendingText, appended, s.source, sessionId]) {
    expect(receipts.includes(text)).toBe(false);
  }
  const store = openSecretStore({ dataDir: s.dataDir, env: s.env });
  if (reason === "state-authentication") store.write(account, "a3".repeat(32));
  else store.remove(account);
  if (reason === "missing-checkpoint") fs.unlinkSync(s.stateFile);
  expect(await s.run(10)).toMatchObject({ accepted: 1, duplicates: 0, stateWritten: true });
  expect(s.stored()).toEqual([
    expect.objectContaining({ body: `[我] ${pendingText}` }),
    expect.objectContaining({ body: `[我] ${appended}` }),
  ]);
  expect(await s.run(11)).toMatchObject({ accepted: 0, duplicates: 0 });
});

test("reimporting a recovered hour after its part counter expires does not reuse the old reference", async () => {
  const s = setup();
  s.append(pendingText, 1);
  expect(await s.run(2)).toMatchObject({ accepted: 0, stateWritten: true });
  openSecretStore({ env: s.env, dataDir: s.dataDir }).remove(account);
  expect(await s.run(5)).toMatchObject({ accepted: 1, stateWritten: true });
  const later = 10 * 24 * 60;
  expect(await s.run(later)).toMatchObject({ accepted: 0, stateWritten: true });
  const appended = "synthetic late historical entry";
  s.append(appended, 2, later);
  const command = [...s.command, "--since", new Date(hour).toISOString()];
  // The receipt inside the recovery window is kept, so the delivered message is not sent again.
  expect(await s.run(later + 4, { command })).toMatchObject({ accepted: 1, duplicates: 0, stateWritten: true });
  expect(s.stored()).toEqual(expect.arrayContaining([
    expect.objectContaining({ body: `[我] ${pendingText}` }),
    expect.objectContaining({ body: `[我] ${appended}` }),
  ]));
  expect(s.stored()).toHaveLength(2);
  expect(await s.run(later + 5, { command })).toMatchObject({ accepted: 0, duplicates: 0 });
});

test("a reset after old receipts expire preserves history references and tombstones", async () => {
  const s = setup();
  const old = -20 * 24 * 60;
  s.append("synthetic erased history", old, old, "synthetic-erased");
  s.append("synthetic retained history", old, old, "synthetic-retained");
  const command = [...s.command, "--since", new Date(hour + old * MINUTE).toISOString()];
  expect(await s.run(5, { command })).toMatchObject({ accepted: 2, stateWritten: true });
  const erased = s.db.db.prepare("SELECT id, source_ref FROM records WHERE source_ref LIKE 'synthetic-erased#%'")
    .get() as { id: string; source_ref: string };
  expect(s.db.delete(erased.id)).toBe(true);
  expect(s.db.db.prepare("SELECT source_ref FROM tombstones WHERE id=?").get(erased.id)).toEqual({ source_ref: erased.source_ref });
  expect(s.stored()).toHaveLength(1);

  // A normal delivery prunes the expired receipts even on the previous version.
  s.append("synthetic current note", 6, 6, "synthetic-current");
  expect(await s.run(10)).toMatchObject({ accepted: 1, stateWritten: true });
  const retained = s.stored();
  expect(retained).toHaveLength(2);
  openSecretStore({ env: s.env, dataDir: s.dataDir }).remove(account);
  const log = collectLogs();
  expect(await s.run(11)).toMatchObject({ accepted: 0, stateWritten: true });
  expect(log.mock.calls).toEqual([[restartLog]]);
  for (const minute of [12, 90 * 24 * 60]) {
    expect(await s.run(minute, { command })).toMatchObject({ accepted: 0, duplicates: 2, stateWritten: true });
    expect(s.stored()).toEqual(retained);
  }
});

test("a reset interrupted between its two writes still keeps the receipts of the week it looks back on", async () => {
  const s = setup();
  const later = 10 * 24 * 60;
  s.append("synthetic erased note", 1);
  expect(await s.run(5)).toMatchObject({ accepted: 1, stateWritten: true });
  const erased = s.db.db.prepare("SELECT id FROM records LIMIT 1").get() as { id: string };
  expect(s.db.delete(erased.id)).toBe(true);
  fs.unlinkSync(s.stateFile);
  collectLogs();
  const sync = fileOperations.syncDirectory;
  const interruption = spyOn(fileOperations, "syncDirectory").mockImplementation(dir => {
    sync(dir);
    if (dir === s.stateDir && fs.existsSync(s.stateFile)) throw new Error("synthetic interruption");
  });
  try { expect(await s.run(6)).toMatchObject({ failure: "storage" }); }
  finally { interruption.mockRestore(); }
  await s.run(7);
  await s.run(later);
  const command = [...s.command, "--since", new Date(hour - 30 * 86_400_000).toISOString()];
  expect(await s.run(later + 4, { command })).toMatchObject({ accepted: 0 });
  expect(s.stored()).toEqual([]);
});

test.each(["lost key", "damaged delivery database"] as const)("after a %s, a later full import neither duplicates nor revives the week before the reset", async cause => {
  const s = setup();
  const recent = -2 * 24 * 60, later = 10 * 24 * 60;
  s.append("synthetic erased recent note", recent, recent, "synthetic-erased");
  s.append("synthetic retained recent note", recent, recent, "synthetic-retained");
  expect(await s.run(5)).toMatchObject({ accepted: 2, stateWritten: true });
  const erased = s.db.db.prepare("SELECT id FROM records WHERE source_ref LIKE 'synthetic-erased#%'").get() as { id: string };
  expect(s.db.delete(erased.id)).toBe(true);
  if (cause === "lost key") openSecretStore({ env: s.env, dataDir: s.dataDir }).remove(account);
  else fs.writeFileSync(join(s.stateDir, "delivery.sqlite"), Buffer.alloc(4096, 0x41));
  collectLogs();
  expect(await s.run(11)).toMatchObject({ accepted: 0, stateWritten: true });
  // Ordinary runs past the replay range used to drop the receipts that hide this week.
  s.append("synthetic note after the reset", later, later, "synthetic-current");
  expect(await s.run(later + 4)).toMatchObject({ accepted: 1, stateWritten: true });
  const kept = s.stored();
  expect(kept).toHaveLength(2);
  const command = [...s.command, "--since", new Date(hour - 30 * 24 * 60 * MINUTE).toISOString()];
  expect(await s.run(later + 9, { command })).toMatchObject({ accepted: 0, stateWritten: true });
  expect(s.stored()).toEqual(kept);
});

test.each(["missing", "damaged"] as const)("repacked turns keep no withdrawn, private or duplicate version when progress is %s", async damage => {
  const s = setup();
  const seen = (word: string) => new AgentReads(s.db).askRead("search", new URLSearchParams({ q: word })).ids;
  const delivered = () => s.db.db.prepare("SELECT id FROM records WHERE source!='manual.correction' ORDER BY t_start_ms")
    .pluck().all() as string[];
  s.append("鹤影剧场旧地址\nA3z7SyntheticLine", 1);
  expect(await s.run(5)).toMatchObject({ accepted: 1 });
  const first = delivered()[0]!;
  s.append("白羽研讨会场地计划", 6);
  expect(await s.run(10)).toMatchObject({ accepted: 1 });
  const second = delivered()[1]!;
  expect(seen("白羽研讨会")).toContain(second);
  expect(s.db.ingest([fixture({ source: "manual.correction", corrects: second, sensitivity: "private",
    title: "留给本人", body: "个人计划", capture: { method: "manual" } })]).accepted).toBe(1);
  expect(s.db.delete(first)).toBe(true);
  expect(seen("白羽研讨会")).toEqual([]);
  const restart = () => {
    fs.rmSync(join(s.stateDir, "delivery.sqlite"));
    if (damage === "missing") fs.rmSync(s.stateFile);
    else fs.writeFileSync(s.stateFile, "damaged");
  };
  restart();
  collectLogs();
  s.append("密码不写在便笺上。石英花园改到周六。", 11);
  expect(await s.run(15)).toMatchObject({ accepted: 1, rejected: 0, stateWritten: true });
  expect(seen("鹤影剧场")).toEqual([]);
  expect(seen("白羽研讨会")).toEqual([]);
  expect(seen("石英花园")).toHaveLength(1);
  const third = delivered()[1]!;
  expect(s.db.stored(third)?.body).toBe("[我] 密码不写在便笺上。石英花园改到周六。");
  expect(s.db.delete(third)).toBe(true);
  restart();
  s.append("海星港口下次再去", 16);
  expect(await s.run(21)).toMatchObject({ accepted: 1 });
  expect(seen("石英花园")).toEqual([]);
  expect(seen("海星港口")).toHaveLength(1);
  expect(delivered()).toHaveLength(2);
});

test("a redaction introduced by a later turn cannot revive a deletion under a different reference", async () => {
  const s = setup();
  s.append("小鹭山旧计划\nA3z7SyntheticLine", 1);
  expect(await s.run(5)).toMatchObject({ accepted: 1 });
  const previous = s.db.db.prepare("SELECT id,body FROM records").get() as { id: string; body: string };
  expect(previous.body).toContain("A3z7SyntheticLine");
  expect(s.db.delete(previous.id)).toBe(true);
  fs.rmSync(join(s.stateDir, "delivery.sqlite"));
  fs.writeFileSync(s.stateFile, "corrupt");
  collectLogs();
  s.append("密码应该妥善保管", 6);
  expect(await s.run(10)).toMatchObject({ accepted: 1 });
  expect(s.stored()).toMatchObject([{ body: "[我] 密码应该妥善保管" }]);
  expect(s.db.list(new URLSearchParams({ q: "小鹭山" })).records).toEqual([]);
});

test("a long reply remains deleted when it was first redacted while waiting and clipped on replay", async () => {
  const s = setup();
  const text = "风铃谷样稿 " + syntheticToken + " " + "虚构片段".repeat(1200);
  fs.writeFileSync(s.source, JSON.stringify({ type: "assistant", sessionId: "synthetic-session",
    timestamp: new Date(hour + MINUTE).toISOString(), message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n");
  fs.utimesSync(s.source, (hour + MINUTE) / 1000, (hour + MINUTE) / 1000);
  expect(await s.run(2)).toMatchObject({ accepted: 0 });
  expect(await s.run(6)).toMatchObject({ accepted: 1 });
  const first = s.db.db.prepare("SELECT id FROM records").pluck().get() as string;
  expect(s.db.stored(first)?.body).not.toContain(syntheticToken);
  expect(s.db.delete(first)).toBe(true);
  fs.rmSync(join(s.stateDir, "delivery.sqlite"));
  fs.writeFileSync(s.stateFile, "corrupt");
  collectLogs();
  expect(await s.run(9)).toMatchObject({ accepted: 0, duplicates: 1 });
  expect(s.stored()).toEqual([]);
});

test.each(["local", "stdio"] as const)("deleted turns stay out after losing both the checkpoint and receipts (%s)", async transport => {
  const s = setup();
  const run = (minute: number) => s.run(minute, transport === "local" ? {} :
    { ...receiver(rows => s.db.ingest(rows, "win-abcd2345", "windows")).options, platform: "win32", device: "win-abcd2345" });
  s.append("雪松馆旧址\n\n[AI] 这是原话中的标记", 1);
  s.append("取消那张旧票", 2);
  expect(await run(6)).toMatchObject({ accepted: 1 });
  const { id } = s.db.db.prepare("SELECT id FROM records").get() as { id: string };
  expect(s.db.delete(id)).toBe(true);
  // The source remains in the external app. No receipt survives to suppress the two deleted turns.
  fs.rmSync(join(s.stateDir, "delivery.sqlite"));
  fs.writeFileSync(s.stateFile, "unreadable");
  collectLogs();
  expect(await run(8)).toMatchObject({ accepted: 0, duplicates: 1, stateWritten: true });
  expect(s.db.list(new URLSearchParams({ q: "雪松馆" })).records).toEqual([]);
  // A second rebuild repacks all the turns together. Equal text at a different time or in another session is independent.
  fs.rmSync(join(s.stateDir, "delivery.sqlite"));
  fs.writeFileSync(s.stateFile, "unreadable");
  s.append("改到青石馆", 3);
  s.append("取消那张旧票", 4);
  s.append("取消那张旧票", 2, 4, "another-event");
  expect(await run(10)).toMatchObject({ accepted: 2, stateWritten: true });
  expect(s.stored().map(r => (r as { body: string }).body).sort()).toEqual(
    ["[我] 改到青石馆\n\n[我] 取消那张旧票", "[我] 取消那张旧票"].sort());
  expect(JSON.stringify(s.stored())).not.toContain("雪松馆");
  expect(s.db.list(new URLSearchParams({ q: "雪松馆" })).records).toEqual([]);
  expect(await run(12)).toMatchObject({ accepted: 0 });
});

test("parts sent after a reset stay deleted when the hour is imported again later", async () => {
  const s = setup();
  s.append("synthetic baseline note", -90);
  expect(await s.run(-80)).toMatchObject({ accepted: 1, stateWritten: true });
  openSecretStore({ env: s.env, dataDir: s.dataDir }).remove(account);
  collectLogs();
  s.append("synthetic first part", 1);
  expect(await s.run(5)).toMatchObject({ accepted: 1, stateWritten: true });
  s.append("synthetic second part", 10);
  expect(await s.run(14)).toMatchObject({ accepted: 1, stateWritten: true });
  const first = s.db.db.prepare("SELECT id FROM records WHERE body LIKE '%synthetic first part%'").get() as { id: string };
  expect(s.db.delete(first.id)).toBe(true);
  const later = 10 * 24 * 60;
  s.append("synthetic note after the reset", later, later, "synthetic-current");
  expect(await s.run(later + 4)).toMatchObject({ accepted: 1, stateWritten: true });
  const kept = s.stored();
  const command = [...s.command, "--since", new Date(hour - 24 * 60 * MINUTE).toISOString()];
  expect(await s.run(later + 9, { command })).toMatchObject({ accepted: 0, stateWritten: true });
  expect(s.stored()).toEqual(kept);
  expect(kept.some(row => (row as { body: string }).body.includes("synthetic first part"))).toBe(false);
});

test("confirmed hashes age out after recovery and new hours use the ordinary reference", async () => {
  const s = setup();
  s.append(pendingText, 1);
  expect(await s.run(2)).toMatchObject({ accepted: 0, stateWritten: true });
  openSecretStore({ env: s.env, dataDir: s.dataDir }).remove(account);
  expect(await s.run(5)).toMatchObject({ accepted: 1, stateWritten: true });
  const progressFile = join(s.stateDir, "delivery.sqlite");
  const confirmations = () => {
    const db = new Database(progressFile, { readonly: true });
    try { return db.query("SELECT hour FROM confirmed ORDER BY hour").all(); } finally { db.close(); }
  };
  expect(confirmations()).toEqual([{ hour }]);
  expect(s.inspect().recovering).toBeUndefined();
  expect(s.inspect().recoveryWindows).toEqual([expect.objectContaining({ start: expect.any(Number), end: expect.any(Number) })]);
  const later = 10 * 24 * 60;
  s.append("synthetic newest note", later, later);
  expect(await s.run(later + 4)).toMatchObject({ accepted: 1, stateWritten: true });
  const newHour = hour + later * MINUTE;
  // The receipt inside the recovery window stays; it is bounded by the 16 retained windows.
  expect(confirmations()).toEqual([{ hour }, { hour: newHour }]);
  expect(s.stored()).toContainEqual(expect.objectContaining({
    source_ref: `synthetic-session#${new Date(newHour).toISOString()}`, body: "[我] synthetic newest note",
  }));
});

test("damaged delivery SQLite state is quarantined and collection resumes", async () => {
  const s = setup();
  s.append(pendingText, 1);
  expect(await s.run(5)).toMatchObject({ accepted: 1, stateWritten: true });
  const progressFile = join(s.stateDir, "delivery.sqlite");
  const damaged = Buffer.alloc(4096, 0x41);
  fs.writeFileSync(progressFile, damaged);
  s.append("synthetic note after database damage", 6);
  const log = collectLogs();
  expect(await s.run(10)).toMatchObject({ accepted: 1, duplicates: 0, stateWritten: true });
  expect(log.mock.calls).toEqual([[restartLog]]);
  expect(fs.readFileSync(progressFile + ".corrupt")).toEqual(damaged);
  expect(await s.run(11)).toMatchObject({ accepted: 0, duplicates: 0, stateWritten: true });
  expect(fs.existsSync(progressFile + ".corrupt")).toBe(false);
  expect(s.stored()).toHaveLength(2);
  expect(s.stored()).toContainEqual(expect.objectContaining({ body: "[我] synthetic note after database damage" }));
});

test("a busy delivery SQLite database is preserved for the next run", async () => {
  const s = setup();
  s.append(pendingText, 1);
  expect(await s.run(5)).toMatchObject({ accepted: 1, stateWritten: true });
  const progressFile = join(s.stateDir, "delivery.sqlite");
  const original = fs.readFileSync(progressFile);
  const connection = new Database(progressFile);
  connection.exec("BEGIN EXCLUSIVE");
  const log = collectLogs();
  try {
    expect(await s.run(6)).toMatchObject({ failure: "storage", warnings: ["session_state_storage"] });
    expect(fs.readFileSync(progressFile)).toEqual(original);
    expect(fs.existsSync(progressFile + ".corrupt")).toBe(false);
    expect(log.mock.calls.some(([line]) => line === restartLog)).toBe(false);
  } finally { connection.close(); }
  expect(await s.run(7)).toMatchObject({ accepted: 0, stateWritten: true });
});

test("legacy global recovery numbering is confined to existing numbered buckets", async () => {
  const s = setup();
  fs.mkdirSync(s.stateDir, { recursive: true });
  const old = { ...legacyState(), recoveryNamespace: "a".repeat(32) };
  const store = openSessionCheckpoint(s.stateDir, { dataDir: s.dataDir, env: s.env });
  try {
    const stage = store.stage();
    try { expect(stage.publish(old)).toBe(true); }
    finally { stage.discard(); }
  } finally { store.close(); }
  s.append("synthetic historical entry", -20 * 24 * 60, 1, "synthetic-history");
  const command = [...s.command, "--since", new Date(hour - 21 * 24 * 60 * MINUTE).toISOString()];
  expect(await s.run(5, { command })).toMatchObject({ accepted: 2, stateWritten: true });
  const recent = new Date(hour).toISOString();
  const ancient = new Date(hour - 20 * 24 * 60 * MINUTE).toISOString();
  expect(s.stored()).toEqual(expect.arrayContaining([
    expect.objectContaining({ source_ref: `synthetic-session#r${old.recoveryNamespace}#${recent}#5` }),
    expect.objectContaining({ source_ref: `synthetic-history#${ancient}` }),
  ]));
  expect(s.inspect().recoveryNamespace).toBeUndefined();
});

function appendBatch(s: ReturnType<typeof setup>, firstText = pendingText) {
  s.append(firstText, 1);
  for (let i = 1; i <= 200; i++) s.append(`synthetic entry ${i}`, 1, 1, `synthetic-extra-${i}`);
}

test("a damaged suffix is rebuilt after acknowledged frames and a concurrent source append", async () => {
  const s = setup();
  appendBatch(s, `${syntheticToken} ${pendingText}`);
  expect(await s.run(2)).toMatchObject({ accepted: 0, stateWritten: true });
  const log = collectLogs();
  const transport = receiver((records, request) => request === 1 ? s.db.ingest(records) : undefined);
  expect(await s.run(5, transport.options)).toMatchObject({ accepted: 200, rejected: 1, failure: "storage" });
  expect(transport.requests.map(records => records.length)).toEqual([200, 1]);
  const files = [s.stateFile, s.pendingFile, join(s.stateDir, "delivery.sqlite")];
  const bytes = files.map(file => fs.readFileSync(file));
  expect(await s.run(6, { env: { RA_MASTER_KEY_FILE: join(s.root, "missing-key") } })).toMatchObject({ failure: "storage" });
  expect(files.map(file => fs.readFileSync(file))).toEqual(bytes);
  corruptFrame(s.pendingFile, 200);
  const appended = "synthetic content added during recovery";
  s.append(appended, 6);
  expect(await s.run(10)).toMatchObject({ accepted: 2, duplicates: 0, rejected: 0, stateWritten: true });
  expect(s.stored()).toHaveLength(202);
  expect(s.stored().filter(record => /synthetic-session#/.test((record as RecordV1).source_ref!))).toEqual([
    expect.objectContaining({ body: `[我] [已脱敏:OpenAI] ${pendingText}` }),
    expect.objectContaining({ body: `[我] ${appended}` }),
  ]);
  expect(log.mock.calls.filter(([line]) => line === restartLog)).toHaveLength(1);
  expect(fs.existsSync(s.pendingFile)).toBe(false);
});

test.each(["pending", "rejected"] as const)("interrupting a busy %s delivery leaves it available for the next run", async queue => {
  const s = setup();
  s.append(pendingText, 1);
  const first = receiver(() => queue === "pending" ? undefined
    : { accepted: 0, duplicates: 0, rejected: [{ index: 0, errors: ["synthetic rejection"] }] });
  expect(await s.run(5, first.options)).toMatchObject({ rejected: 1, stateWritten: queue === "rejected" });
  fs.unlinkSync(s.source); // Only the frozen batch or the encrypted retry queue can restore this record.
  const attempts: RecordV1[][] = [];
  const stdio: PluginStdioTransport = {
    write(line) { attempts.push(JSON.parse(line).records); },
    input: (async function* () {
      setTimeout(() => process.emit("SIGTERM", "SIGTERM"), 20);
      yield JSON.stringify({ type: "ingest_result", id: 1, ok: false, status: 503 }) + "\n";
      yield JSON.stringify({ type: "ingest_result", id: 2, ok: true, result: s.db.ingest(attempts[1]!) }) + "\n";
    })(),
  };
  const cancelled = await s.run(6, { db: undefined, transport: "stdio", stdio });
  expect(attempts).toEqual(first.requests);
  expect(cancelled).toMatchObject({ exitCode: 143, failure: "interrupted", accepted: 0, stateWritten: false });
  expect(s.stored()).toEqual([]);
  const resumed = receiver(records => s.db.ingest(records));
  expect(await s.run(7, resumed.options)).toMatchObject({ exitCode: 0, accepted: 1, stateWritten: true });
  expect(resumed.requests).toEqual(first.requests);
  expect(await s.run(8)).toMatchObject({ accepted: 0, duplicates: 0 });
});

test("an interrupted runner seeks past acknowledged frames on the next run", async () => {
  const s = setup();
  appendBatch(s);
  const transport = receiver(records => {
    const result = s.db.ingest(records);
    process.emit("SIGTERM", "SIGTERM");
    return result;
  });
  expect(await s.run(5, transport.options)).toMatchObject({ accepted: 200, exitCode: 143, failure: "interrupted" });
  expect(transport.requests.map(records => records.length)).toEqual([200]);
  expect(fs.existsSync(s.pendingFile)).toBe(true);
  // The acknowledged prefix doesn't have to be decoded or even intact to resume.
  corruptFrame(s.pendingFile, 0);
  const log = collectLogs();
  const resumed = receiver(records => s.db.ingest(records));
  expect(await s.run(6, resumed.options)).toMatchObject({ accepted: 1, duplicates: 0, stateWritten: true });
  expect(resumed.requests.map(records => records.length)).toEqual([1]);
  expect(s.stored()).toHaveLength(201);
  expect(fs.existsSync(s.pendingFile)).toBe(false);
  expect(log.mock.calls.filter(([line]) => line === restartLog)).toHaveLength(0);
});

test("a receiver rejection counts once and does not block the batch or the scan", async () => {
  const s = setup();
  s.append(pendingText, 1);
  s.append("synthetic unsupported entry", 1, 1, "synthetic-unsupported");
  const unavailable = receiver(() => undefined);
  expect(await s.run(5, unavailable.options)).toMatchObject({ failure: "storage" });
  expect(fs.existsSync(s.pendingFile)).toBe(true);
  const appended = "synthetic entry after batch publication";
  s.append(appended, 6);
  const transport = receiver(records => s.db.ingest(records.map(record =>
    record.source_ref?.startsWith("synthetic-unsupported#") ? { ...record, source: "unsupported.session" } : record), "mac", "mac"));
  const log = collectLogs();
  expect(await s.run(10, transport.options)).toMatchObject({
    accepted: 2, duplicates: 0, rejected: 1, exitCode: 0, failure: "rejected", stateWritten: true,
  });
  expect(transport.requests.map(records => records.length)).toEqual([2, 1]);
  expect(s.stored()).toEqual([
    expect.objectContaining({ body: `[我] ${pendingText}` }),
    expect.objectContaining({ body: `[我] ${appended}` }),
  ]);
  expect(fs.existsSync(s.pendingFile)).toBe(false);
  expect(log.mock.calls).toEqual([[JSON.stringify({
    location: "plugin.session_checkpoint_rejected", name: "Error", code: "session_record_rejected",
  })]]);
  const rejectedFile = join(s.stateDir, "delivery.sqlite");
  expect(fs.readFileSync(rejectedFile).includes("synthetic unsupported entry")).toBe(false);
  const stillOld = receiver(records => s.db.ingest(records.map(record => ({ ...record, source: "unsupported.session" })), "mac", "mac"));
  expect(await s.run(11, stillOld.options)).toMatchObject({ accepted: 0, rejected: 1, duplicates: 0, stateWritten: true });
  expect(stillOld.requests).toEqual([[expect.objectContaining({ body: "[我] synthetic unsupported entry" })]]);
  expect(log.mock.calls).toHaveLength(2);
  fs.unlinkSync(s.source);
  expect(await s.run(12)).toMatchObject({ accepted: 1, rejected: 0, duplicates: 0, stateWritten: true });
  expect(s.stored()).toHaveLength(3);
  expect(await s.run(13)).toMatchObject({ accepted: 0, rejected: 0, duplicates: 0 });
});

test("expired rejections log once and can be imported again from their source", async () => {
  const s = setup();
  s.append(pendingText, 1);
  s.append("synthetic second rejected entry", 1, 1, "synthetic-second");
  const reject = receiver(records => s.db.ingest(records.map(record => ({ ...record, source: "unsupported.session" })), "mac", "mac"));
  const log = collectLogs();
  expect(await s.run(5, reject.options)).toMatchObject({ rejected: 2, accepted: 0, stateWritten: true });
  expect(s.inspect().sessions["claude:synthetic-session"]!.seen[String(hour)]).toEqual([]);
  expect(s.inspect().sessions["claude:synthetic-second"]!.seen[String(hour)]).toEqual([]);
  const progress = new Database(join(s.stateDir, "delivery.sqlite"));
  try {
    expect(progress.query("SELECT COUNT(*) AS n FROM rejected").get()).toEqual({ n: 2 });
    expect(progress.query("SELECT COUNT(*) AS n FROM confirmed").get()).toEqual({ n: 0 });
    progress.query("UPDATE rejected SET time = ?").run(Date.now() - 31 * 86400_000);
  } finally { progress.close(); }

  const transport = receiver(records => s.db.ingest(records));
  expect(await s.run(6, transport.options)).toMatchObject({ accepted: 0, rejected: 0, stateWritten: true });
  expect(transport.requests).toEqual([]);
  expect(log.mock.calls.filter(([line]) => line === JSON.stringify({
    location: "plugin.session_checkpoint_discarded", name: "Error", code: "session_rejected_discarded",
  }))).toHaveLength(1);

  const command = [...s.command, "--since", new Date(hour).toISOString()];
  expect(await s.run(7, { command })).toMatchObject({ accepted: 2, rejected: 0, duplicates: 0, stateWritten: true });
  expect(s.stored()).toEqual(expect.arrayContaining([
    expect.objectContaining({ body: `[我] ${pendingText}` }),
    expect.objectContaining({ body: "[我] synthetic second rejected entry" }),
  ]));
  expect(s.stored()).toHaveLength(2);
});

test("rejection storage evicts the oldest records at the encrypted byte limit", async () => {
  const s = setup();
  fs.mkdirSync(s.stateDir, { recursive: true });
  const store = openSessionCheckpoint(s.stateDir, { dataDir: s.dataDir, env: s.env });
  const total = 64;
  const ref = (index: number) => `synthetic-budget-${String(index).padStart(2, "0")}`;
  try {
    const stage = store.stage();
    try {
      const time = new Date(hour).toISOString();
      const body = "甲".repeat(149_000);
      for (let i = 0; i < total; i++) stage.record({
        id: "0".repeat(26), schema: 1, device: "mac", source: "claude_code.session", source_ref: ref(i),
        kind: "span", t_start: time, t_end: time, context: {}, title: "synthetic", body,
        capture: { method: "file" }, sensitivity: "normal",
      });
      expect(stage.publish({ version: 2, since: hour, replaySince: hour, files: {}, sessions: {} })).toBe(false);
    } finally { stage.discard(); }
  } finally { store.close(); }

  const log = collectLogs();
  const reject = receiver(records => s.db.ingest(records.map(record => ({ ...record, source: "unsupported.session" })), "mac", "mac"));
  expect(await s.run(5, reject.options)).toMatchObject({ accepted: 0, rejected: total, stateWritten: true });
  expect(log.mock.calls.filter(([line]) => JSON.parse(line).code === "session_rejected_discarded")).toHaveLength(1);
  const progress = new Database(join(s.stateDir, "delivery.sqlite"), { readonly: true });
  try {
    const queued = progress.query<{ count: number; bytes: number }, []>(
      "SELECT COUNT(*) AS count, SUM(length(sealed)) AS bytes FROM rejected",
    ).get()!;
    expect(queued.count).toBeGreaterThan(0);
    expect(queued.count).toBeLessThan(total);
    expect(queued.bytes).toBeLessThanOrEqual(32 * 1024 * 1024);
    const refs: RecordV1["source_ref"][] = [];
    const stillOld = receiver(records => {
      refs.push(...records.map(record => record.source_ref));
      return s.db.ingest(records.map(record => ({ ...record, source: "unsupported.session" })), "mac", "mac");
    });
    expect(await s.run(6, stillOld.options)).toMatchObject({ rejected: queued.count, accepted: 0, stateWritten: true });
    expect(refs).toEqual(Array.from({ length: queued.count }, (_, i) => ref(total - queued.count + i)));
  } finally { progress.close(); }
}, 20_000);

test.each([false, true])("losing the key for the first pending batch logs its discard (baseline: %s)", async baseline => {
  const s = setup();
  s.append(pendingText, 1);
  if (baseline) {
    fs.mkdirSync(s.stateDir, { recursive: true });
    fs.writeFileSync(s.stateFile, JSON.stringify({ version: 3, since: hour }));
  }
  expect(await s.run(5, receiver(() => undefined).options)).toMatchObject({ failure: "storage" });
  expect(fs.existsSync(s.stateFile)).toBe(baseline);
  expect(fs.existsSync(s.pendingFile)).toBe(true);
  openSecretStore({ env: s.env, dataDir: s.dataDir }).remove(account);
  const log = collectLogs();
  expect(await s.run(6)).toMatchObject({ accepted: 1, stateWritten: true });
  expect(log.mock.calls).toEqual([[restartLog]]);
  expect(fs.existsSync(s.pendingFile)).toBe(false);
});

test("damage detected in the newly published batch logs its discard once", async () => {
  const s = setup();
  s.append(pendingText, 1);
  const log = collectLogs();
  const replace = fileOperations.replaceFile;
  const damage = spyOn(fileOperations, "replaceFile").mockImplementation((from, to) => {
    replace(from, to);
    if (to === s.pendingFile) corruptFrame(to, 0);
  });
  try {
    expect(await s.run(5)).toMatchObject({ accepted: 0, stateWritten: false });
  } finally { damage.mockRestore(); }
  expect(log.mock.calls).toEqual([[restartLog]]);
  expect(fs.existsSync(s.pendingFile)).toBe(false);
  expect(await s.run(6)).toMatchObject({ accepted: 1, stateWritten: true });
  expect(log.mock.calls).toEqual([[restartLog]]);
});

test("an existing v3 batch without receipts is still delivered under its original reference", async () => {
  const s = setup();
  fs.mkdirSync(s.stateDir, { recursive: true });
  const store = openSessionCheckpoint(s.stateDir, { dataDir: s.dataDir, env: s.env });
  try {
    const stage = store.stage();
    try {
      const time = new Date(hour).toISOString();
      stage.record({
        id: "0".repeat(26), schema: 1, device: "mac", source: "claude_code.session", source_ref: `synthetic-upgrade#${time}`,
        kind: "span", t_start: time, t_end: time, context: {}, title: "synthetic", body: pendingText,
        capture: { method: "file" }, sensitivity: "normal",
      });
      expect(stage.publish({ version: 2, since: hour, replaySince: hour, files: {}, sessions: {} })).toBe(false);
    } finally { stage.discard(); }
  } finally { store.close(); }
  expect(await s.run(5)).toMatchObject({ accepted: 1, duplicates: 0, stateWritten: true });
  expect(s.stored()).toEqual([expect.objectContaining({ source_ref: `synthetic-upgrade#${new Date(hour).toISOString()}` })]);
  expect(fs.existsSync(s.pendingFile)).toBe(false);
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

test("session receipts use fullfsync on the live delivery connection", async () => {
  const s = setup();
  s.append(pendingText, 1);
  const flags: number[] = [];
  const execute = Database.prototype.exec;
  const spy = spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, ...args: Parameters<typeof execute>) {
    const result = execute.apply(this, args);
    if (this.filename === join(s.stateDir, "delivery.sqlite")) {
      flags.push(this.query<{ fullfsync: number }, []>("PRAGMA fullfsync").get()!.fullfsync);
    }
    return result;
  });
  try {
    expect(await s.run(5)).toMatchObject({ accepted: 1 });
    expect(flags.length).toBeGreaterThan(0);
    expect(new Set(flags)).toEqual(new Set([1]));
  } finally { spy.mockRestore(); }
});

test("混合批次断线后关闭一个工具，只重发仍开启的来源，重新开启才恢复其加密重试", async () => {
  const s = setup();
  s.append("合成旧问题", 2);
  const folder = join(s.root, "workbuddy", "projects", "example");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(join(folder, "example.jsonl"), JSON.stringify({
    type: "message", role: "user", timestamp: hour + 3 * MINUTE, content: [{ type: "input_text", text: "合成工作簿" }],
  }) + "\n");
  const offline = receiver(() => undefined);
  await s.run(75, offline.options);
  expect(offline.requests.flat().map(r => r.source).sort()).toEqual(["claude_code.session", "workbuddy.session"]);
  const active = receiver(records => s.db.ingest(records));
  const env = { RA_SESSION_PAUSES: JSON.stringify({ "claude_code.session": [hour + 76 * MINUTE] }) };
  await s.run(77, { ...active.options, env });
  const result = await s.run(78, { ...active.options, env });
  expect(active.requests.flat().map(r => r.source)).toEqual(["workbuddy.session"]);
  expect(result.sessionTools).toEqual({ "workbuddy.session": "found" });
  await s.run(79, active.options);
  expect(active.requests.flat().map(r => r.source)).toEqual(["workbuddy.session", "claude_code.session"]);
});
