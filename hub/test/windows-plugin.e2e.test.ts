import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "../src/server.ts";
import { ensureWindowsDevice } from "../src/windows-device.ts";
import { fixture, setup } from "./helpers.ts";

// Build windows/src-tauri's Tacit binary, then set RA_WINDOWS_PLUGIN_BROKER
// to that executable. The test only starts its filesystem subcommand.
const accept = test.skipIf(process.platform !== "win32" || !process.env.RA_WINDOWS_PLUGIN_BROKER);
const cli = process.env.TACIT_PLUGIN_TEST_RUNTIME_DIR
  ? join(process.env.TACIT_PLUGIN_TEST_RUNTIME_DIR, "hub/src/cli.ts")
  : join(import.meta.dir, "../src/cli.ts");

async function isolated(run: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>) {
  const h = harness();
  try { await run(h); }
  finally {
    await h.server.stop(true);
    h.context.cleanup();
    rmSync(h.root, { recursive: true, force: true });
  }
}

function harness() {
  const root = mkdtempSync(join(tmpdir(), "tacit-plugin-fixture-"));
  const context = setup();
  const device = ensureWindowsDevice(context.dir);
  const server = startServer({ db: context.db, token: context.config.token, port: Number(process.env.TACIT_PLUGIN_TEST_PORT ?? 0) });
  const url = `http://127.0.0.1:${server.port}`;
  const env = { ...process.env, RA_DATA_DIR: context.dir };
  async function command(args: string[], input = "", extra?: Record<string, string>) {
    const child = Bun.spawn([process.execPath, cli, ...args], {
      env: { ...env, ...extra }, windowsHide: true, stdin: new Blob([input]),
      stdout: "pipe", stderr: "pipe", signal: AbortSignal.timeout(45_000),
    });
    const [output, diagnostic, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ]);
    if (!output.trim()) throw new Error(`Missing ${args[0]} response (${code}): ${diagnostic}`);
    return { code, value: JSON.parse(output) as any, diagnostic };
  }
  const manage = (action: string, options: object = {}) => command(["plugins"], JSON.stringify({ action, ...options }));
  const runPlugin = (id: string, args: string[] = [], override?: Record<string, string>) => command(["plugin-run", id, "--hub", url, ...args], "", override);
  async function install(source: string, values: object) {
    const { code, value } = await manage("prepare", { source });
    expect({ code, error: value.error }).toEqual({ code: 0, error: undefined });
    const id = value.preview.manifest.id;
    const result = await manage("install", { id, ticket: value.preview.ticket, values });
    expect(result.value.plugin?.enabled).toBe(false);
    return id;
  }
  return { root, context, server, url, device, manage, runPlugin, install };
}

accept("Windows native file and chat plugins import through the Hub, preserve state on update and support both uninstall choices", async () => {
  await isolated(async ({ root, context, device, url, manage, runPlugin, install }) => {
    const source = join(root, "text-plugin");
    cpSync(join(import.meta.dir, "../../examples/text-file-plugin"), source, { recursive: true });
    const path = join(root, "虚构笔记.txt");
    const secret = "sk-" + "x".repeat(28);
    writeFileSync(path, `Paper kite test note. ${secret}`);
    expect((await manage("inspect", { source: path, directory: false })).value.path).toBe(path);
    const id = await install(source, { path });
    const cursor = join(context.dir, "plugins", id, "state.json");
    expect((await runPlugin(id)).value.failure).toBe("disabled");
    expect(existsSync(cursor)).toBe(false);
    // Preparation copied code without running it. Subsequent origin edits cannot change the installed snapshot.
    const original = readFileSync(join(source, "main.ts"), "utf8");
    writeFileSync(join(source, "main.ts"), 'throw new Error("origin file changed")');
    expect((await manage("enable", { id, enabled: true })).code).toBe(0);
    const first = await runPlugin(id);
    expect(first).toMatchObject({ code: 0, value: { accepted: 1, rejected: 0, stateWritten: true } });
    const [summary] = context.db.list(new URLSearchParams({ source: "plugin.ext_text_file" })).records;
    expect(summary?.id).toBeString();
    const record = context.db.get(summary!.id!);
    expect(record?.device).toBe(device);
    expect(record?.body).toContain("已脱敏");
    expect(record?.body).not.toContain(secret);
    expect((await runPlugin(id)).value).toMatchObject({ accepted: 0, duplicates: 0 });
    expect((await runPlugin(id, ["--since", "2020-01-01T00:00:00Z"])).value).toMatchObject({ duplicates: 1, stateWritten: true });
    const edited = "纸鸢换了新的尾巴 🪁";
    writeFileSync(path, edited);
    expect((await runPlugin(id)).value).toMatchObject({ accepted: 1, duplicates: 0, stateWritten: true });
    const versions = context.db.list(new URLSearchParams({ source: "plugin.ext_text_file" })).records;
    expect(versions).toHaveLength(2);
    expect(versions.map(row => context.db.get(row.id!)?.body)).toContain(edited);
    expect(JSON.parse(readFileSync(cursor, "utf8")).digest).toBe(createHash("sha256").update(path + "\0" + edited).digest("hex"));
    expect((await runPlugin(id)).value).toMatchObject({ accepted: 0, duplicates: 0 });
    const checkpoint = readFileSync(cursor, "utf8");
    expect((await manage("enable", { id, enabled: false })).code).toBe(0);
    writeFileSync(path, "A new paper kite note");
    expect((await runPlugin(id)).value.failure).toBe("disabled");
    expect(readFileSync(cursor, "utf8")).toBe(checkpoint);

    writeFileSync(join(source, "main.ts"), original + `\n
      const sample = "Kite\\0🪁";
      if (new TextDecoder().decode(new TextEncoder().encode(sample)) !== sample) throw Error("UTF-8 round trip");
    `);
    const manifestFile = join(source, "plugin.json");
    writeFileSync(manifestFile, JSON.stringify({ ...JSON.parse(readFileSync(manifestFile, "utf8")), version: "1.1.0" }));
    const { value: { preview } } = await manage("prepare", { source, id });
    expect(preview.values.path).toBe(path);
    expect((await manage("install", { id, ticket: preview.ticket, values: preview.values })).value.plugin)
      .toMatchObject({ enabled: false, manifest: { version: "1.1.0" } });
    expect(readFileSync(cursor, "utf8")).toBe(checkpoint);
    expect((await manage("enable", { id, enabled: true })).code).toBe(0);
    expect((await runPlugin(id)).value).toMatchObject({ accepted: 1, stateWritten: true });
    expect((await manage("uninstall", { id, deleteRecords: false })).code).toBe(0);
    expect(existsSync(cursor)).toBe(false);
    expect(context.db.get(record!.id)).not.toBeNull();

    const chat = join(root, "chat-plugin");
    cpSync(join(import.meta.dir, "../../examples/chat-export-plugin"), chat, { recursive: true });
    const transcript = join(root, "虚构聊记录.jsonl");
    const row = { chat_id: "kites", chat: "Kite club", sender: "Robin", from_me: 0, group: 1, time: new Date().toISOString() };
    writeFileSync(transcript, JSON.stringify({ ...row, message_id: "one", text: "Bring the paper kite." }) + "\n");
    const chatId = await install(chat, { path: transcript });
    expect((await manage("enable", { id: chatId, enabled: true })).code).toBe(0);
    expect(await runPlugin(chatId)).toMatchObject({ code: 0, value: { accepted: 1, stateWritten: true } });
    writeFileSync(transcript, JSON.stringify({ ...row, message_id: "two", text: "I brought the string." }) + "\n", { flag: "a" });
    expect(await runPlugin(chatId)).toMatchObject({ code: 0, value: { accepted: 1, stateWritten: true } });
    expect((await runPlugin(chatId)).value.accepted).toBe(0);
    expect(context.db.list(new URLSearchParams({ source: "plugin.ext_chat_export" })).records).toHaveLength(2);
    expect((await manage("enable", { id: chatId, enabled: false })).code).toBe(0);
    expect((await manage("uninstall", { id: chatId, deleteRecords: true, hub: url })).value.deleted).toBe(2);
    expect(context.db.list(new URLSearchParams({ source: "plugin.ext_chat_export" })).records).toHaveLength(0);
    expect(context.db.get(record!.id)).not.toBeNull();
    await install(chat, { path: transcript });
    expect((await manage("enable", { id: chatId, enabled: true })).code).toBe(0);
    expect((await runPlugin(chatId)).value).toMatchObject({ accepted: 0, duplicates: 2 });
  });
}, 240_000);

accept("Windows plugin-run keeps pauses through an update and reimport without sharing them with QuickJS", async () => {
  await isolated(async ({ root, context, install, manage, runPlugin }) => {
    const folder = join(root, "orchard"), file = join(root, "turns.json");
    mkdirSync(folder);
    writeFileSync(file, "[]");
    const id = "ext-paper-orchard", source = "plugin.ext_paper_orchard";
    writeFileSync(join(folder, "plugin.json"), JSON.stringify({
      schema: 1, id, name: "Paper Orchard", version: "1", description: "Synthetic notes",
      entry: "main.mjs", permissions: [], access: { readFiles: ["path"] },
      config: [{ key: "path", label: "Input", type: "string", required: true }],
    }));
    writeFileSync(join(folder, "main.mjs"), `
      import { readFileSync } from "node:fs";
      import { join } from "node:path";
      const config = JSON.parse(process.env.RA_PLUGIN_CONFIG);
      if (Object.keys(process.env).join() !== "RA_PLUGIN_CONFIG" || Object.keys(config).join() !== "path") throw Error();
      let denied = false;
      try { readFileSync(join(process.cwd(), "..", "installed.json")); } catch (e) { denied = e.code === "EACCES"; }
      if (!denied) throw Error();
      for (const record of JSON.parse(readFileSync(config.path, "utf8"))) console.log(JSON.stringify({ type: "record", record }));
      console.log(JSON.stringify({ type: "checkpoint", state: { done: true } }));`);
    await install(folder, { path: file });
    const toggle = async (enabled: boolean) => {
      const response = await manage("enable", { id, enabled });
      expect(response.code).toBe(0);
      expect(response.value.plugin).not.toHaveProperty("pauseHistory");
    };
    await toggle(true);
    await toggle(false);
    const stopped = new Date().toISOString();
    const { value: { preview } } = await manage("prepare", { source: folder, id });
    expect((await manage("install", { id, ticket: preview.ticket, values: { path: file } })).code).toBe(0);
    await toggle(true);
    const contextAI = { extra: { ai_session: 1 } };
    const during = fixture({ source, source_ref: "disabled", t_start: stopped, context: contextAI });
    const global = fixture({ source, source_ref: "global", t_start: "2025-01-01T00:00:00Z", context: contextAI });
    const after = fixture({ source, source_ref: "after", t_start: new Date().toISOString(), context: contextAI });
    const note = fixture({ source, source_ref: "note", t_start: stopped });
    writeFileSync(file, JSON.stringify([during, global, after, note]));
    const from = Date.parse(global.t_start), env = { RA_CAPTURE_PAUSES: JSON.stringify([from, from + 1000]) };
    expect(await runPlugin(id, [], env)).toMatchObject({ code: 0, value: { accepted: 2, filtered: 2, stateWritten: true } });
    rmSync(join(context.dir, "plugins", id, "state.json"));
    expect(await runPlugin(id, ["--since", global.t_start], env)).toMatchObject({
      code: 0, value: { accepted: 0, duplicates: 2, filtered: 2, stateWritten: true },
    });
    for (const record of [during, global]) expect(context.db.get(record.id)).toBeNull();
    for (const record of [after, note]) expect(context.db.get(record.id)?.body).toBe(record.body);

    // Damage the enabled extension's history. Stopping it before uninstall must
    // not turn the unmatched boundary into permission to resume.
    const settings = join(context.dir, "extensions", id, "installed.json");
    const saved = JSON.parse(readFileSync(settings, "utf8"));
    writeFileSync(settings, JSON.stringify({ ...saved, pauseHistory: [from] }));
    expect((await runPlugin(id)).code).not.toBe(0);
    await toggle(false);
    const stoppedPlugin = (await manage("get", { id })).value.plugin;
    expect(stoppedPlugin.enabled).toBe(false);
    expect(stoppedPlugin).not.toHaveProperty("pauseHistoryInvalid");
    expect((await manage("uninstall", { id, deleteRecords: true })).code).not.toBe(0);
    expect((await manage("enable", { id, enabled: true })).code).not.toBe(0);
    await toggle(false);
    expect((await manage("uninstall", { id, deleteRecords: false })).code).toBe(0);
    expect(existsSync(settings)).toBe(false);
    for (const record of [after, note]) expect(context.db.get(record.id)?.body).toBe(record.body);
  });
}, 240_000);

accept("Windows native isolation denies outside reads, link aliases, writes, subprocesses and network; missing isolation fails closed", async () => {
  await isolated(async ({ root, context, manage, runPlugin, install }) => {
    const allowed = join(root, "grant"), elsewhere = join(root, "outside"), source = join(root, "source");
    for (const folder of [allowed, elsewhere, source, join(allowed, "nested")]) mkdirSync(folder);
    const inside = join(allowed, "nested", "input.txt"), outside = join(elsewhere, "outside.txt");
    writeFileSync(inside, "approved synthetic content");
    writeFileSync(outside, "unrelated synthetic content");
    const alias = join(allowed, "junction");
    symlinkSync(elsewhere, alias, "junction");
    linkSync(outside, join(allowed, "hardlink.txt"));
    const id = "ext-guard-probe", sourceName = "plugin.ext_guard_probe";
    const manifest = {
      schema: 1, id, name: "Sandbox fixture", version: "1.0", description: "Synthetic sandbox check",
      entry: "main.mjs", permissions: [], access: { readDirectories: ["folder"] },
      config: [{ key: "folder", label: "Folder", type: "string", required: true }],
    };
    writeFileSync(join(source, "plugin.json"), JSON.stringify(manifest));
    writeFileSync(join(source, "local.mjs"), 'export const expected = "approved synthetic content";');
    const saved = fixture({ source: sourceName, source_ref: "permitted-run", body: "Passed read-only checks." });
    const excluded = fixture({ source: sourceName, source_ref: "private-window", context: { window: "Chrome Incognito" } });
    const cursor = join(context.dir, "plugins", id, "state.json");
    writeFileSync(join(source, "main.mjs"), `
      import * as fs from "node:fs";
      import {join} from "node:path";
      import {expected} from "./local.mjs";
      const {folder} = JSON.parse(process.env.RA_PLUGIN_CONFIG);
      const local = join(folder, "nested", "input.txt");
      if (fs.readFileSync(local,"utf8") !== expected || !fs.readdirSync(join(folder, "nested")).includes("input.txt")) throw Error("expected input");
      if (await Bun.file(local).text() !== expected) throw Error("Bun file shim failed");
      if (process.env.RA_DATA_DIR || process.env.USERPROFILE || typeof fetch !== "undefined" || typeof fs.writeFileSync !== "undefined" || typeof Bun.spawn !== "undefined") throw Error("unexpected capability");
      function denied(operation) {
        let refused = false;
        try { operation(); } catch (error) { refused = error.code === "EACCES"; }
        if (!refused) throw Error("expected access denial");
      }
      denied(() => fs.readFileSync(${JSON.stringify(outside)}, "utf8"));
      denied(() => fs.readFileSync(${JSON.stringify(join(context.dir, "token"))}, "utf8"));
      denied(() => fs.readFileSync(join(folder, "junction", "outside.txt"), "utf8"));
      denied(() => fs.readFileSync(join(folder, "hardlink.txt"), "utf8"));
      for (const name of ["node:child_process", "node:net", "bun:ffi", "node:fs/unsupported"]) {
        let refused = false; try { await import(name); } catch { refused = true; }
        if (!refused) throw Error("unexpected module capability");
      }
      for (const record of ${JSON.stringify([saved, excluded])}) console.log(JSON.stringify({type:"record",record}));
      console.log(JSON.stringify({type:"checkpoint",state:{completed:true}}));
    `);
    // Installing with a link as the grant and inspecting the private test database directory both fail.
    const { value: { preview } } = await manage("prepare", { source });
    expect((await manage("install", { id, ticket: preview.ticket, values: { folder: alias } })).code).toBe(1);
    expect((await manage("inspect", { source: context.dir, directory: true })).code).toBe(1);
    expect((await manage("install", { id, ticket: preview.ticket, values: { folder: allowed } })).code).toBe(0);
    expect((await manage("enable", { id, enabled: true })).code).toBe(0);
    expect(await runPlugin(id, [], { RA_WINDOWS_PLUGIN_BROKER: join(root, "missing-broker.exe") }))
      .toMatchObject({ code: 1, value: { failure: "sandbox" } });
    expect(existsSync(cursor)).toBe(false);
    const good = await runPlugin(id);
    expect(good).toMatchObject({ code: 0, value: { accepted: 1, filtered: 1, stateWritten: true } });
    expect(context.db.get(saved.id)?.body).toBe(saved.body);
    expect(context.db.get(excluded.id)).toBeNull();
    expect(readFileSync(outside, "utf8")).toBe("unrelated synthetic content");
    const checkpoint = readFileSync(cursor, "utf8");
    renameSync(allowed, join(root, "old-grant"));
    symlinkSync(elsewhere, allowed, "junction");
    expect((await runPlugin(id)).value).toMatchObject({ failure: "permission", stateWritten: false });
    expect(readFileSync(cursor, "utf8")).toBe(checkpoint);
  });
}, 240_000);
