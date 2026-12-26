import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sample from "../../schema/fixtures/capture-pauses.json";
import { capturePauses, capturePeriod } from "../../packages/record/capture-pauses.ts";
import { PluginManager, pluginSource, type PluginManifest } from "../src/plugin-manager.ts";
import { runPlugin } from "../src/run-plugin.ts";
import { startServer } from "../src/server.ts";
import { fixture, setup } from "./helpers.ts";

const id = "ext-paper-orchard", source = pluginSource(id);
const manifest: PluginManifest = { schema: 1, id, name: "Paper Orchard", version: "1", description: "Synthetic notes",
  entry: "main.mjs", permissions: [], config: [] };
const iso = (time: number) => new Date(time).toISOString();
const [off, on, stop, restart] = sample.intervals;
const session = (ref: string, from: number, to?: number) => fixture({
  source, source_ref: ref, capture: { method: "file" }, context: { extra: { ai_session: 1 } },
  t_start: iso(from), ...(to === undefined ? {} : { kind: "span", t_end: iso(to) }),
  body: "[我] 检查纸果园\n\n[AI] 果苗正常",
});

test("Windows switches retain only observed disabled periods and never publish them in plugin settings", async () => {
  const ctx = setup();
  try {
    const manager = new PluginManager(ctx.dir);
    const old = { manifest, values: {}, origin: "fixture", enabled: false };
    mkdirSync(manager.path(id));
    const file = join(manager.path(id), "installed.json");
    writeFileSync(file, JSON.stringify(old));
    const history = () => new PluginManager(ctx.dir).forRun(id).pauseHistory;
    expect(manager.setEnabled(id, true, off - 1)).toEqual({ ...old, enabled: true });
    expect(history()).toEqual([]);
    for (const [i, at] of sample.intervals.entries()) {
      const enabled = i % 2 === 1;
      expect(manager.setEnabled(id, enabled, at)).toEqual({ ...old, enabled });
      expect(manager.setEnabled(id, enabled, at + 1)).toEqual({ ...old, enabled });
      expect(manager.configure(id, {})).toEqual({ ...old, enabled });
      expect(history()).toEqual(sample.intervals.slice(0, i + 1));
    }
    expect(await manager.dispatch({ action: "list" })).toEqual({ plugins: [{ ...old, enabled: true }] });
    expect(await manager.dispatch({ action: "get", id })).toEqual({ plugin: { ...old, enabled: true } });
    manager.setEnabled(id, false, restart + 2);
    manager.setEnabled(id, true, restart + 2);
    expect(history()).toEqual(sample.intervals);
    manager.setEnabled(id, false, restart + 10);
    expect(() => manager.setEnabled(id, true, restart + 5)).toThrow();
    expect(history()).toEqual([...sample.intervals, restart + 10]);
    manager.setEnabled(id, true, restart + 20);
    const periods = capturePauses({ RA_CAPTURE_PAUSES: JSON.stringify(history()) });
    expect(capturePeriod(periods, restart + 15) % 2).toBe(1);
    expect(capturePeriod(periods, restart + 20) % 2).toBe(0);
    // A clock rollback must never prevent a stop, even if the times can no longer be trusted.
    expect(manager.setEnabled(id, false, off - 1).enabled).toBe(false);
    expect(() => manager.setEnabled(id, true, restart + 30)).toThrow();
    expect(() => history()).toThrow();
    expect(JSON.parse(readFileSync(file, "utf8")).pauseHistory).toEqual([...periods, off - 1]);
  } finally { ctx.cleanup(); }
});

const withSnapshot = test.skipIf(process.platform === "win32" && !process.env.RA_WINDOWS_PLUGIN_BROKER);
withSnapshot("a missing final stop cannot be repaired by re-enabling, reconfiguring or installing a pending update", async () => {
  const ctx = setup();
  const folder = mkdtempSync(join(tmpdir(), "tacit-orchard-"));
  try {
    const manager = new PluginManager(ctx.dir);
    const file = join(manager.path(id), "installed.json");
    mkdirSync(manager.path(id));
    const saved = { manifest, origin: folder, values: {}, enabled: false, pauseHistory: [100, 200, 300] };
    writeFileSync(file, JSON.stringify(saved));
    writeFileSync(join(folder, "plugin.json"), JSON.stringify({ ...manifest, version: "2" }));
    writeFileSync(join(folder, manifest.entry), "");
    const preview = await manager.prepare(folder, id);
    const truncated = JSON.stringify({ ...saved, pauseHistory: [100, 200] });
    writeFileSync(file, truncated);
    expect(() => manager.setEnabled(id, true, 400)).toThrow();
    expect(() => manager.configure(id, {})).toThrow();
    expect(() => manager.install(preview.ticket, {}, id)).toThrow();
    expect(() => new PluginManager(ctx.dir).forRun(id)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(truncated);

    writeFileSync(file, JSON.stringify(saved));
    manager.setEnabled(id, true, 400);
    const history = new PluginManager(ctx.dir).forRun(id).pauseHistory;
    expect(history).toEqual([100, 200, 300, 400]);
    expect(capturePeriod(history, 350) % 2).toBe(1);
  } finally { ctx.cleanup(); rmSync(folder, { recursive: true, force: true }); }
});

test("invalid saved switches and boundaries stay unreadable across repeated changes and a restart", () => {
  const ctx = setup();
  try {
    const manager = new PluginManager(ctx.dir);
    mkdirSync(manager.path(id));
    const file = join(manager.path(id), "installed.json");
    for (const [enabled, pauseHistory] of [
      [false, [100, 200]], [false, []], [true, [100]], [true, [false, true]], [true, [0.25, 2]], [true, [1, 1]],
      [true, [-1, 1]], [false, [100, 200, 150]], [true, [0, Number.MAX_SAFE_INTEGER + 1]],
      [true, null], [true, "broken"], [1, [100, 200]], [undefined, [100]],
    ]) {
      const saved = JSON.stringify({ manifest, origin: "fixture", values: {}, enabled, pauseHistory });
      writeFileSync(file, saved);
      expect(() => manager.forRun(id)).toThrow();
      expect(() => manager.setEnabled(id, true, 400)).toThrow();
      expect(readFileSync(file, "utf8")).toBe(saved);
      for (const on of [false, false, true]) {
        if (!on && typeof enabled === "boolean") expect(manager.setEnabled(id, false, 400).enabled).toBe(false);
        else expect(() => manager.setEnabled(id, on, 400)).toThrow();
      }
      const reopened = new PluginManager(ctx.dir);
      expect(() => reopened.forRun(id)).toThrow();
      expect(() => reopened.configure(id, {})).toThrow();
      expect(() => reopened.setEnabled(id, true, 401)).toThrow();
      if (enabled === true) expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ enabled: false, pauseHistory });
      else expect(readFileSync(file, "utf8")).toBe(saved);
    }
  } finally { ctx.cleanup(); }
});

test.each([true, false])("Windows can stop and remove a damaged extension (enabled=%s) without repairing it", async enabled => {
  const ctx = setup();
  try {
    const manager = new PluginManager(ctx.dir);
    const other = "ext-other";
    const damaged = { manifest, origin: "fixture", values: {}, enabled, pauseHistory: enabled ? [100] : [100, 200] };
    const healthy = { ...damaged, manifest: { ...manifest, id: other }, enabled: true, pauseHistory: [100, 200] };
    for (const entry of [damaged, healthy]) {
      const folder = manager.path(entry.manifest.id);
      mkdirSync(folder);
      writeFileSync(join(folder, "installed.json"), JSON.stringify(entry));
    }
    expect(manager.list()).toHaveLength(2);
    const stopped = manager.setEnabled(id, false, 400);
    expect(stopped).toEqual({ manifest, origin: "fixture", values: {}, enabled: false });
    await expect(manager.uninstall(id, true)).rejects.toThrow();
    const reopened = new PluginManager(ctx.dir);
    expect(reopened.installed(id)).toEqual(stopped);
    expect(() => reopened.forRun(id)).toThrow();
    expect(() => reopened.setEnabled(id, true, 401)).toThrow();
    await manager.uninstall(id, false);
    expect(existsSync(manager.path(id))).toBe(false);
    expect(manager.forRun(other).pauseHistory).toEqual(healthy.pauseHistory);
  } finally { ctx.cleanup(); }
});

test("host drops the entire marked turn on any pause overlap before stdio, including both message timestamps", async () => {
  const ctx = setup();
  try {
    const entry = join(ctx.dir, "fixture.mjs");
    const kept = [
      session("before", off - 2, off - 1), session("resumed", on, stop - 1), session("restarted", restart),
      fixture({ source, source_ref: "file", t_start: iso(stop) }),
      fixture({ source, source_ref: "other", context: { extra: { ai_session: "1" } }, t_start: iso(off) }),
    ];
    const hidden = [
      session("answer", off - 1, off), session("start", off), session("question", on - 1, on),
      session("across", off - 1, on + 1), session("disabled", stop, restart - 1),
      session("across-both", off - 1, restart), session("across-stop", on, restart),
    ];
    const run = async (records: typeof kept) => {
      writeFileSync(entry, `for (const record of ${JSON.stringify(records)}) console.log(JSON.stringify({ type: "record", record }));
        console.log(JSON.stringify({ type: "checkpoint", state: { count: ${records.length} } }));`);
      let sent: string[] = [];
      const summary = await runPlugin({
        name: id, command: [process.execPath, entry], dataDir: ctx.dir, allowedSource: source, manifestName: manifest.name,
        extensionPauses: [[off, on], [stop, restart]], transport: "stdio", stdio: {
          write(line) { sent = JSON.parse(line).records.map((r: { source_ref: string }) => r.source_ref); },
          input: (async function* () {
            yield JSON.stringify({ type: "ingest_result", id: 1, ok: true, result: { accepted: sent.length, duplicates: 0, rejected: [] } }) + "\n";
          })(),
        },
      });
      return { summary, sent };
    };
    const { summary, sent } = await run([...kept, ...hidden]);
    expect(sent).toEqual(kept.map(record => record.source_ref!));
    expect(summary).toMatchObject({ accepted: kept.length, filtered: hidden.length, rejected: 0, stateWritten: true });
    expect(await run(hidden)).toMatchObject({ sent: [], summary: { accepted: 0, filtered: hidden.length, stateWritten: true } });
    const checkpoint = join(ctx.dir, "plugins", id, "state.json");
    expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual({ count: hidden.length });
    expect(await run([session("invalid", restart + 1, restart)])).toMatchObject({
      sent: [], summary: { rejected: 1, stateWritten: false },
    });
    expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual({ count: hidden.length });
  } finally { ctx.cleanup(); }
});

test.skipIf(process.platform !== "darwin")("installed CLI filters normal, explicit and lost-cursor reads without sharing host pauses with the sandbox", async () => {
  const ctx = setup();
  const server = startServer({ db: ctx.db, token: ctx.config.token, port: 0 });
  try {
    const folder = join(ctx.dir, "fixture"), manager = new PluginManager(ctx.dir);
    mkdirSync(folder);
    writeFileSync(join(folder, "plugin.json"), JSON.stringify(manifest));
    const hidden = [session("global", off), session("extension", stop - 1, restart)];
    const visible = [session("prior", off - 1), session("new", restart), fixture({ source, source_ref: "static", t_start: iso(stop) })];
    writeFileSync(join(folder, manifest.entry), `
      import { existsSync, readFileSync } from "node:fs";
      if (Object.keys(process.env).some(k => k.includes("PAUSES")) || process.env.RA_DATA_DIR ||
          process.env.RA_PLUGIN_CONFIG !== "{}") throw Error("host settings exposed");
      let denied = false;
      try { readFileSync("../installed.json"); } catch (e) { denied = e.code === "EPERM" || e.code === "EACCES"; }
      if (!denied) throw Error("host metadata exposed");
      if (process.argv.includes("--since") || !existsSync(process.argv[process.argv.indexOf("--state") + 1])) {
        for (const record of ${JSON.stringify([...hidden, ...visible])}) console.log(JSON.stringify({ type: "record", record }));
      }
      console.log(JSON.stringify({ type: "checkpoint", state: { done: true } }));`);
    manager.install((await manager.prepare(folder)).ticket, {});
    const cursor = join(ctx.dir, "plugins", id, "state.json");
    const run = async (args: string[] = [], env: Record<string, string> = {}) => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli.ts"), "plugin-run", id,
        "--hub", `http://127.0.0.1:${server.port}`, ...args], {
        env: { PATH: process.env.PATH, RA_DATA_DIR: ctx.dir, RA_CAPTURE_PAUSES: JSON.stringify([off, on]),
          RA_EXTENSION_PAUSES: JSON.stringify([stop, restart]), ...env }, stdout: "pipe", stderr: "pipe",
      });
      const [out, error, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { code, error, summary: JSON.parse(out) };
    };
    const replay = ["--since", iso(off - 10)];
    const expected = { code: 0, error: "", summary: { accepted: 0, duplicates: 3, filtered: 2, stateWritten: true } };
    expect(await run()).toMatchObject({ code: 0, error: "", summary: { accepted: 3, filtered: 2, stateWritten: true } });
    expect(await run()).toMatchObject({ summary: { accepted: 0, duplicates: 0, filtered: 0, stateWritten: true } });
    expect(await run(replay)).toMatchObject(expected);
    expect(JSON.parse(readFileSync(cursor, "utf8"))).toEqual({ done: true });
    rmSync(cursor);
    for (const [key, value] of Object.entries({ RA_CAPTURE_PAUSES: "[123456789]", RA_EXTENSION_PAUSES: "[123456789,1]" })) {
      const invalid = await run(replay, { [key]: value });
      expect(invalid.code).toBe(1);
      expect(JSON.stringify(invalid)).not.toContain("123456789");
      expect(existsSync(cursor)).toBe(false);
    }
    expect(await run()).toMatchObject(expected);
    for (const row of hidden) expect(ctx.db.get(row.id)).toBeNull();
    for (const row of visible) expect(ctx.db.get(row.id)?.body).toBe(row.body);
  } finally { await server.stop(true); ctx.cleanup(); }
}, 15_000);
