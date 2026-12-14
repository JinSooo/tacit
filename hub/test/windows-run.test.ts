import { expect, spyOn, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { spawn, spawnSync } from "node:child_process";
import * as childProcess from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SUPERVISED_STDIN_ENV, defaultSupervisorSpawn, runSupervisor, type SupervisedExit } from "../src/supervisor.ts";
import { exitAfterClosing } from "../src/cli.ts";
import { repositoryRemote, resolveRepository } from "../src/distill/repos.ts";
import { systemProxyReader } from "../src/net/system-proxy.ts";
import { backgroundGitReady } from "../src/git-ready.ts";
import { gitRevision, PluginManager } from "../src/plugin-manager.ts";
import { runPlugin } from "../src/run-plugin.ts";
import { setup } from "./helpers.ts";

test("distill exits on supervisor EOF even when closing its database throws", () => {
  const exits: number[] = [];
  expect(() => exitAfterClosing(() => { throw new Error("synthetic database close error"); },
    status => { exits.push(status); })).toThrow("synthetic database close error");
  expect(exits).toEqual([0]);
});

test("background git, registry and plugin children request hidden Windows consoles", async () => {
  const ctx = setup();
  // Settle the cached macOS developer-tools probe before mocking, so the call count does not depend on file order.
  backgroundGitReady();
  const sync = spyOn(childProcess, "spawnSync").mockReturnValue({ status: 1, stdout: "", stderr: "", pid: 0, signal: null, output: [] });
  const child = spyOn(childProcess, "spawn");
  const refresh = spyOn(childProcess, "execFile").mockReturnValue(new childProcess.ChildProcess());
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    expect(resolveRepository(ctx.dir, [])).toBeNull();
    expect(repositoryRemote(ctx.dir)).toBeNull();
    expect(() => gitRevision(ctx.dir)).toThrow("无法确定插件提交");
    await expect(new PluginManager(ctx.dir).prepare("https://git.example.invalid/plugin.git")).rejects.toThrow("无法读取 Git 仓库");
    const registry = systemProxyReader("win32");
    registry();
    clock.mockReturnValue(now + 30_000);
    registry();
    expect(sync.mock.calls).toHaveLength(5);
    for (const options of sync.mock.calls.map(call => call[2])) expect(options).toMatchObject({ windowsHide: true });
    expect(refresh.mock.calls).toHaveLength(1);
    expect(refresh.mock.calls[0]![2]).toMatchObject({ windowsHide: true });
    expect(await runPlugin({ db: ctx.db, dataDir: ctx.dir, name: "console-fixture",
      command: [process.execPath, "-e", "process.exit(0)"] })).toMatchObject({ exitCode: 0 });
    expect(child.mock.calls).toHaveLength(1);
    expect(child.mock.calls[0]![2]).toMatchObject({ windowsHide: true });
  } finally {
    clock.mockRestore(); refresh.mockRestore(); child.mockRestore(); sync.mockRestore(); ctx.cleanup();
  }
});

test("stdin EOF wakes pending restarts, stops running children, and waits for exit", async () => {
  const input = new PassThrough(), signals = new EventEmitter();
  const stopped: string[] = [];
  const { promise: runningExit, resolve } = Promise.withResolvers<SupervisedExit>();
  let runs = 0, done = false;
  const run = runSupervisor({
    specs: [{ name: "serve", command: [] }, { name: "distill", command: [] }],
    stdin: input, signalTarget: signals, log: () => {}, initialBackoffMs: 30_000,
    spawn: spec => {
      runs++;
      return {
        kill: signal => { stopped.push(`${spec.name}:${signal}`); return true; },
        exited: spec.name === "serve" ? runningExit : Promise.resolve({ code: 1, signal: null }),
      };
    },
  }).then(() => { done = true; });
  input.write("ignore this input");
  expect(stopped).toEqual([]);
  await new Promise(resolve => setImmediate(resolve));
  input.end();
  await new Promise(resolve => setImmediate(resolve));
  expect(stopped).toEqual(["serve:SIGTERM"]);
  expect(done).toBe(false);
  resolve({ code: 0, signal: null });
  await run;
  expect(runs).toBe(2);
  expect(signals.listenerCount("SIGTERM")).toBe(0);
  expect(input.listenerCount("end")).toBe(0);
});

test("Windows supervisor shutdown uses an EOF pipe instead of terminating the child", async () => {
  let child: ReturnType<typeof spawn> | undefined;
  const open = ((cmd: string, args: string[], opts: Parameters<typeof spawn>[2]) => {
    child = spawn(cmd, args, { ...opts, stdio: ["pipe", "pipe", "pipe"] });
    return child;
  }) as typeof spawn;
  const runner = defaultSupervisorSpawn({
    name: "probe",
    command: [process.execPath, "-e", `
      if (process.env.${SUPERVISED_STDIN_ENV} !== "1") process.exit(2);
      process.stdin.on("end", () => { process.exit(27); });
      process.stdin.resume();
    `],
  }, "win32", open);
  const watchdog = setTimeout(() => child?.kill("SIGKILL"), 3000);
  try {
    expect(runner.kill("SIGTERM")).toBe(true);
    expect(await runner.exited).toEqual({ code: 27, signal: null });
  } finally { clearTimeout(watchdog); }
});

test.skipIf(process.platform !== "win32")("Windows CLI setup and run use native DPAPI, then release the database on stdin EOF", async () => {
  const data = mkdtempSync(join(tmpdir(), "tacit-windows-cli-"));
  const runtime = fileURLToPath(new URL("../../", import.meta.url)), cli = join(runtime, "hub", "src", "cli.ts");
  const env: NodeJS.ProcessEnv = { ...process.env, USERPROFILE: data, HOME: data, APPDATA: data, RA_DATA_DIR: data, RA_PORT: "0", RA_LAN_PORT: "0" };
  delete env.RA_DB_KEY;
  delete env.RA_SECRET_BACKEND;
  delete env.RA_HUB_MODE;
  let supervisor: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;
  try {
    const result = spawnSync(process.execPath, [cli, "setup", "--windows-runtime", runtime, "--bun", process.execPath, "--version", "0.1.0", "--no-distill"], {
      env, encoding: "utf8", timeout: 15_000,
    });
    expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: "" });
    expect(readFileSync(join(data, "master-key.dpapi")).length).toBeGreaterThan(32);
    supervisor = spawn(process.execPath, [cli, "run", "--watch-stdin"], { env, stdio: ["pipe", "pipe", "pipe"] });
    exited = once(supervisor, "close");
    const stdout = supervisor.stdout!;
    let output = "", port: string | undefined;
    const ready = new Promise<void>(resolve => stdout.on("data", chunk => {
      output += chunk.toString();
      port = /http:\/\/127\.0\.0\.1:(\d+)/.exec(output)?.[1];
      if (port) resolve();
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([ready, exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Hub did not listen")), 10_000); })]);
      expect(port).toBeDefined();
      const health = `http://127.0.0.1:${port}/v1/health`;
      expect((await fetch(health)).ok).toBe(true);
      supervisor.stdin!.end();
      expect(await exited).toEqual([0, null]);
      await expect(fetch(health)).rejects.toThrow();
    } finally { clearTimeout(timer); }
  } finally {
    supervisor?.stdin?.end();
    await exited;
    rmSync(data, { force: true, recursive: true });
  }
}, 30_000);
