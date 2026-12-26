import { expect, spyOn, test } from "bun:test";
import {
  appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync,
  renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PluginManager, pluginSource } from "../src/plugin-manager.ts";
import { sandboxLaunch } from "../src/plugin-sandbox.ts";
import { runPlugin } from "../src/run-plugin.ts";
import { setup } from "./helpers.ts";

const example = resolve(import.meta.dir, "../../examples/qoder-cli-plugin");
const cwd = "/fictional/orchid";
const first = Date.parse("2026-02-02T01:00:00Z");
const day = (n: number) => first + (n - 1) * 86_400_000;
const iso = (time: number) => new Date(time).toISOString();
const main = "00000000-0000-4000-8000-000000000001";
const branch = "00000000-0000-4000-8000-000000000002";
const old = "00000000-0000-4000-8000-000000000003";
const text = (text: string) => ({ type: "text", text });
const lines = (...rows: unknown[]) => rows.map(row => JSON.stringify(row) + "\n").join("");
const header = (sessionId: string) => ({ type: "workspace-directories", sessionId, directories: [cwd] });

function pair(n: number, sessionId = main, question = `检查第${n}号花盆`, answer = `第${n}号有水`) {
  const base = { sessionId, cwd, gitBranch: "demo", version: "1.1.69" };
  const ask = {
    ...base, type: "user", uuid: `q-${n}`, timestamp: iso(day(n)),
    origin: { kind: "human" }, humanInput: { text: question },
    message: { role: "user", content: [text(question)] },
  };
  const reply = {
    ...base, type: "assistant", uuid: `r-${n}`, parentUuid: ask.uuid, timestamp: iso(day(n) + 10_000),
    message: { type: "message", id: `m-${n}`, role: "assistant", content: [text(answer)], stop_reason: "end_turn" },
  };
  return { ask, reply, data: lines(ask, reply) };
}

function retimed(n: number, sessionId: string, start: number, end = start + 10_000) {
  const { ask, reply } = pair(n, sessionId);
  return lines({ ...ask, timestamp: iso(start) }, { ...reply, timestamp: iso(end) });
}

function toolTurn() {
  const { ask, reply } = pair(1);
  const step = (uuid: string, parentUuid: string, content: unknown[], stop_reason?: string) => ({
    ...reply, uuid, parentUuid, timestamp: iso(day(1) + 1000),
    message: { ...reply.message, id: "tool-call", content, stop_reason },
  });
  return lines(
    header(main), { type: "runtime-config", sessionId: main, model: "demo" }, ask,
    step("thought", ask.uuid, [{ type: "thinking", thinking: "OMIT_THOUGHT" }]),
    step("call", "thought", [text("OMIT_NARRATION"), { type: "tool_use", name: "demo", input: "OMIT_ARGUMENT" }]),
    step("stop", "call", [], "tool_use"),
    { type: "user", uuid: "result", parentUuid: "stop", sessionId: main, cwd, timestamp: iso(day(1) + 2000),
      message: { role: "user", content: [{ type: "tool_result", content: "OMIT_RESULT" }] } },
    { ...reply, parentUuid: "result", message: { ...reply.message, stop_reason: undefined } },
    { ...reply, uuid: "end", parentUuid: reply.uuid, message: { ...reply.message, content: [], usage: { request_id: "OMIT_USAGE" } } },
    { type: "last-prompt", lastPrompt: "OMIT_PREVIEW" }, { type: "active-leaf", leafUuid: "end" },
  );
}

const onMac = test.skipIf(process.platform !== "darwin");
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "qoder-fixture-")));
  const path = join(root, "projects", "-fictional-orchid");
  mkdirSync(path, { recursive: true });
  const ctx = setup();
  const manager = new PluginManager(ctx.dir);
  const preview = await manager.prepare(example);
  expect(preview.values).toEqual({});
  expect(preview.manifest.access).toEqual({ readDirectories: ["path"] });
  const { manifest } = manager.install(preview.ticket, { path });
  const name = manifest.id, source = pluginSource(name);
  const code = join(realpathSync(manager.path(name)), "code");
  const cursor = join(ctx.dir, "plugins", name, "state.json");
  const stored = () => ctx.db.list(new URLSearchParams({ source })).records.map(r => ctx.db.get(r.id!)!);
  function canRead() {
    // Probe the previous synthetic session directly with the current sandbox
    // profile. No transcript or path leaves the probe.
    const program = `import { readFileSync } from "node:fs";
      try { readFileSync(${JSON.stringify(join(path, main + ".jsonl"))}); console.log("read"); }
      catch (e) { console.log(e.code); }`;
    const launch = sandboxLaunch({
      dataDir: ctx.dir, stateFile: cursor, sandbox: { code, manifest, values: manager.installed(name).values },
      command: [process.execPath, "--no-install", "--no-env-file", "--eval", program],
    });
    const child = Bun.spawnSync(launch.command, { cwd: launch.cwd, env: launch.env });
    expect(child.exitCode).toBe(0);
    return child.stdout.toString().trim();
  }
  async function run(at?: number, since?: string, extensionPauses?: number[][]) {
    const { values } = manager.installed(name);
    // Only the test command supplies a virtual clock. No clock setting, test
    // dependency or extra permission is shipped in the installed plugin.
    const entry = at === undefined ? [join(code, manifest.entry)]
      : ["--eval", `Date.now = () => ${at}; await import("./main.mjs")`, "--"];
    return runPlugin({
      db: ctx.db, dataDir: ctx.dir, device: "mac-demo", name, allowedSource: source,
      manifestName: manifest.name, extensionPauses, sandbox: { code, manifest, values },
      command: [process.execPath, "--no-install", "--no-env-file", ...entry, ...since ? ["--since", since] : []],
    });
  }
  return {
    path, root, name, manager, cursor, stored, db: ctx.db, run, canRead,
    file: (id = main) => join(path, id + ".jsonl"),
    cleanup() { ctx.cleanup(); rmSync(root, { recursive: true, force: true }); },
  };
}

const ok = (accepted: number, duplicates = 0) =>
  ({ accepted, duplicates, exitCode: 0, rejected: 0, protocolErrors: 0, stateWritten: true });

test.skipIf(process.platform !== "win32" || !process.env.RA_WINDOWS_PLUGIN_BROKER)(
  "the native Windows broker and QuickJS import and deduplicate a new Qoder session", async () => {
    const f = await fixture();
    try {
      f.manager.setEnabled(f.name, true);
      const firstScan = await f.run();
      expect(firstScan).toMatchObject(ok(0));
      const time = Date.now(), stamp = new Date(first);
      writeFileSync(f.file(), lines(header(main)) + retimed(1, main, time, time));
      utimesSync(f.file(), stamp, stamp);
      const before = statSync(f.file());
      expect(await f.run()).toMatchObject(ok(1));
      expect(f.stored().map(r => r.body)).toEqual(["[我] 检查第1号花盆\n\n[AI] 第1号有水"]);
      expect(await f.run()).toMatchObject(ok(0));
      writeFileSync(f.file(), lines(header(main)) + retimed(2, main, time, time));
      utimesSync(f.file(), stamp, stamp);
      expect(statSync(f.file())).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs });
      expect(await f.run()).toMatchObject(ok(1));
      expect(f.stored().map(r => r.body)).toContain("[我] 检查第2号花盆\n\n[AI] 第2号有水");
      expect(await f.run()).toMatchObject(ok(0));
      expect(await f.run(undefined, iso(0))).toMatchObject(ok(0, 1));
      f.manager.configure(f.name, { path: "" });
      expect(await f.run()).toMatchObject(ok(0));
      expect(JSON.parse(readFileSync(f.cursor, "utf8"))).toEqual({ version: 1, paused: true });
    } finally { f.cleanup(); }
  }, 60_000);

// Qoder Agent SDK 1.0.63 forkSession rewrites row UUIDs and records the
// parent in forkedFrom. Copies must not bypass the original folder grant.
test.skipIf(process.platform !== "darwin" && !(process.platform === "win32" && process.env.RA_WINDOWS_PLUGIN_BROKER))(
  "a Qoder SDK fork keeps only its own new turn when its ancestors were never granted", async () => {
    const f = await fixture();
    try {
      f.manager.setEnabled(f.name, true);
      const root = pair(1, main, "OMIT_ANCESTOR", "OMIT_REPLY");
      writeFileSync(f.file(), root.data);
      expect(await f.run()).toMatchObject(ok(0));
      const timestamp = new Date().toISOString();
      const copy = (row: typeof root.ask | typeof root.reply, uuid: string, parentUuid: string | null) => ({
        ...row, timestamp, uuid, parentUuid, sessionId: branch, logicalParentUuid: null,
        forkedFrom: { sessionId: main, messageUuid: row.uuid },
      });
      writeFileSync(f.file(branch), lines(
        copy(root.ask, "copy-q", null), copy(root.reply, "copy-r", "copy-q"),
        { type: "custom-title", sessionId: branch, customTitle: "OMIT_TITLE", uuid: "title", timestamp },
      ));
      expect(await f.run()).toMatchObject(ok(0));
      const own = pair(2, branch);
      appendFileSync(f.file(branch), lines(
        { ...own.ask, parentUuid: "copy-r", timestamp }, { ...own.reply, timestamp },
      ));
      expect(await f.run()).toMatchObject(ok(1));
      expect(await f.run(undefined, iso(0))).toMatchObject(ok(0, 1));
      expect(f.stored().map(r => r.body)).toEqual(["[我] 检查第2号花盆\n\n[AI] 第2号有水"]);
      expect(readFileSync(f.cursor, "utf8")).not.toContain("OMIT_");
    } finally { f.cleanup(); }
  }, 60_000);

onMac("a retimed copy sorted before a paused original cannot replace its span or hide an independent repeat", async () => {
  const f = await fixture();
  try {
    const pauses = [[first + 2000, first + 3000]], now = day(5);
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    writeFileSync(f.file(), retimed(1, main, day(2)) + pair(3, main, "检查第1号花盆", "第1号有水").data);
    writeFileSync(f.file(branch), pair(1, branch).data);
    expect(await f.run(now, undefined, pauses)).toMatchObject({ ...ok(1), filtered: 1 });
    expect(await f.run(now, iso(first), pauses)).toMatchObject({ ...ok(0, 1), filtered: 1 });
    expect(f.stored().map(r => r.t_start)).toEqual([iso(day(3))]);
    expect(readFileSync(f.cursor, "utf8")).not.toMatch(/花盆|有水|orchid|q-1|m-1/);
  } finally { f.cleanup(); }
});

onMac("selective replay uses the original time even on first read and leaves skipped turns for automatic capture", async () => {
  const f = await fixture();
  try {
    const pauses = [[], [first, day(2)]], now = day(6);
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    writeFileSync(f.file(), pair(1).data + pair(2).data);
    writeFileSync(f.file(branch), retimed(1, branch, day(4)) + pair(5, branch).data);
    expect(await f.run(now, iso(day(3)), pauses)).toMatchObject({ ...ok(1), filtered: 0 });
    expect(await f.run(now, undefined, pauses)).toMatchObject({ ...ok(1), filtered: 1 });
    expect(await f.run(now, iso(day(2)), pauses)).toMatchObject({ ...ok(0, 2), filtered: 0 });
    expect(f.stored().map(r => r.t_start)).toEqual([iso(day(5)), iso(day(2))]);
  } finally { f.cleanup(); }
});

onMac("a skipped copy cannot pin a later time when the original appears before automatic capture", async () => {
  const f = await fixture();
  try {
    const pauses = [[first, day(2)]], now = day(6);
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    writeFileSync(f.file(), retimed(1, main, day(3)) + pair(5).data);
    expect(await f.run(now, iso(day(4)), pauses)).toMatchObject(ok(1));
    writeFileSync(f.file(branch), pair(1, branch).data);
    expect(await f.run(now, undefined, pauses)).toMatchObject({ ...ok(0), filtered: 1 });
    expect(f.stored().map(r => r.t_start)).toEqual([iso(day(5))]);
  } finally { f.cleanup(); }
});

onMac("an overwritten original retains both endpoints on full replay", async () => {
  const f = await fixture();
  try {
    const pauses = [[first, day(2)]], now = day(5);
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    writeFileSync(f.file(), pair(1).data + pair(2).data);
    expect(await f.run(now, undefined, pauses)).toMatchObject({ ...ok(1), filtered: 1 });
    const original = f.stored()[0]!;
    writeFileSync(f.file(), retimed(1, main, day(3)) + retimed(2, main, day(4)));
    expect(await f.run(now, undefined, pauses)).toMatchObject(ok(0));
    const ingest = spyOn(f.db, "ingest");
    try {
      expect(await f.run(now, iso(first), pauses)).toMatchObject({ ...ok(0, 1), filtered: 1 });
      expect(ingest.mock.calls[0]?.[0]).toMatchObject([{
        t_start: iso(day(2)), t_end: iso(day(2) + 10_000), source_ref: original.source_ref,
      }]);
    } finally { ingest.mockRestore(); }
    expect(f.stored()).toHaveLength(1);
    expect(JSON.stringify(f.db.db.prepare("SELECT * FROM records_fts").all())).not.toContain("第1号花盆");
  } finally { f.cleanup(); }
});

onMac("a version 1 owner hash alone cannot authorize retimed replay after an upgrade", async () => {
  const f = await fixture();
  try {
    const pauses = [[first, day(2)]], now = day(5);
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    writeFileSync(f.file(), pair(1).data);
    expect(await f.run(now, undefined, pauses)).toMatchObject({ ...ok(0), filtered: 1 });
    const { scope, from, excluded, seen, files } = JSON.parse(readFileSync(f.cursor, "utf8"));
    const owner = Object.keys(files)[0]!, id = Object.keys(seen)[0]!;
    writeFileSync(f.cursor, JSON.stringify({ version: 1, scope, from, excluded, seen: { [id]: owner }, files }));
    writeFileSync(f.file(), retimed(1, main, day(3)) + pair(4).data);
    expect(await f.run(now, iso(first), pauses)).toMatchObject(ok(1));
    expect(await f.run(now, iso(day(2)), pauses)).toMatchObject(ok(0, 1));
    expect(f.stored().map(r => r.t_start)).toEqual([iso(day(4))]);
  } finally { f.cleanup(); }
});

onMac("complete turns dated after scan start become eligible without another file write", async () => {
  const f = await fixture();
  try {
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    writeFileSync(f.file(), pair(1).data + pair(2).data + pair(3).data);
    expect(await f.run(day(2) - 1)).toMatchObject(ok(1));
    expect(await f.run(day(2) + 1000)).toMatchObject(ok(0));
    expect(await f.run(day(2) + 10_000)).toMatchObject(ok(1));
    expect(await f.run(day(3) + 10_000)).toMatchObject(ok(1));
    expect(await f.run(day(4))).toMatchObject(ok(0));
    expect(f.stored().map(r => r.t_start)).toEqual([iso(day(3)), iso(day(2)), iso(first)]);
  } finally { f.cleanup(); }
});

onMac("a complete turn seen just ahead of the clock keeps its span if overwritten before the next scan", async () => {
  const f = await fixture();
  try {
    const pauses = [[day(2), day(3)]];
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    writeFileSync(f.file(), pair(1).data + pair(2).data);
    expect(await f.run(day(2) - 1, undefined, pauses)).toMatchObject(ok(1));
    writeFileSync(f.file(), retimed(2, main, day(3)) + pair(4).data);
    expect(await f.run(day(5), undefined, pauses)).toMatchObject({ ...ok(1), filtered: 1 });
    expect(f.stored().map(r => r.t_start)).toEqual([iso(day(4)), iso(first)]);
  } finally { f.cleanup(); }
});

onMac("global and per-source pauses survive manual history replay, including a turn spanning a pause", async () => {
  const f = await fixture();
  try {
    const pauses = [[day(1) + 2000, day(1) + 3000, day(2), day(3)], [day(4) - 1, day(5)]];
    expect(await f.run(first - 1000)).toMatchObject(ok(0));
    writeFileSync(f.file(), lines(header(main)) + Array.from({ length: 5 }, (_, n) => pair(n + 1).data).join(""));
    const now = day(5) + 20_000;
    expect(await f.run(now, undefined, pauses)).toMatchObject({ ...ok(2), filtered: 3 });
    expect(await f.run(now, undefined, pauses)).toMatchObject(ok(0));
    expect(await f.run(now, iso(first), pauses)).toMatchObject({ ...ok(0, 2), filtered: 3 });
    expect(f.stored().map(r => r.t_start).sort()).toEqual([iso(day(3)), iso(day(5))]);
    for (const n of [1, 2, 4]) {
      expect(f.db.list(new URLSearchParams({ q: "检查第" + n + "号花盆" })).records).toEqual([]);
    }
    expect(readFileSync(f.cursor, "utf8")).not.toContain(String(day(1) + 2000));
  } finally { f.cleanup(); }
});

onMac("seven synthetic dates through the sandbox and HubDB: append, split, truncate, rotate, fork, replay", async () => {
  const f = await fixture();
  try {
    writeFileSync(f.file(old), pair(1, old, "OMIT_OLD").data);
    expect(await f.run(first - 1000, iso(0))).toMatchObject(ok(0));
    appendFileSync(f.file(old), pair(2, old, "OMIT_IN_PROGRESS").data);
    writeFileSync(f.file(), toolTurn());
    expect(await f.run(day(1) + 20_000)).toMatchObject(ok(1));
    expect(f.stored()[0]).toMatchObject({
      source: "plugin.ext_qoder_cli", kind: "span", device: "mac-demo", title: "Qoder CLI",
      t_start: iso(first), t_end: iso(first + 10_000), body: "[我] 检查第1号花盆\n\n[AI] 第1号有水",
      context: { cwd, extra: { ai_session: 1, plugin_name: "Qoder CLI" } },
    });
    const firstRef = f.stored()[0]!.source_ref;
    const split = Buffer.from(pair(2).data);
    const boundary = split.lastIndexOf("水") + 1;
    appendFileSync(f.file(), split.subarray(0, boundary));
    expect(await f.run(day(2) + 20_000)).toMatchObject(ok(0));
    expect(readFileSync(f.cursor, "utf8")).not.toContain("花盆");
    appendFileSync(f.file(), split.subarray(boundary));
    expect(await f.run(day(2) + 30_000)).toMatchObject(ok(1));

    const third = pair(3);
    appendFileSync(f.file(), third.data.slice(0, -1));
    expect(await f.run(day(3) + 20_000)).toMatchObject(ok(0));
    appendFileSync(f.file(), "\n");
    expect(await f.run(day(3) + 30_000)).toMatchObject(ok(1));

    writeFileSync(f.file(), third.data + pair(4).data);
    expect(await f.run(day(4) + 20_000)).toMatchObject(ok(1));
    renameSync(f.file(), f.file() + ".old");
    writeFileSync(f.file(), pair(4).data + pair(5).data);
    expect(await f.run(day(5) + 20_000)).toMatchObject(ok(1));
    const copy = pair(5, branch).data.replace(iso(day(5) + 10_000), iso(day(6)));
    writeFileSync(f.file(branch), copy + pair(6, branch).data);
    expect(await f.run(day(6) + 20_000)).toMatchObject(ok(1));
    // A genuinely new pair can repeat every word of an earlier one.
    appendFileSync(f.file(branch), pair(7, branch, "检查第6号花盆", "第6号有水").data);
    expect(await f.run(day(7) + 20_000)).toMatchObject(ok(1));
    expect(await f.run(day(7) + 30_000)).toMatchObject(ok(0));
    expect(await f.run(day(7) + 30_000, iso(day(5)))).toMatchObject(ok(0, 3));
    const rows = f.stored();
    expect(rows).toHaveLength(7);
    expect(new Set(rows.map(r => r.source_ref)).size).toBe(7);
    expect(rows.at(-1)?.source_ref).toBe(firstRef);
    expect(rows[0]?.source_ref?.split("#")[0]).not.toBe(firstRef?.split("#")[0]);
    expect(rows.filter(r => r.body.includes("第6号花盆"))).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain("OMIT_");
    expect(JSON.stringify(f.db.db.prepare("SELECT * FROM records_fts").all())).not.toContain("OMIT_");
    expect(readFileSync(f.cursor, "utf8")).not.toMatch(/OMIT_|花盆|orchid|qoder-fixture|q-1/);
  } finally { f.cleanup(); }
}, 15_000);

onMac("unknown authors, system, tools, private sources and credentials never enter records, FTS or the cursor", async () => {
  const f = await fixture();
  try {
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    const { ask, reply } = pair(1, main, "OMIT_PROMPT", "OMIT_ANSWER");
    const invalidAsks = [
      { type: "system" }, { origin: undefined }, { origin: { kind: "peer" } }, { humanInput: undefined },
      { humanInput: { text: "disagrees" } }, { isMeta: true }, { isSynthetic: true }, { isSidechain: true },
      { isCompactSummary: true }, { sourceToolUseID: "call" }, { private: true }, { sensitivity: "private" },
      { context: { app: "com.apple.Passwords" } }, { context: { window: "Private Browsing" } },
      { message: { ...ask.message, role: "assistant" } }, { message: { ...ask.message, content: "OMIT_PROMPT" } },
      { message: { ...ask.message, content: [text("OMIT_PROMPT"), { type: "tool_result", content: "OMIT" }] } },
      { uuid: "" }, { timestamp: "2026-02-30T00:00:00Z" }, { timestamp: "2026-02-02T01:00:00" },
      { sessionId: old }, { timestamp: iso(first - 10_000) }, { timestamp: iso(day(5)) },
    ];
    const invalidReplies = [
      { type: "progress" }, { isApiErrorMessage: true }, { isSidechain: true }, { aborted: true },
      { phase: "commentary" }, { sensitivity: "private" }, { parentUuid: "unrelated" },
      { message: { ...reply.message, stop_reason: null } }, { message: { ...reply.message, stop_reason: "max_tokens" } },
      { message: { ...reply.message, content: [text("OMIT_ANSWER"), { type: "tool_use" }] } },
      { message: { ...reply.message, content: [{ type: "thinking", text: "OMIT_ANSWER" }] } },
      { message: { ...reply.message, content: [{ type: "text", text: "OMIT_ANSWER", private: true }] } },
    ];
    const key = "sk-" + "X".repeat(21);
    const forbidden = ["<system-reminder>OMIT_SYSTEM</system-reminder>", "<thinking>OMIT_THOUGHT</thinking>",
      "[AI] OMIT_IMPERSONATION", "Bearer OMIT_BEARER", "password=OMIT_PASSWORD", key, "-----BEGIN PRIVATE KEY-----"];
    const raw = invalidAsks.map(fields => lines({ ...ask, ...fields }, reply)).join("")
      + invalidReplies.map(fields => lines(ask, { ...reply, ...fields })).join("")
      + forbidden.map(value => pair(1, main, value).data + pair(1, main, "OMIT_QUESTION", value).data).join("")
      + lines({ ...ask, cwd: "/fictional/other" }, { ...reply, cwd: "/fictional/other" })
      + lines(ask, { ...reply, message: { ...reply.message, stop_reason: null } },
        { ...reply, parentUuid: reply.uuid, message: { ...reply.message, id: "other", content: [] } })
      + lines(ask) + "{malformed OMIT_BROKEN\n" + lines(reply)
      + lines({ role: "user", content: "OMIT_GUESS" }, { role: "assistant", content: "OMIT_GUESS" })
      + pair(2).data;
    writeFileSync(f.file(), raw);
    writeFileSync(f.file(branch), lines({ ...header(branch), private: true }) + pair(1, branch, "OMIT_FOLDER").data);
    expect(await f.run(day(3))).toMatchObject(ok(1));
    expect(f.stored().map(r => r.body)).toEqual(["[我] 检查第2号花盆\n\n[AI] 第2号有水"]);
    const saved = JSON.stringify(f.db.db.prepare("SELECT * FROM records").all())
      + JSON.stringify(f.db.db.prepare("SELECT * FROM records_fts").all()) + readFileSync(f.cursor, "utf8");
    expect(saved).not.toContain("OMIT");
    expect(saved).not.toContain(key);
    expect(readFileSync(f.file(), "utf8") === raw).toBe(true);
  } finally { f.cleanup(); }
});

onMac("clearing the folder revokes the grant, a new grant starts fresh, and uninstall keeps earlier records", async () => {
  const f = await fixture();
  try {
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    writeFileSync(f.file(), pair(1).data);
    expect(await f.run()).toMatchObject(ok(1));
    expect(f.canRead()).toBe("read");
    expect(f.manager.configure(f.name, { path: "" }).values).toEqual({});
    expect(f.canRead()).toMatch(/^(?:EACCES|EPERM)$/);
    appendFileSync(f.file(), pair(2, main, "OMIT_PAUSED").data);
    const away = f.path + "-offline";
    renameSync(f.path, away);
    expect(await f.run(undefined, iso(0))).toMatchObject(ok(0));
    expect(JSON.parse(readFileSync(f.cursor, "utf8"))).toEqual({ version: 1, paused: true });
    renameSync(away, f.path);
    writeFileSync(f.file(old), pair(3, old, "OMIT_PAUSED_PROJECT").data);
    f.manager.configure(f.name, { path: f.path });
    expect(await f.run(day(4), iso(0))).toMatchObject(ok(0));
    writeFileSync(f.file(branch), pair(5, branch).data);
    expect(await f.run(day(6), iso(0))).toMatchObject(ok(1));
    expect(await f.run(day(6))).toMatchObject(ok(0));
    expect(f.stored().map(r => r.body)).toEqual(["[我] 检查第5号花盆\n\n[AI] 第5号有水", "[我] 检查第1号花盆\n\n[AI] 第1号有水"]);
    await f.manager.uninstall(f.name, false);
    expect(existsSync(f.cursor)).toBe(false);
    expect(f.manager.list()).toEqual([]);
    expect(f.stored()).toHaveLength(2);
  } finally { f.cleanup(); }
});

onMac("only direct regular session files are eligible and failure leaves progress untouched", async () => {
  const f = await fixture();
  try {
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    const outside = join(f.root, "outside.jsonl");
    writeFileSync(outside, pair(1, branch, "OMIT_LINK").data);
    symlinkSync(outside, f.file(branch));
    writeFileSync(outside + ".other", pair(1, old, "OMIT_HARDLINK").data);
    linkSync(outside + ".other", f.file(old));
    mkdirSync(join(f.path, "subagents"));
    writeFileSync(join(f.path, "subagents", main + ".jsonl"), pair(1, main, "OMIT_SUBAGENT").data);
    writeFileSync(join(f.path, "state.json"), pair(1, main, "OMIT_STATE").data);
    writeFileSync(join(f.path, "other.jsonl"), pair(1, main, "OMIT_OTHER").data);
    writeFileSync(f.file(), pair(2).data);
    expect(await f.run()).toMatchObject(ok(1));
    const before = readFileSync(f.cursor, "utf8");
    appendFileSync(f.file(), pair(3).data);
    expect(await f.run(undefined, "yesterday")).toMatchObject({ exitCode: 1, stateWritten: false });
    expect(readFileSync(f.cursor, "utf8")).toBe(before);
    expect(await f.run()).toMatchObject(ok(1));
    expect(f.stored().map(r => r.body)).toEqual(["[我] 检查第3号花盆\n\n[AI] 第3号有水", "[我] 检查第2号花盆\n\n[AI] 第2号有水"]);
    const checkpoint = readFileSync(f.cursor, "utf8");
    writeFileSync(f.cursor, "{");
    expect(await f.run()).toMatchObject({ exitCode: 1, stateWritten: false });
    expect(readFileSync(f.cursor, "utf8")).toBe("{");
    writeFileSync(f.cursor, checkpoint);
    f.manager.configure(f.name, { path: join(f.root, "projects") });
    expect(await f.run()).toMatchObject({ exitCode: 1, stateWritten: false });
    expect(readFileSync(f.cursor, "utf8")).toBe(checkpoint);
  } finally { f.cleanup(); }
});

onMac("rejection, lost checkpoint and selective replay retain independent progress and the host redaction policy", async () => {
  const f = await fixture();
  try {
    expect(await f.run(first - 1)).toMatchObject(ok(0));
    const initial = readFileSync(f.cursor, "utf8");
    writeFileSync(f.file(), pair(1).data);
    const ingest = spyOn(f.db, "ingest").mockReturnValueOnce({
      accepted: 0, duplicates: 0, rejected: [{ index: 0, errors: ["synthetic rejection"] }],
    });
    try { expect(await f.run()).toMatchObject({ failure: "rejected", rejected: 1, stateWritten: false }); }
    finally { ingest.mockRestore(); }
    expect(readFileSync(f.cursor, "utf8")).toBe(initial);
    expect(await f.run()).toMatchObject(ok(1));
    writeFileSync(f.cursor, initial);
    expect(await f.run()).toMatchObject(ok(0, 1));

    // This synthetic pattern is handled by the Hub, independently of the
    // plugin's conservative exclusions. Neither FTS nor the cursor can leak it.
    const synthetic = "sk_test_" + "z".repeat(24);
    appendFileSync(f.file(), pair(2, main, "检查脱敏", synthetic).data + pair(3).data);
    expect(await f.run(undefined, iso(day(3)))).toMatchObject(ok(1));
    expect(await f.run()).toMatchObject(ok(1));
    expect(f.stored()).toHaveLength(3);
    expect(f.stored()[1]).toMatchObject({ sensitivity: "redacted", body: "[我] 检查脱敏\n\n[AI] [已脱敏:Stripe]" });
    expect(JSON.stringify(f.db.db.prepare("SELECT * FROM records_fts").all())).not.toContain(synthetic);
    expect(readFileSync(f.cursor, "utf8")).not.toContain(synthetic);
    expect(await f.run()).toMatchObject(ok(0));
  } finally { f.cleanup(); }
});

test("only a final, parent-linked answer qualifies, including a separate stop row after a timezone offset", async () => {
  const { turns } = await import(join(example, "transcript.mjs"));
  const project = join("projects", "-fictional-orchid");
  const { ask, reply } = pair(1);
  const parts = { ...reply, timestamp: "2026-02-02T09:00:09+08:00", message: {
    ...reply.message, stop_reason: undefined, content: [{ type: "thinking", thinking: "OMIT" }, text("水量")],
  } };
  const end = { ...reply, uuid: "last", parentUuid: parts.uuid, message: { ...reply.message, content: [text("足够")] } };
  const parse = (...rows: unknown[]) => turns(lines(...rows).split("\n"), main, project, first - 1);
  expect(parse(ask, parts)).toEqual([]);
  expect(parse(ask, parts, end)).toMatchObject([{
    start: first, end: first + 10_000, body: "[我] 检查第1号花盆\n\n[AI] 水量足够",
  }]);
  expect(parse(ask, parts, { ...end, parentUuid: "orphan" })).toEqual([]);
  expect(parse({ ...header(main), directories: ["/fictional/elsewhere"] }, ask, reply)).toEqual([]);
  expect(parse({ type: "runtime-config", sessionId: main, isPrivate: true }, ask, reply)).toEqual([]);
  expect(parse({ type: "session_meta", data: { source: "subagent" } }, ask, reply)).toEqual([]);
});
