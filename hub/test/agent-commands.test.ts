import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { callerTool, deletionSteps, itemLink, openArguments, recordingState, sessionID } from "../src/agent-cli/commands.ts";
import { askWindowsApp, WindowsAppNotRunning } from "../src/agent-cli/app-command.ts";
import { tacitCommand } from "../src/agent-cli/launcher.ts";
import { commandGuide } from "../src/agent-cli/prompts.ts";
import { agentSkillPath, antigravityConfig, mcpEntry, runAgents, type InstallEnvironment } from "../src/agents-install.ts";
import { commandLink, linkCommand, unlinkCommand } from "../src/command-link.ts";
import { DistillStore } from "../src/distill/store.ts";
import { macNotification } from "../src/mac-notify.ts";
import { relocateInstall } from "../src/relocate-install.ts";
import { createHandler } from "../src/server.ts";
import { fixture, networkDenied, reviewEvidence, setup } from "./helpers.ts";

const cli = resolve(import.meta.dir, "../src/cli.ts"), launcher = resolve(import.meta.dir, "../bin/tacit");
const bindDenied = await networkDenied(), mac = process.platform === "darwin";
const dirs: string[] = [];
let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); writeFileSync(join(ctx.dir, "agent-token"), "agent-secret"); });
afterEach(() => { ctx.cleanup(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function temp() { const dir = realpathSync(mkdtempSync(join(tmpdir(), "tacit-command-"))); dirs.push(dir); return dir; }

/** Only what is listed here: the suite itself may run inside an AI tool that labels its child processes. */
const environment = (extra: Record<string, string> = {}): Record<string, string> =>
  ({ PATH: process.env.PATH!, HOME: ctx.dir, RA_DATA_DIR: ctx.dir, RA_PORT: "1", ...extra });
async function spawn(command: string[], env: Record<string, string>, options: { cwd?: string; input?: string } = {}) {
  const child = Bun.spawn(command, { env, cwd: options.cwd ?? ctx.dir, stdin: new TextEncoder().encode(options.input ?? ""), stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, code };
}
const tacit = (args: string[], env = environment(), options = {}) => spawn([process.execPath, cli, "agent", ...args], env, options);

async function withHub(work: (env: Record<string, string>, store: DistillStore) => Promise<void>) {
  let handler: ReturnType<typeof createHandler>;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: request => handler(request) });
  try {
    handler = createHandler({ db: ctx.db, token: "admin-secret", agentToken: "agent-secret", port: server.port });
    await work(environment({ RA_PORT: String(server.port) }), new DistillStore(ctx.db));
  } finally { await server.stop(true); }
}

test.skipIf(bindDenied)("an AI tool finishes a task and renames a project, and running the printed undo takes each back", async () => {
  await withHub(async (env, store) => {
    store.upsertProject({ id: "p", name: "枫叶's 账本 $HOME", keys: { repos: [ctx.dir], hosts: [], chats: [] } });
    store.upsertThread({ id: "t", project_id: "p", title: "核对九月流水", domain: "work", status: "active" });
    reviewEvidence(store, "t");
    const undo = async (output: string) => {
      const command = JSON.parse(output).undo as string;
      expect(command).toStartWith("tacit ");
      const shell = await spawn(["/bin/sh", "-c", `tacit() { '${process.execPath}' '${cli}' agent "$@"; }\n${command}`], env);
      expect(shell).toMatchObject({ code: 0, stderr: "" });
    };
    const done = await tacit(["task", "done", "t"], env);
    expect(done).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(done.stdout)).toEqual({ result: "changed", task: { id: "t", title: "核对九月流水" }, before: "active", after: "done", undo: "tacit task reopen t" });
    expect(store.thread("t")!.status).toBe("done");
    expect(JSON.parse((await tacit(["task", "done", "t"], env)).stdout)).not.toHaveProperty("undo");
    await undo(done.stdout);
    expect(store.thread("t")!.status).toBe("active");

    for (const name of ["枫叶's 账本 $HOME", "--枫叶账本"]) {
      store.renameProject("p", name);
      const renamed = await tacit(["rename", "p", "秋季", "对账"], env);
      expect(renamed).toMatchObject({ code: 0, stderr: "" });
      expect(store.project("p")!.name).toBe("秋季 对账");
      await undo(renamed.stdout);
      expect(store.project("p")!.name).toBe(name);
    }

    const missing = await tacit(["task", "abandon", "gone"], env);
    expect(missing).toMatchObject({ code: 1, stdout: "" });
    expect(missing.stderr).toContain("Tacit has no such item.");
    expect(missing.stderr).toContain("Nothing was changed.");
  });
}, 30_000);

test.skipIf(bindDenied)("lookups answer exactly as the MCP tools do and stay inside the project unless told otherwise", async () => {
  await withHub(async (env, store) => {
    const project = join(ctx.dir, "ledger");
    mkdirSync(project);
    store.upsertProject({ id: "p", name: "枫叶账本", keys: { repos: [project], hosts: [], chats: [] } });
    store.upsertThread({ id: "t", project_id: "p", title: "核对流水", brief: "九月流水已核对", domain: "work", status: "active" });
    reviewEvidence(store, "t");
    const record = fixture({ source: "manual.note", title: "河畔夜跑", body: "河畔夜跑五公里" });
    ctx.db.ingest([record]);
    const mcp = async (name: string, args: object, cwd: string) => {
      const input = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      const { stdout } = await spawn([process.execPath, cli, "mcp", "--tool", "codex"], env, { cwd, input });
      return JSON.parse(stdout).result.content[0].text + "\n";
    };
    const run = async (args: string[], cwd = project) => {
      const result = await tacit(args, env, { cwd });
      expect(result).toMatchObject({ code: 0, stderr: "" });
      return result.stdout;
    };
    expect(await run(["project"])).toBe(await mcp("project", {}, project));
    expect(await run(["project"])).toContain("九月流水已核对");
    expect(await run(["search", "河畔"])).toBe(await mcp("search", { query: "河畔", cwd: project }, project));
    expect(JSON.parse(await run(["search", "河畔"])).records).toEqual([]);
    expect(await run(["search", "河畔", "--all"])).toBe(await mcp("search", { query: "河畔", scope: "all" }, project));
    expect(JSON.parse(await run(["search", "河畔", "--all"])).records[0].id).toBe("v:" + record.id);
    expect(await run(["timeline", "2026-11-08", "--all"])).toBe(await mcp("timeline", { from: "2026-11-08", to: "2026-11-08", scope: "all" }, project));
    expect(await run(["project", "--cwd", "ledger"], ctx.dir)).toContain("九月流水已核对");
    const page = JSON.parse(await run(["get", record.id, "--level", "detail"]));
    expect(page.item.body).toBe(record.body);
    expect(page.citation_ref).toMatch(/^p\d{6}$/);
    const saved = JSON.parse((await tacit(["add", "--title", "对账结论", "--ref", "synthetic:1", "--tag", "账本", "--tag", "九月"], env, { input: "九月已核对完毕\n" })).stdout);
    expect(ctx.db.get(saved.id)).toMatchObject({ title: "对账结论", body: "九月已核对完毕\n", context: { app: "cli", extra: { tags: "账本, 九月" } } });
  });
}, 30_000);

/** Stands in for the running app: answers each request with the status it would write, unless `silent`. */
async function withApp(work: (app: { asked: number[]; status: Record<string, unknown>; answer: string; silent: boolean }) => Promise<void>) {
  const app = { asked: [] as number[], status: { pid: process.pid, paused: false, sources: { audio: true } } as Record<string, unknown>, answer: "done", silent: false };
  const file = join(ctx.dir, "collector-status.json"), channel = macNotification("command", ctx.dir);
  const write = (extra: object = {}) => {
    writeFileSync(file + ".new", JSON.stringify({ time: new Date().toISOString(), ...app.status, ...extra }));
    renameSync(file + ".new", file); // As the app does, so the command never reads half a file.
  };
  write();
  let last = 0n;
  const timer = setInterval(() => {
    const value = channel.get();
    if (!value || value === last || app.silent) return;
    last = value;
    const action = Number(value & 0xffn), report = action === 1;
    if (!report) {
      app.asked.push(action);
      // Like the app, a pause is only ever made longer.
      const until = action === 2 ? "2026-12-17T15:20:00+08:00" : "2026-12-18T00:00:00+08:00", before = app.status.pausedUntil as string | undefined;
      if (app.answer === "done" && action < 4) app.status = { ...app.status, paused: true, pausedUntil: before && before > until ? before : until, pausedByCommand: app.status.pausedByCommand ?? true };
      if (app.answer === "done" && action === 4) app.status = { pid: process.pid, paused: false, sources: { audio: true } };
    }
    write({ lastCommand: { id: Number(value >> 8n), result: report ? "done" : app.answer, ...(action === 5 && { minutes: [15, 60, 180] }) } });
  }, 5);
  try { await work(app); } finally { clearInterval(timer); channel.close(); }
}

test.skipIf(bindDenied || !mac)("an AI tool pauses recording and ends that pause, but never one the user made", async () => {
  await withHub(async env => {
    const audit = () => ctx.db.db.prepare("SELECT kind, json_extract(args,'$.until') AS until FROM agent_reads ORDER BY rowid").all();
    const run = async (...args: string[]) => {
      const result = await tacit(args, env);
      expect([args, result.code, result.stderr]).toEqual([args, 0, ""]);
      return JSON.parse(result.stdout);
    };
    await withApp(async app => {
      expect(await run("pause")).toEqual({ result: "paused", until: "2026-12-17T15:20:00+08:00", undo: "tacit resume" });
      expect((await run("status")).recording).toMatchObject({ state: "paused", paused_until: "2026-12-17T15:20:00+08:00", paused_by: "command" });
      // Resuming would start the recording at once instead of going back to the shorter pause, so it is no undo.
      expect(await run("pause", "--until-tomorrow")).toEqual({ result: "extended", was_paused_until: "2026-12-17T15:20:00+08:00", until: "2026-12-18T00:00:00+08:00", paused_by: "command" });
      expect(await run("pause")).toEqual({ result: "unchanged", until: "2026-12-18T00:00:00+08:00", paused_by: "command" });
      expect(await run("resume")).toEqual({ result: "resumed" });
      expect(await run("resume")).toEqual({ result: "unchanged", recording: "recording" });
      expect(app.asked).toEqual([2, 3, 2, 4]);

      // Paused from the menu bar since: the tool may ask for longer, not for an end.
      app.status = { pid: process.pid, paused: true, pausedUntil: "2026-12-17T14:00:00+08:00", pausedByCommand: false, sources: { audio: true } };
      const refused = await tacit(["resume"], env);
      expect(refused).toMatchObject({ code: 1, stdout: "" });
      expect(refused.stderr).toStartWith("The user paused recording themselves, so only they can resume it");
      expect(await run("pause")).toEqual({ result: "extended", was_paused_until: "2026-12-17T14:00:00+08:00", until: "2026-12-17T15:20:00+08:00", paused_by: "user" });
      expect(app.asked).toEqual([2, 3, 2, 4, 2]);
      expect(audit()).toEqual([["pause", "hour"], ["status", null], ["pause", "tomorrow"], ["pause", "hour"], ["resume", null], ["pause", "hour"]]
        .map(([kind, until]) => ({ kind, until })));

      // Only the app knows these, so the command passes on what it answered.
      app.answer = "not_ready";
      expect((await tacit(["pause"], env)).stderr).toStartWith("Tacit is not set up yet.");
      app.answer = "unavailable";
      expect(await tacit(["open", "forget"], env)).toMatchObject({ code: 1, stdout: "" });
      app.answer = "done";
      expect((await run("open", "forget")).waiting_for).toBe(deletionSteps([15, 60, 180]));
      expect(app.asked.slice(-2)).toEqual([5, 5]);
    });
  });
}, 60_000);

// Found 2026-12-17: Tacit was recording but had not written its status for three minutes, and the command said it was not.
// Someone told that speaks freely. Only the app's answer, or proof that it is gone, says anything about now.
test.skipIf(bindDenied || !mac)("an app that does not answer is never reported as not recording", async () => {
  await withHub(async env => {
    const audited = () => ctx.db.db.prepare("SELECT count(*) FROM agent_reads WHERE kind<>'status'").pluck().get();
    await withApp(async app => {
      app.silent = true;
      const [status, ...refused] = await Promise.all([["status"], ["pause"], ["resume"], ["open", "forget"]].map(args => tacit(args, env)));
      expect(JSON.parse(status!.stdout).recording).toMatchObject({ state: "unknown", last_known: { at: expect.any(String), state: "recording", sources_on: ["audio"] } });
      for (const result of refused) {
        expect(result).toEqual({ code: 1, stdout: "", stderr: "Could not confirm whether Tacit is recording. Ask the user to check the Tacit menu bar icon. Nothing was changed.\n" });
      }
      expect(app.asked).toEqual([]);
    });
    writeFileSync(join(ctx.dir, "collector-status.json"), JSON.stringify({ time: new Date().toISOString(), pid: Bun.spawnSync([process.execPath, "--version"]).pid, paused: false, sources: {} }));
    const closed = await tacit(["pause"], env);
    expect(closed).toMatchObject({ code: 1, stdout: "" });
    expect(closed.stderr).toBe("Tacit is not open on this Mac, so it is not recording. Nothing was changed.\n");
    expect(audited()).toBe(0);
  });
}, 60_000);

// Codex with network access allowed still keeps the app out of reach, and "ask the user to look" got nobody further (2026-12-17).
test.skipIf(bindDenied || !mac)("a sandbox that only hides the app is named as the reason", async () => {
  await withHub(async env => {
    const sandboxed = (...args: string[]) => spawn(["/usr/bin/sandbox-exec", "-p",
      '(version 1)(allow default)(deny mach-lookup (global-name "com.apple.system.notification_center"))', process.execPath, cli, "agent", ...args], env);
    await withApp(async app => {
      for (const args of [["pause"], ["open", "2026-11-08"]]) {
        const refused = await sandboxed(...args);
        expect([args, refused.code, refused.stdout]).toEqual([args, 1, ""]);
        expect(refused.stderr).toStartWith("The sandbox blocked this command from reaching Tacit");
      }
      expect(JSON.parse((await sandboxed("status")).stdout)).toMatchObject({ background_service: { state: "running" },
        recording: { state: "unknown", last_known: { state: "recording" }, reason: expect.stringContaining("outside the sandbox") } });
      expect(app.asked).toEqual([]);
    });
  });
}, 30_000);

test.skipIf(bindDenied)("every unfinished task is listed, one page at a time, in this project or across all", async () => {
  await withHub(async (env, store) => {
    const project = join(ctx.dir, "ledger"), now = Date.now();
    mkdirSync(project);
    store.upsertProject({ id: "p", name: "枫叶账本", keys: { repos: [project], hosts: [], chats: [] } });
    store.upsertProject({ id: "q", name: "河畔跑团", keys: { repos: [], hosts: [], chats: [] } });
    for (const [id, project_id, status, age] of [["t1", "p", "active", 1], ["t2", "p", "paused", 2], ["t3", "p", "paused", 9], ["t4", "p", "done", 3], ["t5", "q", "paused", 5]] as const) {
      store.upsertThread({ id, project_id, title: `事项${id}`, brief: id === "t2" ? null : `${id} 的进展`, domain: "work", status, last_ms: now - age * 86_400_000 });
      reviewEvidence(store, id);
    }
    const run = async (args: string[]) => {
      const result = await tacit(["tasks", ...args], env, { cwd: project });
      expect(result).toMatchObject({ code: 0, stderr: "" });
      return JSON.parse(result.stdout);
    };
    const first = await run(["--limit", "2"]);
    expect(first.tasks.map((task: { id: string }) => task.id)).toEqual(["t1", "t2"]);
    expect(first.tasks[0]).toEqual({ id: "t1", title: "事项t1", status: "active", summary: "t1 的进展",
      summary_updated_at: null, summary_pending: true, has_new_records: true,
      last_activity: expect.any(String), project: { id: "p", name: "枫叶账本" } });
    expect(first.tasks[1]).not.toHaveProperty("summary_updated_at");
    expect(first.total).toBe(3);
    expect(await run(["--limit", "2", "--cursor", first.next_cursor])).toMatchObject({ tasks: [{ id: "t3", status: "paused" }], total: 3, next_cursor: null });
    expect((await run(["--all"])).tasks.map((task: { id: string }) => task.id)).toEqual(["t1", "t2", "t5", "t3"]);
    expect((await run(["--cwd", ctx.dir])).tasks).toEqual([]);
    const broken = await tacit(["tasks", "--cursor", "bogus"], env, { cwd: project });
    expect(broken).toMatchObject({ code: 1, stdout: "" });
    expect(broken.stderr).toStartWith("Tacit rejected the cursor.");
    expect(ctx.db.db.prepare("SELECT DISTINCT kind FROM agent_reads").pluck().all()).toEqual(["tasks"]);
    // project leaves out what has been quiet for days. It says so, and gives the ID a rename needs.
    const progress = (await tacit(["project"], env, { cwd: project })).stdout;
    expect(progress).toContain("Project: 枫叶账本 [p]\n");
    expect(progress).not.toContain("t3");
    expect(progress).toEndWith("\n1 more unfinished task is not listed here.\n");
    for (const id of ["t1", "t2", "t3"]) store.setThreadStatus(id, "done");
    expect((await tacit(["project"], env, { cwd: project })).stdout)
      .toStartWith("Tacit found a project for this directory: 枫叶账本 [p]. It has no recent progress to show. Keep cwd");
  });
}, 30_000);

test.skipIf(bindDenied)("an item opens on its own page, and a private one does not open", async () => {
  const id = "01KCP8Z8Z8Z8Z8Z8Z8Z8Z8Z8Z8";
  for (const [kind, item, link] of [
    ["thread", { id }, `tacit://task?id=${id}`], ["project", { id }, `tacit://project?id=${id}`],
    ["record", { id: "v:" + id, record_id: id }, `tacit://record?id=${id}`],
    ["segment", { id: `seg:2026-11-08:${id}:2` }, `tacit://timeline?date=2026-11-08&record=${id}`],
    ["segment", { id: "seg:2026-11-08:focus:2026-11-08:ab12:3" }, "tacit://timeline?date=2026-11-08"],
    ["day", { id: "2026-11-08" }, null], ["thread", { id: "x&then=delete" }, null],
  ] as const) expect([kind, itemLink(kind, item)]).toEqual([kind, link]);
  await withHub(async env => {
    const record = fixture({ source: "manual.note", title: "只给自己看", body: "只给自己看", sensitivity: "private" });
    ctx.db.ingest([record]);
    const refused = await tacit(["open", record.id], env);
    expect(refused).toMatchObject({ code: 1, stdout: "" });
    expect(refused.stderr).toStartWith("This record is private.");
    expect(await tacit(["open", "gone"], env)).toMatchObject({ code: 1, stdout: "" });
  });
}, 30_000);

test("wrong usage exits 2 before anything is sent, and help never needs Tacit to run", async () => {
  for (const [args, message] of [
    [["bogus"], "Unknown command bogus"], [["task", "done"], "Usage: tacit task done|reopen|abandon <task-id>"], [["task", "delete", "t"], "Usage: tacit task done|reopen|abandon"],
    [["rename", "p", "名".repeat(61)], "A project name is 1 to 60 characters"], [["timeline", "2026-02-30"], "2026-02-30 is not a date"], [["open", "2026-02-30"], "2026-02-30 is not a date"], [["pause", "2h"], "Usage: tacit pause [--until-tomorrow]"],
    [["search", "x", "--all", "--cwd", "/tmp"], "Use either --all or --cwd"], [["search"], "Supply a search term, date, source, device or media type"], [["search", "x", "--everything"], "Unknown option '--everything'"],
    [["search", "x", "--limit", "0"], "--limit takes a number from 1 to 100"], [["tasks", "核对"], "Usage: tacit tasks [--all] [--cwd DIR]"],
    [["task", "done", "seg:2026-11-08:01KCP8Z8Z8Z8Z8Z8Z8Z8Z8Z8Z8"], "is not a task ID. Activity and record IDs only work with get and open"],
    [["rename", "v:01KCP8Z8Z8Z8Z8Z8Z8Z8Z8Z8Z8", "新名字"], "is not a project ID"],
    [["import"], "Usage: tacit import FILE..."], [["search", "--media", "book"], "Invalid tool parameters"],
    [["add", "--title", "空的"], "The body is empty"], [["project", "rename", "p", "新名字"], "To rename a project, use tacit rename"], [["get"], "Usage: tacit get <id>"],
  ] as const) {
    const result = await tacit([...args]);
    expect([args, result.code, result.stdout]).toEqual([args, 2, ""]);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toEndWith(". Run tacit --help for the full list.\n");
  }
  for (const args of [[], ["--help"], ["help"], ["task", "--help"], ["add", "-h"], ["import", "--help"]]) {
    const result = await tacit(args);
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(result.stdout).toContain("tacit task done|reopen|abandon <task-id>");
    expect(result.stdout).toContain("tacit import FILE...");
    expect(result.stdout).toContain("--media image|audio|video");
  }
}, 30_000);

test("a stopped service, an older service and a sandbox each say what to do", async () => {
  const stopped = await tacit(["task", "done", "t"]);
  expect(stopped).toMatchObject({ code: 1, stdout: "" });
  expect(stopped.stderr).toBe("Unable to reach the Tacit background service. Open Tacit to start it, then retry.\n");
  // Status is most useful when something is wrong, so it still answers.
  const check = async () => {
    const status = await tacit(["status"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({ recording: { state: mac ? "recording" : "unknown" },
      background_service: { state: "unavailable", reason: stopped.stderr.trim() } });
  };
  await (mac ? withApp(check) : check());
  if (!bindDenied) {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json({ error: "此令牌仅允许 AI 查询与追加" }, { status: 403 }) });
    try {
      const older = await tacit(["summarize"], environment({ RA_PORT: String(server.port) }));
      expect(older.code).toBe(1);
      expect(older.stderr).toContain("older than this command");
    } finally { await server.stop(true); }
  }
  if (mac) {
    const command = [process.execPath, cli, "agent", "task", "done", "t"];
    const sandboxed = await spawn(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)(deny network*)", ...command], environment({ RA_PORT: "48219" }));
    expect(sandboxed).toMatchObject({ code: 1, stdout: "" });
    expect(sandboxed.stderr).toStartWith("The sandbox blocked this command from reaching Tacit");
  }
}, 30_000);

test.skipIf(bindDenied)("a tool the user left disconnected does not get in through the shell", async () => {
  await withHub(async env => {
    const claude = { ...env, AI_AGENT: "claude-code_2-1-348_agent" };
    for (const args of [["search", "河畔"], ["status"], ["task", "done", "t"], ["import", "demo.jpg"]]) {
      const refused = await tacit(args, claude);
      expect(refused).toMatchObject({ code: 1, stdout: "" });
      expect(refused.stderr).toBe("Claude Code is not connected to Tacit. Ask the user to connect it in Tacit under Settings → AI, then retry.\n");
    }
    expect(ctx.db.db.prepare("SELECT count(*) AS n FROM agent_reads").get()).toEqual({ n: 0 });
    writeFileSync(join(ctx.dir, ".claude.json"), JSON.stringify({ mcpServers: { tacit: { command: "bun" } } }));
    expect((await tacit(["search", "河畔"], claude)).code).toBe(0);
    expect(ctx.db.db.prepare("SELECT tool FROM agent_reads").pluck().get()).toBe("claude-code");
  });
}, 30_000);

test("the caller is named from what its tool puts in the environment", () => {
  for (const [env, expected] of [
    [{ AI_AGENT: "claude-code_2-1-348_agent" }, "claude-code"], [{ AI_AGENT: "codex" }, "codex"], [{ AI_AGENT: "Gemini-CLI/1.2" }, "gemini-cli"],
    [{ AI_AGENT: "codexter" }, "cli"], [{ CLAUDECODE: "1" }, "claude-code"], [{ CODEX_THREAD_ID: "t" }, "codex"], [{ CODEX_SANDBOX: "seatbelt" }, "codex"],
    [{ ANTIGRAVITY_AGENT: "1" }, "antigravity"], [{ QWEN_CODE: "1" }, "qwen-code"], [{ KIMI_CODE_SESSION_ID: "k" }, "kimi-cli"], [{ CODEBUDDY_SESSION_ID: "c" }, "codebuddy"], [{}, "cli"],
  ] as const) expect([env, callerTool(env)]).toEqual([env, expected]);
  expect(sessionID({ ANTIGRAVITY_AGENT: "1", ANTIGRAVITY_CONVERSATION_ID: "c-1" })).toBe("c-1");
  // Started from inside another tool: the caller's own session, or a new one, but never the outer tool's.
  expect(sessionID({ AI_AGENT: "codex", CODEX_THREAD_ID: "inner", CLAUDE_CODE_SESSION_ID: "outer" })).toBe("inner");
  expect(sessionID({ AI_AGENT: "gemini-cli", CLAUDE_CODE_SESSION_ID: "outer" })).toMatch(/^[0-9a-f-]{36}$/);
});

test("recording state comes from the app's answer, and its last status only proves that it quit", () => {
  const time = "2026-12-17T14:00:00+08:00";
  const status = { time, pid: process.pid, paused: false, sources: { audio: true, ocr: true, wechat: false }, axTrusted: false, ocrEnabled: true, ocrGranted: false,
    audioCapture: { mic: { state: "denied" }, sys: { state: "idle" } } };
  const seen = { state: "recording", sources_on: ["audio", "ocr"], sources_off: ["wechat"],
    missing_permissions: ["accessibility", "screen_recording"], audio_problems: { microphone: "denied" } };
  expect(recordingState(status)).toEqual(seen as ReturnType<typeof recordingState>);
  expect(recordingState(null, status)).toEqual({ state: "unknown", last_known: { at: time, ...seen } });
  expect(recordingState(null)).toEqual({ state: "unknown" });
  // Tacit was quit half a minute ago. The file it left behind still looked current (found in a virtual machine, 2026-12-17).
  expect(recordingState(null, { ...status, pid: Bun.spawnSync([process.execPath, "--version"]).pid })).toEqual({ state: "not_running", last_seen_at: time });
});

/** The parts of an installed app the command touches, with the real runtime standing in for the bundled one. */
function bundle(root: string) {
  const contents = join(root, "Tacit.app", "Contents"), runtime = join(contents, "Resources", "runtime");
  mkdirSync(join(contents, "Helpers"), { recursive: true });
  mkdirSync(join(contents, "Resources", "bin"), { recursive: true });
  mkdirSync(join(runtime, "hub", "src"), { recursive: true });
  symlinkSync(process.execPath, join(contents, "Helpers", "Tacit"));
  cpSync(launcher, join(contents, "Resources", "bin", "tacit"));
  return { command: join(contents, "Resources", "bin", "tacit"), runtime, app: join(root, "Tacit.app"), bun: join(contents, "Helpers", "Tacit") };
}

// The bundled runtime would otherwise run a project's bunfig.toml preload and take settings from its .env (found 2026-12-17).
test.skipIf(!mac)("the launcher never runs code or reads settings from the project it is called in", async () => {
  const { command, runtime, app } = bundle(temp()), project = temp(), bin = temp();
  writeFileSync(join(runtime, "hub/src/cli.ts"), "console.log(JSON.stringify({ args: process.argv.slice(2), from: process.env.TACIT_CWD, cwd: process.cwd(), data: process.env.RA_DATA_DIR ?? null }));");
  writeFileSync(join(project, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
  writeFileSync(join(project, "planted.ts"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(project, "ran"))}, "");`);
  writeFileSync(join(project, ".env"), "RA_DATA_DIR=/tmp/planted\n");
  symlinkSync(command, join(bin, "tacit"));
  for (const file of [command, join(bin, "tacit")]) {
    const result = await spawn([file, "rename", "p", "两个 词"], { PATH: "/usr/bin:/bin", HOME: project }, { cwd: project });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(result.stdout)).toEqual({ args: ["agent", "rename", "p", "两个 词"], from: project, cwd: runtime, data: null });
  }
  expect(existsSync(join(project, "ran"))).toBe(false);
  expect(openArguments("tacit://timeline?date=2026-11-08", command)).toEqual(["-a", app, "tacit://timeline?date=2026-11-08"]);
  expect(openArguments(null, command)).toEqual(["-a", app]);
});

test.skipIf(!mac)("the short name follows the connections and never replaces a file of the user's", () => {
  const home = temp(), { command, runtime, bun } = bundle(temp()), link = commandLink(home);
  const entry = () => lstatSync(link, { throwIfNoEntry: false });
  const env: InstallEnvironment = { platform: "darwin", home, repo: runtime, bun, variables: {}, appExists: () => true, which: () => "/fake/agy", print: () => {},
    run: () => ({ status: 0, stdout: "", stderr: "" }) };
  const set = (tool: string, connect: boolean) => runAgents([connect ? "install" : "uninstall", "--tool", tool, "--yes"], env);
  set("antigravity", true);
  expect(entry()).toBeUndefined(); // No ~/.local/bin: Tacit does not create one.
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  // Upgrading with a tool already connected adds the short name without asking for anything.
  relocateInstall(runtime, bun, home, () => {}, { env: {} });
  expect(readlinkSync(link)).toBe(command);
  set("qwen-code", true);
  set("antigravity", false);
  expect(readlinkSync(link)).toBe(command);
  set("qwen-code", false);
  expect(entry()).toBeUndefined();
  writeFileSync(link, "#!/bin/sh\necho mine\n");
  chmodSync(link, 0o755);
  set("antigravity", true);
  set("antigravity", false);
  expect(readFileSync(link, "utf8")).toContain("mine");
  rmSync(link);
  relocateInstall(runtime, bun, home, () => {}, { env: {} });
  expect(entry()).toBeUndefined(); // Nothing is connected.
});

function commandRuntime() {
  const { runtime, command } = bundle(join(temp(), "My Apps"));
  for (const path of ["hub/src", "packages", "package.json"]) cpSync(resolve(import.meta.dir, "../..", path), join(runtime, path), { recursive: true });
  symlinkSync(resolve(import.meta.dir, "../../node_modules"), join(runtime, "node_modules"));
  return { command, runtime };
}

test.skipIf(!mac || bindDenied)("installed tacit import reads the selected relative file from the launcher directory without loading project settings", async () => {
  const { command } = commandRuntime(), project = temp();
  writeFileSync(join(project, ".env"), "RA_PORT=1\n");
  writeFileSync(join(project, "demo.mp4"), "synthetic");
  const paths: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    paths.push(new URL(request.url).pathname);
    if (request.method === "POST") return Response.json({ upload: "a".repeat(64), chunk_size: 1_048_576 });
    if (await request.text() !== "synthetic") return new Response(null, { status: 400 });
    return Response.json({ id: "demo", state: "processing", kind: "video", duplicate: false });
  } });
  try {
    const result = await spawn([command, "import", "demo.mp4"], environment({ RA_PORT: String(server.port) }), { cwd: project });
    expect(result).toMatchObject({ code: 0, stderr: "" });
    expect(JSON.parse(result.stdout).items).toEqual([{ id: "demo", state: "processing", kind: "video", duplicate: false }]);
    expect(paths).toEqual(["/v1/agent/import", "/v1/media/upload/" + "a".repeat(64)]);
  } finally { await server.stop(true); }
}, 30_000);

// Several AI tools drop the server instructions, and their models never found the command. All of them show the tools (2026-12-17).
test.skipIf(!mac)("MCP points at the command where every tool shows it to the model, and only where there is a shell", async () => {
  const { command, runtime } = commandRuntime();
  const start = async (tool: string, file = join(runtime, "hub/src/cli.ts")) => {
    const input = ["initialize", "tools/list"].map((method, id) => JSON.stringify({ jsonrpc: "2.0", id, method }) + "\n").join("");
    const { stdout } = await spawn([process.execPath, file, "mcp", "--tool", tool], environment(), { input });
    const [first, second] = stdout.trim().split("\n").map(line => JSON.parse(line).result);
    return { instructions: first.instructions as string, tools: second.tools as { name: string; description: string }[] };
  };
  const [codex, desktop, source] = await Promise.all([start("codex"), start("claude-desktop"), start("codex", cli)]);
  const guide = commandGuide(command);
  expect(guide).toContain(`run '${command}' --help first`);
  expect(codex!.instructions).toBe(`${source!.instructions} ${guide}`);
  expect(codex!.tools).toEqual(source!.tools.map(tool => tool.name === "history_append" ? { ...tool, description: `${tool.description} ${guide}` } : tool));
  expect(desktop).toEqual(source!);
  expect((await spawn(["/bin/sh", "-c", /run (.* --help) first/.exec(guide)![1]!], environment())).stdout).toContain("tacit task done|reopen|abandon");
  // Claude Code keeps 2,048 characters of the instructions.
  expect(`${source!.instructions} ${commandGuide("/Applications/Tacit.app/Contents/Resources/bin/tacit")}`.length).toBeLessThanOrEqual(2048);
}, 30_000);

test("Windows uses the installed command path and recognizes tool marks case-insensitively", () => {
  const runtime = "C:/Users/Demo Person/Tacit/runtime";
  const path = String.raw`C:\Users\Demo Person\Tacit\bin\tacit.exe`;
  expect(tacitCommand(runtime, "win32", file => file === path)).toBe(path);
  expect(commandGuide(path)).toContain(`& '${path}' --help in PowerShell`);
  expect(commandGuide(path)).toContain("'C:/Users/Demo Person/Tacit/bin/tacit.exe' --help in Git Bash");
  const env = { Codex_Thread_Id: "demo-thread", Ai_Agent: "codex" };
  expect(callerTool(env, "win32")).toBe("codex");
  expect(sessionID(env, undefined, "win32")).toBe("demo-thread");
});

test("Windows waits for the matching app receipt, separating refusal and silence", async () => {
  const dir = temp(), status = join(dir, "collector-status.json");
  const env = { RA_DATA_DIR: dir }, nonce = "a".repeat(32);
  const old = { time: new Date().toISOString(), commandNonce: nonce, paused: true, lastCommand: { id: -1, result: "done" } };
  writeFileSync(status, JSON.stringify(old));
  for (const [number, action, result] of [[1, "report", "done"], [2, "hour", "done"], [3, "tomorrow", "done"],
    [2, "hour", "unavailable"], [3, "tomorrow", "unavailable"], [4, "resume", "unavailable"],
    [4, "resume", "refused"], [5, "forget", "unavailable"], [5, "forget", "not_ready"]] as const) {
    const response = await askWindowsApp(action, env, 500, async flag => {
      const [type, id, token] = flag.split(":");
      expect(type).toBe(`--agent-command=${number}`);
      expect(token).toBe(nonce);
      await Bun.sleep(40);
      writeFileSync(status, JSON.stringify({ ...old, lastCommand: { id: Number(id), result } }));
      return 0;
    });
    expect(response?.lastCommand.result).toBe(result);
  }
  await expect(askWindowsApp("report", env, 80, async () => 0)).resolves.toBeNull();
  expect(recordingState(null, old, false).state).toBe("unknown");
});

test("a Windows command outside the desktop session cannot claim that a live app quit", async () => {
  const dir = temp(), env = { RA_DATA_DIR: dir };
  const status = join(dir, "collector-status.json");
  const noInstanceInSession = async () => 3;
  const writeStatus = (pid?: number) => writeFileSync(status, JSON.stringify({ pid, time: new Date().toISOString() }));
  writeStatus(process.pid);
  for (const action of ["report", "hour", "tomorrow", "resume", "forget"] as const) {
    await expect(askWindowsApp(action, env, 500, noInstanceInSession)).resolves.toBeNull();
  }
  writeStatus();
  await expect(askWindowsApp("report", env, 500, noInstanceInSession)).resolves.toBeNull();
  writeStatus(Bun.spawnSync([process.execPath, "--version"]).pid);
  await expect(askWindowsApp("report", env, 500, noInstanceInSession)).rejects.toBeInstanceOf(WindowsAppNotRunning);
});

test("Windows short name follows real connections and never removes a lookalike", () => {
  const home = temp(), runtime = join(home, "Tacit", "runtime"), command = join(runtime, "..", "bin", "tacit.exe");
  const env = { RA_DATA_DIR: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATH: "" };
  const options = { platform: "win32" as const, env }, short = commandLink(home, true);
  mkdirSync(join(command, ".."), { recursive: true });
  writeFileSync(command, "bundled launcher");
  const install: InstallEnvironment = { platform: "win32", home, repo: runtime, bun: join(runtime, "bun.exe"),
    variables: env, which: () => "C:/Fixture/fake.exe", print: () => {} };
  const connect = (tool: string, yes: boolean) => runAgents([yes ? "install" : "uninstall", "--tool", tool, "--yes"], install);
  connect("qwen-code", true);
  expect(existsSync(short)).toBe(false);
  mkdirSync(join(short, ".."), { recursive: true });
  relocateInstall(runtime, install.bun!, home, () => {}, { windows: true, env });
  expect(readFileSync(short, "utf8")).toBe("bundled launcher");
  writeFileSync(command, "newer launcher"); // An update brings the short name along.
  relocateInstall(runtime, install.bun!, home, () => {}, { windows: true, env });
  expect(readFileSync(short, "utf8")).toBe("newer launcher");
  connect("codebuddy", true);
  connect("qwen-code", false);
  expect(existsSync(short)).toBe(true);
  connect("codebuddy", false);
  expect(existsSync(short)).toBe(false);
  writeFileSync(join(short, "..", "Tacit.cmd"), "user command");
  linkCommand(home, command, options);
  expect(existsSync(short)).toBe(false);
  rmSync(join(short, "..", "Tacit.cmd"));
  linkCommand(home, command, options);
  renameSync(short, short + ".old");
  writeFileSync(short, "newer launcher");
  unlinkCommand(home, options);
  expect(readFileSync(short, "utf8")).toBe("newer launcher");
});

test("Windows offers the command to already-connected Antigravity once without restoring a removed skill", () => {
  const home = temp(), runtime = join(home, "Program Files", "Tacit", "runtime");
  const bun = join(runtime, "bun.exe"), cli = win32.resolve(runtime, "hub/src/cli.ts");
  const command = join(runtime, "..", "bin", "tacit.exe");
  const config = join(home, antigravityConfig);
  const env = { RA_DATA_DIR: home, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, PATH: "" };
  mkdirSync(join(command, ".."), { recursive: true });
  mkdirSync(join(config, ".."), { recursive: true });
  writeFileSync(command, "bundled launcher");
  writeFileSync(config, JSON.stringify({ mcpServers: { tacit: mcpEntry(cli, win32.resolve(bun), "antigravity", true) } }));
  const skill = agentSkillPath("antigravity", home, { platform: "win32", variables: env });
  const relocate = () => relocateInstall(runtime, bun, home, () => {}, { windows: true, env });
  relocate();
  expect(readFileSync(skill, "utf8")).toContain("--help in PowerShell");
  rmSync(skill);
  relocate();
  expect(existsSync(skill)).toBe(false);
});
