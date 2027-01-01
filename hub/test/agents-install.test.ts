import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import { agentSkillPath, agentStatus, codexApprovals, connectAgent, refreshAgentSkill, runAgents, type InstallEnvironment } from "../src/agents-install.ts";
import { tacitSkill } from "../src/agent-cli/prompts.ts";
// Every connection keeps the open project's bunfig.toml and .env out (agent-start-dir.test.ts).
const start = ["--config=/dev/null", "--no-env-file"], windowsStart = ["--config=NUL", "--no-env-file"];
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const home = mkdtempSync(join(tmpdir(), "ra-agents-")); dirs.push(home);
  const calls: string[][] = [], output: string[] = [];
  let registered = true;
  const env: InstallEnvironment = { platform: "darwin", home, repo: "/tmp/合成仓库 with 'quote'", bun: "/tmp/bun bin", variables: {}, appExists: () => false, which: command => `/fake/${command}`, print: line => output.push(line), run: (command, args, passedHome) => {
    expect(passedHome).toBe(home); calls.push([command, ...args]);
    if (args[1] === "get") return { status: registered ? 0 : 1, stdout: "", stderr: registered ? "" : "No MCP server found" };
    return { status: 0, stdout: "", stderr: "" };
  } };
  const file = join(home, ".claude/settings.json");
  const original = { custom: { enabled: true }, hooks: { SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "echo 合成用户钩子" }] }], Stop: [{ hooks: [] }] }, tail: 2 };
  // 旧版写入的会话开始钩子（2026-11-27 撤下）：连接、断开和升级时都要删掉。
  const oldHook = (tool: string, repo = "/tmp/合成仓库 with 'quote'") => ({ type: "command", command: `'/tmp/bun bin' '${repo.replaceAll("'", "'\\''")}/hub/src/cli.ts' hook session-start --tool ${tool}`, timeout: 5 });
  const withOldHook = (tool: string) => ({ ...original, hooks: { ...original.hooks, SessionStart: [...original.hooks.SessionStart, { matcher: "startup|resume|clear|compact", hooks: [oldHook(tool)] }] } });
  const write = (data: unknown, target = file) => { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, JSON.stringify(data, null, 2) + "\n"); };
  return { home, calls, output, env, file, original, oldHook, withOldHook, write, missing: () => { registered = false; } };
}
test("预览给出 unified diff 和外部命令，既不写文件也不调用外部程序", () => {
  const ctx = setup(); ctx.write(ctx.original);
  const before = readFileSync(ctx.file, "utf8");
  runAgents(["install"], ctx.env);
  expect(readFileSync(ctx.file, "utf8")).toBe(before);
  expect(readdirSync(join(ctx.home, ".claude"))).toEqual(["settings.json"]);
  expect(existsSync(join(ctx.home, ".codex"))).toBe(false);
  expect(ctx.calls).toEqual([]);
  expect(ctx.output.join("\n")).toContain(`${ctx.file}：无需改动`);
  expect(ctx.output.join("\n")).toContain("--scope user tacit --");
  expect(ctx.output.join("\n")).not.toContain("hook session-start");
});

test("Tacit skill previews, installs idempotently, and backs up updates and removal in both config homes", () => {
  const ctx = setup();
  const claude = join(ctx.home, "claude-profile"), codex = join(ctx.home, "codex-profile");
  ctx.env.variables = { HOME: ctx.home, CLAUDE_CONFIG_DIR: claude, TACIT_CLI_ENV: JSON.stringify({ CODEX_HOME: codex }) };
  const files = [claude, codex].map(config => join(config, "skills", "tacit", "SKILL.md"));
  runAgents(["install"], ctx.env);
  for (const file of files) {
    expect(ctx.output).toContainEqual(expect.stringContaining(`--- /dev/null\n+++ ${file}`));
    expect(existsSync(file)).toBe(false);
  }
  expect(ctx.calls).toHaveLength(0);
  runAgents(["install", "--yes"], ctx.env);
  const skill = readFileSync(files[0]!, "utf8");
  expect(readFileSync(files[1]!, "utf8")).toBe(skill);
  expect(Bun.YAML.parse(skill.split("---\n")[1]!)).toMatchObject({ name: "tacit", description: expect.any(String) });
  for (const workflow of ["resume", "standup", "week", "decisions", "owed", "brief"]) expect(skill).toContain(`## ${workflow}\n`);
  const stats = files.map(file => statSync(file));
  runAgents(["install", "--yes"], ctx.env);
  for (const [i, file] of files.entries()) {
    expect(readFileSync(file, "utf8")).toBe(skill);
    expect(statSync(file).ino).toBe(stats[i]!.ino);
    expect(statSync(file).mtimeMs).toBe(stats[i]!.mtimeMs);
  }

  const old = skill + "Older synthetic managed content\n";
  writeFileSync(files[0]!, old);
  runAgents(["install", "--yes"], ctx.env);
  expect(readFileSync(files[0]!, "utf8")).toBe(skill);
  const backups = (config: string) => readdirSync(config).filter(name => name.startsWith(".tacit-skill.ra-backup-")).map(name => readFileSync(join(config, name), "utf8"));
  expect(backups(claude)).toEqual([old]);

  runAgents(["uninstall"], ctx.env);
  for (const file of files) {
    expect(ctx.output).toContainEqual(expect.stringContaining(`--- ${file}\n+++ /dev/null`));
    expect(existsSync(file)).toBe(true);
  }
  runAgents(["uninstall", "--yes"], ctx.env);
  for (const config of [claude, codex]) {
    expect(existsSync(join(config, "skills"))).toBe(false);
    expect(backups(config)).toEqual([skill]);
  }
});

test("An MCP-only client stays skill-free on upgrade and gets the advice workflow on explicit reconnect", () => {
  const ctx = setup();
  for (const tool of ["codex", "claude-code"] as const) {
    const file = agentSkillPath(tool, ctx.home, ctx.env);
    runAgents(["install", "--tool", tool, "--yes"], ctx.env);
    rmSync(file);
    expect(refreshAgentSkill(tool, ctx.home, ctx.env)).toBeUndefined();
    expect(existsSync(file)).toBe(false);
    runAgents(["install", "--tool", tool, "--yes"], ctx.env);
    const skill = readFileSync(file, "utf8");
    expect(Bun.YAML.parse(skill.split("---\n")[1]!)).toMatchObject({ description: expect.stringContaining("goals") });
  }
});

test("A user skill stays untouched and an existing skills folder survives disconnection", () => {
  const ctx = setup();
  const unrelated = join(ctx.home, ".claude", "skills", "tacit", "SKILL.md");
  const managed = join(ctx.home, ".codex", "skills", "tacit", "SKILL.md");
  const custom = "---\nname: tacit\ndescription: Synthetic user skill\n---\n";
  mkdirSync(dirname(unrelated), { recursive: true });
  writeFileSync(unrelated, custom);
  mkdirSync(dirname(managed), { recursive: true });
  runAgents(["install", "--yes"], ctx.env);
  expect(ctx.output).toContainEqual(expect.stringContaining("同名技能已存在，已跳过。"));
  expect(connectAgent("claude-code", true, ctx.env).note).toBe("同名技能已存在，已跳过。");
  expect(readFileSync(unrelated, "utf8")).toBe(custom);
  expect(existsSync(managed)).toBe(true);
  runAgents(["uninstall", "--yes"], ctx.env);
  expect(readFileSync(unrelated, "utf8")).toBe(custom);
  expect(existsSync(managed)).toBe(false);
  expect(readdirSync(dirname(managed))).toEqual([]);
});

// Antigravity keeps the MCP instructions from the model, so without the skill it did not know it could act in Tacit (2026-12-17).
test("Antigravity gets the same skill with its connection, and a skill of the user's is left alone", () => {
  const ctx = setup(), file = agentSkillPath("antigravity", ctx.home, ctx.env);
  expect(file).toBe(join(ctx.home, ".gemini/config/skills/tacit/SKILL.md"));
  expect(connectAgent("antigravity", true, ctx.env).note).toBe("重开 Antigravity 后生效，它会在首次调用 Tacit 查询时请你批准。");
  connectAgent("claude-code", true, ctx.env);
  expect(readFileSync(file, "utf8")).toBe(readFileSync(agentSkillPath("claude-code", ctx.home, ctx.env), "utf8"));
  connectAgent("antigravity", false, ctx.env);
  expect(existsSync(dirname(dirname(file)))).toBe(false);
  const custom = "---\nname: tacit\ndescription: Synthetic user skill\n---\n";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, custom);
  expect(connectAgent("antigravity", true, ctx.env).note).toEndWith("同名技能已存在，已跳过。");
  runAgents(["uninstall", "--yes"], ctx.env);
  expect(readFileSync(file, "utf8")).toBe(custom);
});

test("The skill tells a model what Tacit can do before it is opened, and does not forbid saving on request", () => {
  const skill = tacitSkill(), { description } = Bun.YAML.parse(skill.split("---\n")[1]!) as { description: string };
  for (const action of ["finish or reopen tasks", "rename a project", "pause or resume recording", "save a note", "open something in Tacit", "delete recent records"]) expect(description).toContain(action);
  expect(skill).not.toContain("Do not call history_append");
});

// Codex keeps a server the user switched off in its config. Tacit called that connected (2026-12-17).
test.each([
  ["codex", ".codex/config.toml", (bun: string, args: string[], off: boolean) => `[mcp_servers.tacit]\ncommand = ${JSON.stringify(bun)}\nargs = ${JSON.stringify(args)}\nenabled = ${!off}\n`],
  ["antigravity", ".gemini/config/mcp_config.json", (bun: string, args: string[], off: boolean) => JSON.stringify({ mcpServers: { tacit: { command: bun, args, disabled: off } } })],
] as const)("%s with Tacit switched off in its own settings asks to be reconnected", (id, file, config) => {
  const ctx = setup(), args = [...start, ctx.env.repo + "/hub/src/cli.ts", "mcp", "--tool", id];
  mkdirSync(dirname(join(ctx.home, file)), { recursive: true });
  for (const off of [false, true]) {
    writeFileSync(join(ctx.home, file), config(ctx.env.bun!, args, off));
    expect(agentStatus(ctx.env).find(tool => tool.id === id)).toMatchObject({ connected: !off, partial: off });
  }
});

test("Windows skill paths use the user profile and honor case-insensitive config-home overrides", () => {
  const profile = "C:\\Users\\Synthetic Person";
  const windows = { platform: "win32", variables: {} } as const;
  expect(agentSkillPath("claude-code", profile, windows)).toBe(`${profile}\\.claude\\skills\\tacit\\SKILL.md`);
  expect(agentSkillPath("codex", profile, windows)).toBe(`${profile}\\.codex\\skills\\tacit\\SKILL.md`);
  const custom = { ...windows, variables: { claude_config_dir: "D:\\AI Config\\Claude", codex_home: "D:\\AI Config\\Codex" } };
  expect(agentSkillPath("claude-code", profile, custom)).toBe("D:\\AI Config\\Claude\\skills\\tacit\\SKILL.md");
  expect(agentSkillPath("codex", profile, custom)).toBe("D:\\AI Config\\Codex\\skills\\tacit\\SKILL.md");
});

test.skipIf(process.platform === "win32")("Desktop 不依赖 CLI 或 hook：预览不泄密，连接幂等并保留其他配置，断开只删自身", () => {
  const ctx = setup();
  ctx.env.which = () => null;
  ctx.env.appExists = path => path === join(ctx.home, "Applications/Claude.app");
  const file = join(ctx.home, "Library/Application Support/Claude/claude_desktop_config.json");
  const original = { preferences: { theme: "dark" }, mcpServers: { unrelated: { command: "other", env: { TOKEN: "synthetic-private-do-not-print" } } } };
  ctx.write(original, file); chmodSync(file, 0o600);
  const before = readFileSync(file, "utf8");
  runAgents(["install", "--tool", "claude-desktop"], ctx.env);
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(ctx.output.join("\n")).not.toContain("synthetic-private-do-not-print");
  expect(ctx.calls).toEqual([]);
  expect(agentStatus(ctx.env).find(t => t.id === "claude-desktop")).toMatchObject({ installed: true, connected: false, partial: false });
  const result = connectAgent("claude-desktop", true, ctx.env);
  expect(result.note).toContain("完全退出");
  expect(result.states.find(t => t.id === "claude-desktop")).toMatchObject({ installed: true, connected: true, partial: false });
  const data = JSON.parse(readFileSync(file, "utf8"));
  expect(data.preferences).toEqual(original.preferences);
  expect(data.mcpServers.unrelated).toEqual(original.mcpServers.unrelated);
  expect(data.mcpServers["tacit"]).toEqual({ command: ctx.env.bun, args: [...start, ctx.env.repo + "/hub/src/cli.ts", "mcp", "--tool", "claude-desktop"] });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  const files = readdirSync(dirname(file));
  expect(files.some(name => name.includes(".ra-backup-") && readFileSync(join(dirname(file), name), "utf8") === before)).toBe(true);
  connectAgent("claude-desktop", true, ctx.env);
  expect(readdirSync(dirname(file))).toEqual(files);
  expect(existsSync(join(ctx.home, ".claude"))).toBe(false);
  expect(existsSync(join(ctx.home, ".codex"))).toBe(false);
  ctx.env.appExists = () => false;
  const removed = connectAgent("claude-desktop", false, ctx.env);
  expect(removed.note).toContain("重新打开");
  expect(removed.states.find(t => t.id === "claude-desktop")).toMatchObject({ installed: false, connected: false, partial: false });
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(original);
  expect(ctx.calls).toEqual([]);
});

test("Desktop 损坏配置和同名冲突不覆盖；路径过期可重新连接", () => {
  const ctx = setup(); ctx.env.appExists = () => true;
  const file = join(ctx.home, "Library/Application Support/Claude/claude_desktop_config.json");
  ctx.write({}, file);
  for (const text of ["{broken", "null", "[]", '{"mcpServers":[]}', '{"mcpServers":{"tacit":{"command":"unrelated"}}}']) {
    writeFileSync(file, text);
    expect(() => connectAgent("claude-desktop", true, ctx.env)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(readdirSync(dirname(file))).toEqual(["claude_desktop_config.json"]);
  }
  ctx.write({ mcpServers: { "tacit": { command: "/old/bun", args: ["/old/repo/hub/src/cli.ts", "mcp", "--tool", "claude-desktop"] } } }, file);
  expect(agentStatus(ctx.env).find(t => t.id === "claude-desktop")).toMatchObject({ connected: false, partial: true });
  expect(connectAgent("claude-desktop", true, ctx.env).states.find(t => t.id === "claude-desktop")).toMatchObject({ connected: true, partial: false });
  // 旧名称下的本应用条目：显示需要重新连接，连接后换成新名称，旧条目移除；别人的同名旧条目不动。
  ctx.write({ mcpServers: { "record-anything": { command: "/old/bun", args: ["/old/repo/hub/src/cli.ts", "mcp", "--tool", "claude-desktop"] } } }, file);
  expect(agentStatus(ctx.env).find(t => t.id === "claude-desktop")).toMatchObject({ connected: false, partial: true });
  connectAgent("claude-desktop", true, ctx.env);
  expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).mcpServers)).toEqual(["tacit"]);
  ctx.write({ mcpServers: { "record-anything": { command: "someone-else" } } }, file);
  connectAgent("claude-desktop", true, ctx.env);
  expect(Object.keys(JSON.parse(readFileSync(file, "utf8")).mcpServers).sort()).toEqual(["record-anything", "tacit"]);
});

test("默认安装不连接 Desktop；默认卸载包含卸载应用后留下的 Desktop 配置", () => {
  const ctx = setup();
  expect(() => connectAgent("claude-desktop", true, ctx.env)).toThrow("没找到 Claude Desktop");
  connectAgent("claude-desktop", false, ctx.env);
  expect(readdirSync(ctx.home)).toEqual([]);
  ctx.env.appExists = () => true;
  runAgents(["install", "--yes"], ctx.env);
  expect(agentStatus(ctx.env).find(t => t.id === "claude-desktop")?.connected).toBe(false);
  connectAgent("claude-desktop", true, ctx.env);
  expect(agentStatus(ctx.env).find(t => t.id === "claude-desktop")?.connected).toBe(true);
  ctx.env.appExists = () => false;
  runAgents(["uninstall", "--yes"], ctx.env);
  expect(agentStatus(ctx.env).find(t => t.id === "claude-desktop")?.connected).toBe(false);
});
test.skipIf(process.platform === "win32")("两工具连接和断开清理旧会话开始钩子，保留用户 hook、字段顺序、权限和最近一份钩子备份", () => {
  const ctx = setup(); ctx.write(ctx.withOldHook("claude-code")); chmodSync(ctx.file, 0o640);
  const codexFile = join(ctx.home, ".codex/hooks.json"); ctx.write(ctx.withOldHook("codex"), codexFile);
  const clean = JSON.stringify(ctx.original, null, 2) + "\n";
  for (let round = 0; round < 2; round++) {
    runAgents(["install", "--yes"], ctx.env);
    expect(readFileSync(ctx.file, "utf8")).toBe(clean);
    expect(readFileSync(codexFile, "utf8")).toBe(clean);
    const backupCount = readdirSync(dirname(ctx.file)).length;
    runAgents(["install", "--yes"], ctx.env);
    expect(readdirSync(dirname(ctx.file))).toHaveLength(backupCount);
    runAgents(["uninstall", "--yes"], ctx.env);
    expect(readFileSync(ctx.file, "utf8")).toBe(clean);
    expect(readFileSync(codexFile, "utf8")).toBe(clean);
  }
  expect(statSync(ctx.file).mode & 0o777).toBe(0o640);
  expect(readdirSync(dirname(ctx.file)).filter(name => name.startsWith("settings.json.ra-backup-"))).toHaveLength(1);
  // 新旧两个名字都查；旧名称和当前名称已注册时先移除再登记。
  expect(ctx.calls.slice(0, 5).map(call => `${call[2]} ${call.includes("record-anything") ? "record-anything" : "tacit"}`)).toEqual(["get tacit", "get record-anything", "remove record-anything", "remove tacit", "add tacit"]);
  expect(ctx.calls.some(call => call.includes("--scope"))).toBe(true);
  expect(ctx.calls.some(call => call[0] === "/fake/codex" && call.includes("--scope"))).toBe(false);
  expect(agentStatus(ctx.env).filter(t => t.id === "claude-code" || t.id === "codex")).toMatchObject([{ connected: false, partial: false }, { connected: false, partial: false }]);
});
test("中枢没在运行时登记设备身份失败，命令行接入照常完成并提示退回本机令牌", async () => {
  const ctx = setup(); const output: string[] = []; ctx.env.print = line => output.push(line);
  await runAgents(["install", "--tool", "claude-code", "--yes"], ctx.env, async () => { throw new Error("当前无法连接 Tacit 中枢"); });
  expect(ctx.calls.some(call => call[2] === "add")).toBe(true);
  expect(existsSync(ctx.file)).toBe(false);
  expect(output.some(line => line.includes("先用本机令牌接入"))).toBe(true);
});
test("无配置时连接和断开都不创建钩子文件", () => {
  const ctx = setup(); ctx.env.which = () => null;
  runAgents(["uninstall", "--yes"], ctx.env);
  expect(readdirSync(ctx.home)).toEqual([]);
  runAgents(["install", "--yes"], ctx.env);
  runAgents(["uninstall", "--yes"], ctx.env);
  expect(readdirSync(ctx.home)).toEqual([]);
  expect(ctx.calls).toEqual([]);
  expect(ctx.output.join("\n")).toContain("跳过 MCP");
});
test("Codex 已安装但从未配置时，默认卸载不会创建配置目录", () => {
  const ctx = setup();
  ctx.missing();
  runAgents(["uninstall", "--yes"], ctx.env);
  expect(ctx.calls).toContainEqual(["/fake/codex", "mcp", "get", "tacit"]);
  expect(readdirSync(ctx.home)).toEqual([]);
});

test("任一 JSON 损坏或结构不合法时，所有文件和外部配置均不变", () => {
  const ctx = setup(); ctx.write(ctx.original);
  const file = join(ctx.home, ".codex/hooks.json"); mkdirSync(dirname(file)); writeFileSync(file, "{损坏");
  expect(() => runAgents(["install", "--yes"], ctx.env)).toThrow("不是合法 JSON");
  expect(JSON.parse(readFileSync(ctx.file, "utf8"))).toEqual(ctx.original); expect(ctx.calls).toEqual([]);
  for (const data of [[], null, { hooks: [] }, { hooks: { SessionStart: {} } }]) {
    writeFileSync(file, JSON.stringify(data));
    expect(() => runAgents(["install", "--yes"], ctx.env)).toThrow("结构无效");
  }
});
test("任何一份 Tacit 的旧会话开始钩子都删掉，同组的用户钩子保留", () => {
  const ctx = setup(); ctx.env.repo = "/tmp/synthetic";
  const own = { type: "command", command: "/bin/bun /tmp/synthetic/hub/src/cli.ts hook session-start --tool claude-code" };
  const other = { type: "command", command: "/bin/bun /other/hub/src/cli.ts hook session-start" };
  const user = { type: "command", command: "echo 合成用户钩子" };
  ctx.write({ hooks: { SessionStart: [{ matcher: "startup", custom: true, hooks: [own, user, other] }, { hooks: [own] }] } });
  runAgents(["install", "--tool", "claude-code", "--yes"], ctx.env);
  expect(JSON.parse(readFileSync(ctx.file, "utf8"))).toEqual({ hooks: { SessionStart: [{ matcher: "startup", custom: true, hooks: [user] }] } });
});
test("未注册不 remove，命令失败中止，非法参数不触发操作", () => {
  const ctx = setup(); ctx.missing();
  runAgents(["install", "--tool", "codex", "--yes"], ctx.env);
  expect(ctx.calls.map(call => call[2])).toEqual(["get", "get", "add"]);
  ctx.env.run = () => ({ status: 1, stdout: "", stderr: "configuration parse error" });
  expect(() => runAgents(["uninstall", "--yes"], ctx.env)).toThrow("查询失败");
  for (const args of [[], ["install", "--tool"], ["install", "--tool", "other"], ["install", "--unknown"]]) expect(() => runAgents(args, ctx.env)).toThrow();
});
test("卸载不存在的目标不能删除用户原本的空 hooks 字段", () => {
  const ctx = setup(); ctx.write({ hooks: {} });
  const before = readFileSync(ctx.file, "utf8");
  runAgents(["uninstall", "--tool", "claude-code", "--yes"], ctx.env);
  expect(readFileSync(ctx.file, "utf8")).toBe(before);
});
test.skipIf(process.platform === "win32")("默认子进程执行器只运行临时假命令，并隔离 HOME 和工具配置目录", () => {
  const ctx = setup(); ctx.write(ctx.original);
  const executable = join(ctx.home, "fake recorder");
  writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$HOME" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR" "$@" >> "$HOME/commands.log"\n');
  chmodSync(executable, 0o700);
  ctx.env.run = undefined; ctx.env.which = () => executable;
  runAgents(["install", "--tool", "codex", "--yes"], ctx.env);
  const log = readFileSync(join(ctx.home, "commands.log"), "utf8");
  expect(log).toContain(`${ctx.home}\n${join(ctx.home, ".codex")}\n${join(ctx.home, ".claude")}\n`);
  expect(log).toContain("mcp\nget\ntacit\n");
  expect(log).toContain("mcp\nremove\ntacit\n");
  expect(log).toContain(`mcp\nadd\ntacit\n--\n/tmp/bun bin\n${start.join("\n")}\n/tmp/合成仓库 with 'quote'/hub/src/cli.ts\nmcp\n--tool\ncodex\n`);
  expect(readdirSync(join(ctx.home, ".codex")).some(name => name.includes(".ra-tmp-"))).toBe(false);
});

test("Codex 预览只显示缺失工具的追加，不泄露其他配置且不写入", () => {
  const ctx = setup(), file = join(ctx.home, ".codex/config.toml");
  mkdirSync(dirname(file));
  const original = '[mcp_servers.tacit]\ncommand = "bun"\n[mcp_servers.tacit.tools.now]\napproval_mode = "prompt"\n[mcp_servers.other]\ncommand = "合成保密配置"\n';
  writeFileSync(file, original);
  runAgents(["install", "--tool", "codex"], ctx.env);
  const output = ctx.output.join("\n");
  expect(output).toContain('+[mcp_servers.tacit.tools.get]');
  expect(output).toContain('+approval_mode = "approve"');
  expect(output).not.toContain("合成保密配置");
  expect(output).not.toContain('+[mcp_servers.tacit.tools.now]');
  expect(readFileSync(file, "utf8")).toBe(original);
  expect(ctx.calls).toEqual([]);
});

test.skipIf(process.platform === "win32")("Codex 文本补齐保留现有工具规则、其他服务、权限并备份，重复安装不追加", () => {
  const ctx = setup(), file = join(ctx.home, ".codex/config.toml");
  mkdirSync(dirname(file));
  const original = '# 合成配置\n[mcp_servers.tacit]\ncommand = "bun"\n[mcp_servers."tacit".tools."now"] # 保留用户规则\napproval_mode = "prompt"\n[mcp_servers.other]\ncommand = "other"\n';
  writeFileSync(file, original); chmodSync(file, 0o640);
  runAgents(["install", "--tool", "codex", "--yes"], ctx.env);
  const installed = readFileSync(file, "utf8"), data = Bun.TOML.parse(installed) as any;
  expect(data.mcp_servers["tacit"].tools).toEqual({ now: { approval_mode: "prompt" }, project: { approval_mode: "approve" }, get: { approval_mode: "approve" }, search: { approval_mode: "approve" }, timeline: { approval_mode: "approve" }, history_append: { approval_mode: "prompt" }, history_import: { approval_mode: "prompt" } });
  expect(installed).toContain('[mcp_servers."tacit".tools."now"] # 保留用户规则\napproval_mode = "prompt"');
  expect(installed).toContain('[mcp_servers.other]\ncommand = "other"\n');
  expect(installed.indexOf("tools.get")).toBeLessThan(installed.indexOf('tools."now"'));
  expect(statSync(file).mode & 0o777).toBe(0o640);
  expect(readdirSync(dirname(file)).filter(name => name.startsWith("config.toml.ra-backup-")).some(name => readFileSync(join(dirname(file), name), "utf8") === original)).toBe(true);
  runAgents(["install", "--tool", "codex", "--yes"], ctx.env);
  expect(readFileSync(file, "utf8")).toBe(installed);
  runAgents(["uninstall", "--tool", "codex", "--yes"], ctx.env);
  const removed = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(removed.mcp_servers["tacit"].tools).toBeUndefined();
  expect(removed.mcp_servers.other.command).toBe("other");
});

test("Codex 卸载兜底仅清理四表，保留其他工具、数组表和多行字符串", () => {
  const ctx = setup(), file = join(ctx.home, ".codex/config.toml");
  mkdirSync(dirname(file));
  const literal = 'description = """\n[mcp_servers.tacit.tools.now]\n这是合成字符串\n"""\n';
  writeFileSync(file, literal + '[mcp_servers.tacit.tools.now]\napproval_mode = "approve"\n[[custom]]\nname = "保留数组项"\n[mcp_servers.tacit.tools.other]\napproval_mode = "prompt"\n');
  runAgents(["uninstall", "--tool", "codex", "--yes"], ctx.env);
  const content = readFileSync(file, "utf8"), data = Bun.TOML.parse(content) as any;
  expect(content).toStartWith(literal);
  expect(data.custom).toEqual([{ name: "保留数组项" }]);
  expect(data.mcp_servers["tacit"].tools).toEqual({ other: { approval_mode: "prompt" } });
});

test.skipIf(process.platform === "win32" || !Bun.which("codex"))("真实 Codex 在临时 HOME 安装、重装保留既有工具规则，卸载连带移除子表", () => {
  const command = Bun.which("codex");
  if (!command) throw new Error("本回归需要本机 codex CLI");
  const ctx = setup(), file = join(ctx.home, ".codex/config.toml");
  mkdirSync(dirname(file));
  writeFileSync(file, '# 合成配置\n[mcp_servers.unrelated]\ncommand = "/usr/bin/true"\n');
  ctx.env.which = () => command;
  ctx.env.run = undefined;
  runAgents(["install", "--tool", "codex", "--yes"], ctx.env);
  let data = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(Object.keys(data.mcp_servers["tacit"].tools).sort()).toEqual(["get", "history_append", "history_import", "now", "project", "search", "timeline"]);
  expect(data.mcp_servers["tacit"].tools.history_append.approval_mode).toBe("prompt");
  expect(data.mcp_servers["tacit"].tools.history_import.approval_mode).toBe("prompt");
  writeFileSync(file, readFileSync(file, "utf8").replace('[mcp_servers.tacit.tools.now]\napproval_mode = "approve"', '[mcp_servers.tacit.tools.now]\napproval_mode = "prompt"'));
  runAgents(["install", "--tool", "codex", "--yes"], ctx.env);
  data = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(data.mcp_servers["tacit"].tools.now.approval_mode).toBe("prompt");
  runAgents(["uninstall", "--tool", "codex", "--yes"], ctx.env);
  data = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(data.mcp_servers["tacit"]).toBeUndefined();
  expect(data.mcp_servers.unrelated.command).toBe("/usr/bin/true");
});

test("Codex 从旧服务名改连：旧名称下的用户工具规则沿用到新名称，旧的工具子表移除", () => {
  const ctx = setup(), file = join(ctx.home, ".codex/config.toml");
  mkdirSync(dirname(file));
  writeFileSync(file, '[mcp_servers.record-anything]\ncommand = "bun"\n[mcp_servers."record-anything".tools."now"] # 用户规则\napproval_mode = "prompt"\n[mcp_servers.other]\ncommand = "other"\n');
  runAgents(["install", "--tool", "codex", "--yes"], ctx.env);
  const content = readFileSync(file, "utf8"), data = Bun.TOML.parse(content) as any;
  expect(data.mcp_servers.tacit.tools.now.approval_mode).toBe("prompt");
  expect(data.mcp_servers.tacit.tools.get.approval_mode).toBe("approve");
  expect(data.mcp_servers["record-anything"]?.tools).toBeUndefined();
  expect(content).toContain('[mcp_servers.tacit.tools."now"] # 用户规则');
  expect(data.mcp_servers.other.command).toBe("other");
  expect(ctx.calls.some(call => call[2] === "remove" && call[3] === "record-anything")).toBe(true);
});

test("Antigravity 预览、连接、重复连接和断开保留其他条目，每个文件只留一份备份", () => {
  const ctx = setup();
  ctx.env.which = () => null;
  ctx.env.appExists = path => path === join(ctx.home, "Applications/Antigravity.app");
  const mcp = join(ctx.home, ".gemini/config/mcp_config.json"), hooks = join(ctx.home, ".gemini/config/hooks.json");
  const servers = { mcpServers: { other: { command: "other", env: { TOKEN: "synthetic-private-do-not-print" } } } };
  const groups = { other: { SessionStart: [{ type: "command", command: "echo other" }] } };
  ctx.write(servers, mcp);
  ctx.write({ ...groups, tacit: { SessionStart: [ctx.oldHook("antigravity")] } }, hooks);
  const before = [mcp, hooks].map(file => readFileSync(file, "utf8"));
  runAgents(["install", "--tool", "antigravity"], ctx.env);
  expect([mcp, hooks].map(file => readFileSync(file, "utf8"))).toEqual(before);
  const preview = ctx.output.join("\n");
  expect(preview).toContain(`--- ${mcp}`);
  expect(preview).toContain(`+++ ${hooks}`);
  expect(preview).toMatch(/^-.*hook session-start --tool antigravity/m);
  expect(preview).not.toContain("synthetic-private-do-not-print");
  const getStatus = () => agentStatus(ctx.env).find(t => t.id === "antigravity");
  expect(getStatus()).toMatchObject({ installed: true, connected: false, partial: false });
  connectAgent("antigravity", true, ctx.env);
  expect(getStatus()).toMatchObject({ connected: true, partial: false });
  expect(JSON.parse(readFileSync(mcp, "utf8"))).toEqual({
    mcpServers: { ...servers.mcpServers, tacit: { command: ctx.env.bun, args: [...start, ctx.env.repo + "/hub/src/cli.ts", "mcp", "--tool", "antigravity"] } },
  });
  // 连接只写 MCP，旧版会话开始钩子组整组删掉，其他组不动。
  expect(JSON.parse(readFileSync(hooks, "utf8"))).toEqual(groups);
  const backup = (file: string) => readdirSync(dirname(file)).filter(name => name.startsWith(basename(file) + ".ra-backup-"));
  const connected = [mcp, hooks].map(file => readFileSync(file, "utf8"));
  const firstBackups = [mcp, hooks].map(backup);
  connectAgent("antigravity", true, ctx.env);
  expect([mcp, hooks].map(backup)).toEqual(firstBackups);
  expect([mcp, hooks].map(file => readFileSync(file, "utf8"))).toEqual(connected);
  expect(firstBackups.map(names => names.length)).toEqual([1, 1]);
  connectAgent("antigravity", false, ctx.env);
  expect(getStatus()).toMatchObject({ connected: false, partial: false });
  expect(readFileSync(mcp, "utf8")).toBe(before[0]);
  expect(readFileSync(hooks, "utf8")).toBe(connected[1]);
  expect([mcp, hooks].map(backup).map(names => names.length)).toEqual([1, 1]);
  expect(readFileSync(join(dirname(mcp), backup(mcp)[0]!), "utf8")).toBe(connected[0]);
  expect(ctx.calls).toEqual([]);
});

test("Antigravity 遇到同名 MCP 冲突时不改任何文件；同名但不是本应用的钩子组原样保留", () => {
  const ctx = setup(); ctx.env.appExists = () => true;
  const mcp = join(ctx.home, ".gemini/config/mcp_config.json"), hooks = join(ctx.home, ".gemini/config/hooks.json");
  ctx.write({ mcpServers: { tacit: { command: "other" } } }, mcp);
  ctx.write({ tacit: { SessionStart: [ctx.oldHook("antigravity")] } }, hooks);
  const before = [mcp, hooks].map(file => readFileSync(file, "utf8"));
  for (const on of [true, false]) expect(() => connectAgent("antigravity", on, ctx.env)).toThrow("已被其他配置占用");
  expect([mcp, hooks].map(file => readFileSync(file, "utf8"))).toEqual(before);
  expect(readdirSync(dirname(mcp)).sort()).toEqual(["hooks.json", "mcp_config.json"]);
  ctx.write({}, mcp);
  ctx.write({ tacit: { SessionStart: [{ command: "echo other" }] } }, hooks);
  const groups = readFileSync(hooks, "utf8");
  connectAgent("antigravity", true, ctx.env);
  expect(readFileSync(hooks, "utf8")).toBe(groups);
});

test.skipIf(process.platform === "win32")("受限 PATH 仍能发现常见用户目录里的 CLI，并用 agy 接入 Antigravity", () => {
  const ctx = setup();
  delete ctx.env.which;
  ctx.env.variables!.PATH = "/usr/bin:/bin";
  for (const [bin, commands] of [
    [".local/bin", ["agy", "opencode"]],
    [".bun/bin", ["claude"]],
    [".npm-global/bin", ["codex"]],
  ] as const) {
    mkdirSync(join(ctx.home, bin), { recursive: true });
    for (const cmd of commands) writeFileSync(join(ctx.home, bin, cmd), "#!/bin/sh\n", { mode: 0o700 });
  }
  const installed = agentStatus(ctx.env).filter(t => t.installed).map(t => t.id);
  expect(installed).toEqual(["claude-code", "codex", "antigravity"]);
  expect(connectAgent("antigravity", true, ctx.env).states.find(t => t.id === "antigravity")?.connected).toBe(true);
});

test.each([
  [".gemini/config/hooks.json", '{"tacit":{"PreToolUse":[]}}'],
  [".gemini/config/mcp_config.json", '{"mcpServers":{"tacit":{"command":"other"}}}'],
  [".gemini/config/mcp_config.json", "{// synthetic invalid configuration"],
  [".gemini/config/hooks.json", '{"other":{"SessionStart":[]}}'],
])("默认卸载跳过不相关或损坏的 Antigravity 配置 %s", (relative, contents) => {
  const ctx = setup();
  ctx.env.appExists = () => true;
  runAgents(["install", "--yes"], ctx.env);
  connectAgent("claude-desktop", true, ctx.env);
  ctx.calls.length = 0;
  const file = join(ctx.home, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);

  runAgents(["uninstall", "--yes"], ctx.env);
  expect(ctx.calls.filter(call => call[2] === "remove" && call.at(-1) === "tacit").map(call => call[0])).toEqual(["/fake/claude", "/fake/codex"]);
  expect(existsSync(ctx.file)).toBe(false);
  expect(existsSync(join(ctx.home, ".codex/hooks.json"))).toBe(false);
  expect(agentStatus(ctx.env).find(t => t.id === "claude-desktop")?.connected).toBe(false);
  expect(readFileSync(file, "utf8")).toBe(contents);
  expect(ctx.output.join("\n")).toContain("跳过 Antigravity");
});

test("Antigravity 重连保留 MCP 自定义字段，重复连接不再写入", () => {
  const ctx = setup();
  const file = join(ctx.home, ".gemini/config/mcp_config.json");
  const preferences = { timeoutSeconds: 60, disabledTools: ["history_append"], env: { SAMPLE: "synthetic-do-not-print" } };
  ctx.write({ mcpServers: { tacit: {
    command: "/old/bun", args: ["/old/hub/src/cli.ts", "mcp", "--tool", "antigravity"], disabled: true, ...preferences,
  } } }, file);
  runAgents(["install", "--tool", "antigravity", "--yes"], ctx.env);
  const connected = readFileSync(file, "utf8");
  expect(JSON.parse(connected).mcpServers.tacit).toEqual({
    command: ctx.env.bun, args: [...start, ctx.env.repo + "/hub/src/cli.ts", "mcp", "--tool", "antigravity"], ...preferences,
  });
  expect(ctx.output.join("\n")).not.toContain("synthetic-do-not-print");
  const files = readdirSync(dirname(file));
  runAgents(["install", "--tool", "antigravity", "--yes"], ctx.env);
  expect(readdirSync(dirname(file))).toEqual(files);
  expect(readFileSync(file, "utf8")).toBe(connected);
});

test("Windows 为 Claude Code 和 Desktop 登记绝对路径，清理旧钩子并保留其他配置", () => {
  const ctx = setup();
  const bun = "C:\\Program Files\\Tacit\\bun.exe", repo = "D:\\Tacit & Tools";
  const cli = repo + "\\hub\\src\\cli.ts";
  const roaming = join(ctx.home, "Roaming");
  const desktop = join(roaming, "Claude", "claude_desktop_config.json");
  const claude = join(ctx.home, ".claude.json");
  const old = { type: "command", command: '"C:\\Old Tacit\\bun.exe" "C:\\Old Tacit\\hub\\src\\cli.ts" hook session-start --tool claude-code' };
  mkdirSync(dirname(ctx.file), { recursive: true });
  const customHook = '{ "type": "command", "command": "\\u0065cho custom" }';
  writeFileSync(ctx.file, '\uFEFF{\r\n  "hooks": {"SessionStart": [{"hooks": [' + JSON.stringify(old) + ', ' + customHook + ']}]}\r\n}');
  ctx.write({ mcpServers: { unrelated: { command: "other" } } }, desktop);
  ctx.env = { ...ctx.env, platform: "win32", repo, bun, variables: { AppData: roaming, Path: "C:\\Tools", PATHEXT: ".CMD" },
    which: undefined, isFile: file => file === "C:\\Tools\\claude.CMD", appExists: undefined,
    run: (command, args, home) => {
      expect(command).toBe("C:\\Tools\\claude.CMD");
      expect(home).toBe(ctx.home);
      if (args[1] === "get") return { status: 1, stdout: "", stderr: "No MCP server found" };
      expect(args).toEqual(["mcp", "add", "--scope", "user", "tacit", "--", bun, ...windowsStart, cli, "mcp", "--tool", "claude-code"]);
      ctx.write({ mcpServers: { tacit: { command: args[6], args: args.slice(7) } } }, claude);
      return { status: 0, stdout: "", stderr: "" };
    },
  };
  runAgents(["install", "--tool", "claude-code", "--yes"], ctx.env);
  runAgents(["install", "--tool", "claude-desktop", "--yes"], ctx.env);
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  const cleaned = readFileSync(ctx.file, "utf8");
  expect(cleaned).toContain(customHook);
  expect(cleaned).toStartWith("\uFEFF{\r\n");
  expect(JSON.parse(cleaned.slice(1)).hooks.SessionStart[0].hooks).toEqual([{ type: "command", command: "echo custom" }]);
  expect(read(desktop).mcpServers).toEqual({
    tacit: { command: bun, args: [...windowsStart, cli, "mcp", "--tool", "claude-desktop"] },
    unrelated: { command: "other" },
  });
  expect(agentStatus(ctx.env).filter(state => state.connected).map(state => state.id)).toEqual(["claude-code", "claude-desktop"]);
  expect(() => runAgents(["install", "--tool", "antigravity", "--yes"], ctx.env)).toThrow("没找到 Antigravity");
  runAgents(["uninstall", "--tool", "claude-desktop", "--yes"], ctx.env);
  expect(read(desktop).mcpServers).toEqual({ unrelated: { command: "other" } });
});

test("Windows cannot connect Claude Desktop before its app-data directory exists", () => {
  const ctx = setup();
  const roaming = join(ctx.home, "Roaming");
  const desktop = join(roaming, "Claude", "claude_desktop_config.json");
  const env = { ...ctx.env, platform: "win32" as const, variables: { appdata: roaming }, appExists: undefined };
  expect(agentStatus(env).find(tool => tool.id === "claude-desktop")).toMatchObject({ installed: false, connected: false });
  expect(() => runAgents(["install", "--tool", "claude-desktop", "--yes"], env)).toThrow("这台 Windows 电脑上没找到 Claude Desktop");
  expect(existsSync(roaming)).toBe(false);
  mkdirSync(dirname(desktop), { recursive: true });
  runAgents(["install", "--tool", "claude-desktop", "--yes"], env);
  expect(agentStatus(env).find(tool => tool.id === "claude-desktop")).toMatchObject({ installed: true, connected: true });
});

test.skipIf(!Bun.which("codex"))("Codex CLI 将 Windows 命令和参数写成可还原的 TOML 字符串", () => {
  const command = Bun.which("codex")!;
  const ctx = setup(), file = join(ctx.home, ".codex", "config.toml");
  const bun = "C:\\Program Files\\Tacit\\bun.exe", repo = "D:\\安装目录\\Tacit";
  ctx.env = { ...ctx.env, platform: "win32", repo, bun, which: () => command,
    run: (cmd, args) => spawnSync(cmd, args, { encoding: "utf8", env: { ...process.env, CODEX_HOME: dirname(file) } }) };
  runAgents(["install", "--tool", "codex", "--yes"], ctx.env);
  const settings = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(settings.mcp_servers.tacit).toMatchObject({ command: bun, args: [...windowsStart, repo + "\\hub\\src\\cli.ts", "mcp", "--tool", "codex"] });
  expect(agentStatus(ctx.env).find(state => state.id === "codex")?.connected).toBe(true);
  runAgents(["uninstall", "--tool", "codex", "--yes"], ctx.env);
  const removed = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
  expect(removed.mcp_servers?.tacit).toBeUndefined();
});

test("Codex approvals keep a byte order mark and Windows line endings", () => {
  const before = '\uFEFF[mcp_servers.tacit]\r\ncommand = "bun.exe"\r\n\r\n[other]\r\nkeep = 1\r\n';
  const { after } = codexApprovals("config.toml", true, [], "tacit", before);
  expect(after).toStartWith('\uFEFF[mcp_servers.tacit]\r\ncommand = "bun.exe"\r\n');
  expect(after).toEndWith("[other]\r\nkeep = 1\r\n");
  expect(after).not.toMatch(/(?<!\r)\n/);
  expect((Bun.TOML.parse(after.slice(1)) as any).mcp_servers.tacit.tools.project.approval_mode).toBe("approve");
  expect(codexApprovals("config.toml", false, [], "tacit", after).after).toContain("[other]\r\nkeep = 1\r\n");
});

// 2026-12-15: domestic CLI tools are connected by editing the user-level file each tool's published source reads.
test("Qwen Code, Kimi Code, CodeBuddy and Qoder get a Tacit entry without losing other settings", () => {
  const ctx = setup();
  const entry = (tool: string) => ({ command: ctx.env.bun, args: [...start, ctx.env.repo + "/hub/src/cli.ts", "mcp", "--tool", tool] });
  const qwen = join(ctx.home, ".qwen/settings.json");
  const qwenOriginal = { model: { name: "synthetic-model" }, security: { auth: { apiKey: "sk-synthetic-secret-0000000000" } }, mcpServers: { other: { command: "other-mcp" } } };
  ctx.write(qwenOriginal, qwen);
  runAgents(["install", "--tool", "qwen-code"], ctx.env);
  expect(ctx.output.join("\n")).toContain(`${qwen}：登记 Tacit 查询服务（保留其他配置）`);
  expect(ctx.output.join("\n")).not.toContain("sk-synthetic-secret");
  expect(JSON.parse(readFileSync(qwen, "utf8"))).toEqual(qwenOriginal);
  const status = (id: string) => agentStatus(ctx.env).find(tool => tool.id === id)!;
  expect(status("qwen-code")).toMatchObject({ installed: true, connected: false, partial: false });
  connectAgent("qwen-code", true, ctx.env);
  expect(JSON.parse(readFileSync(qwen, "utf8"))).toEqual({ ...qwenOriginal, mcpServers: { other: { command: "other-mcp" }, tacit: entry("qwen-code") } });
  expect(status("qwen-code")).toMatchObject({ connected: true, partial: false });
  connectAgent("qwen-code", false, ctx.env);
  expect(JSON.parse(readFileSync(qwen, "utf8"))).toEqual(qwenOriginal);

  // The archived Kimi CLI also ships `kimi`; only the Kimi Code data root counts as installed.
  expect(status("kimi-cli").installed).toBe(false);
  expect(() => connectAgent("kimi-cli", true, ctx.env)).toThrow("没找到 Kimi Code");
  const kimi = join(ctx.home, ".kimi-code/mcp.json");
  const withKimi = { ...ctx.env, appExists: (path: string) => path === join(ctx.home, ".kimi-code") };
  ctx.write({ mcpServers: { tacit: { ...entry("kimi-cli"), command: "/old/bun", enabled: false, deferred: false } } }, kimi);
  expect(agentStatus(withKimi).find(tool => tool.id === "kimi-cli")).toMatchObject({ installed: true, connected: false, partial: true });
  connectAgent("kimi-cli", true, withKimi);
  expect(JSON.parse(readFileSync(kimi, "utf8")).mcpServers.tacit).toEqual({ ...entry("kimi-cli"), deferred: false });
  expect(agentStatus(withKimi).find(tool => tool.id === "kimi-cli")).toMatchObject({ connected: true, partial: false });

  // CodeBuddy reads the first user-level file that exists: here only the legacy ~/.codebuddy.json.
  const legacy = join(ctx.home, ".codebuddy.json");
  ctx.write({ projects: { "/synthetic/project": {} }, mcpServers: { other: { command: "other-mcp" } } }, legacy);
  connectAgent("codebuddy", true, ctx.env);
  expect(JSON.parse(readFileSync(legacy, "utf8")).mcpServers.tacit).toEqual(entry("codebuddy"));
  expect(existsSync(join(ctx.home, ".codebuddy/.mcp.json"))).toBe(false);
  connectAgent("codebuddy", false, ctx.env);
  expect(JSON.parse(readFileSync(legacy, "utf8")).mcpServers).toEqual({ other: { command: "other-mcp" } });

  // Qoder ships an international and a China build with separate config roots.
  const chinaOnly = { ...ctx.env, which: (command: string) => command === "qodercli" ? null : `/fake/${command}` };
  connectAgent("qoder", true, chinaOnly);
  expect(JSON.parse(readFileSync(join(ctx.home, ".qoder-cn/settings.json"), "utf8")).mcpServers.tacit).toEqual(entry("qoder"));
  expect(existsSync(join(ctx.home, ".qoder"))).toBe(false);
  expect(agentStatus(chinaOnly).find(tool => tool.id === "qoder")).toMatchObject({ connected: true });
});

test("DeepSeek Harness gets one marked patch that disconnect removes exactly", () => {
  const ctx = setup();
  const file = join(ctx.home, ".dsh/cordis.patch.yml");
  const original = "# synthetic user patch\n- insert:\n    - id: memory-synthetic\n      name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: synthetic\n        command: synthetic-mcp\n";
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, original);
  const status = () => agentStatus(ctx.env).find(tool => tool.id === "deepseek-harness")!;
  connectAgent("deepseek-harness", true, ctx.env);
  const patches = Bun.YAML.parse(readFileSync(file, "utf8")) as any[];
  expect(patches).toHaveLength(2);
  expect(patches[1].insert[0]).toEqual({ id: "tacit", name: "@deepseek-ai/dsh-mcp-client", config: {
    serverName: "tacit", transport: "stdio", command: ctx.env.bun, args: [...start, ctx.env.repo + "/hub/src/cli.ts", "mcp", "--tool", "deepseek-harness"],
  } });
  expect(status()).toMatchObject({ installed: true, connected: true, partial: false });
  const connected = readFileSync(file, "utf8");
  connectAgent("deepseek-harness", true, ctx.env);
  expect(readFileSync(file, "utf8")).toBe(connected);
  connectAgent("deepseek-harness", false, ctx.env);
  expect(readFileSync(file, "utf8")).toBe(original);

  // A patch file Tacit created alone is removed on disconnect; an empty `[]` root is replaced, not appended to.
  writeFileSync(file, "[]\n");
  connectAgent("deepseek-harness", true, ctx.env);
  expect((Bun.YAML.parse(readFileSync(file, "utf8")) as any[])).toHaveLength(1);
  connectAgent("deepseek-harness", false, ctx.env);
  expect(existsSync(file)).toBe(false);

  writeFileSync(file, "- insert:\n    - id: tacit\n      name: synthetic-plugin\n");
  expect(() => connectAgent("deepseek-harness", true, ctx.env)).toThrow("已被其他配置占用");
  expect(status()).toMatchObject({ connected: false, partial: true });
});

test.each([
  ["antigravity", ".gemini/config/mcp_config.json", "C:\\Fixture Local\\Programs\\Antigravity\\Antigravity.exe"],
  ["qwen-code", ".qwen/settings.json", "C:\\Tools\\qwen.cmd"],
  ["kimi-cli", ".kimi-code/mcp.json", null],
  ["codebuddy", ".codebuddy/.mcp.json", "C:\\Tools\\cbc.ps1"],
  ["qoder", ".qoder-cn/settings.json", "C:\\Tools\\qoderclicn.cmd"],
] as const)("Windows %s round trips config bytes and detects its Windows installation", (id, relative, command) => {
  const ctx = setup();
  const env = { ...ctx.env, platform: "win32" as const, repo: "D:\\Tacit", bun: "D:\\Tacit\\bun.exe", which: undefined,
    variables: { Path: "C:\\Tools", LocalAppData: "C:\\Fixture Local" }, appExists: undefined,
    isFile: (file: string) => file === command };
  const file = join(ctx.home, relative);
  const status = () => agentStatus(env).find(tool => tool.id === id);
  if (!command) expect(status()).toMatchObject({ installed: false });
  mkdirSync(dirname(file), { recursive: true });
  const original = '\uFEFF{\r\n   "keep"  : ["\\u0041",  2],\r\n   "mcpServers" : { "example" : {"command": "test.exe"} }\r\n}\r\n';
  writeFileSync(file, original);
  expect(status()).toMatchObject({ installed: true, connected: false });
  connectAgent(id, true, env);
  const text = readFileSync(file, "utf8");
  expect(text.charCodeAt(0)).toBe(0xFEFF);
  expect(text).not.toMatch(/(?<!\r)\n/);
  expect(text).toContain('"example" : {"command": "test.exe"}');
  expect(status()).toMatchObject({ connected: true, partial: false });
  connectAgent(id, true, env);
  expect(readFileSync(file, "utf8")).toBe(text);
  connectAgent(id, false, env);
  expect(readFileSync(file, "utf8")).toBe(original);
});

test.each(["\r\n", ""])("Windows DeepSeek Harness preserves BOM, CRLF and EOF %p", trailing => {
  const ctx = setup();
  const env = { ...ctx.env, platform: "win32" as const, repo: "D:\\Tacit", bun: "D:\\Tacit\\bun.exe", which: undefined,
    variables: { pAtH: "C:\\Tools" }, isFile: (file: string) => file === "C:\\Tools\\dsh.cmd" };
  const file = join(ctx.home, ".dsh", "cordis.patch.yml");
  mkdirSync(dirname(file), { recursive: true });
  const original = "\uFEFF# Leave the following formatting.\r\n- insert:\r\n    - id: synthetic" + trailing;
  writeFileSync(file, original);
  const connected = connectAgent("deepseek-harness", true, env).states.find(tool => tool.id === "deepseek-harness");
  expect(connected).toMatchObject({ installed: true, connected: true });
  const text = readFileSync(file, "utf8");
  expect(text.startsWith(original)).toBe(true);
  expect(text).not.toMatch(/(?<!\r)\n/);
  connectAgent("deepseek-harness", true, env);
  expect(readFileSync(file, "utf8")).toBe(text);
  connectAgent("deepseek-harness", false, env);
  expect(readFileSync(file, "utf8")).toBe(original);
});

test("Windows DeepSeek Harness reconnect keeps the patch before user entries that follow it", () => {
  const ctx = setup();
  const env = { ...ctx.env, platform: "win32" as const, repo: "D:\\Tacit", bun: "D:\\Tacit\\bun.exe" };
  const file = join(ctx.home, ".dsh", "cordis.patch.yml");
  connectAgent("deepseek-harness", true, env);
  const suffix = "# Preserve this position\n- insert:\n    - id: synthetic\n";
  const before = readFileSync(file, "utf8") + suffix;
  writeFileSync(file, before);
  connectAgent("deepseek-harness", true, env);
  expect(readFileSync(file, "utf8")).toBe(before);
  connectAgent("deepseek-harness", false, env);
  expect(readFileSync(file, "utf8")).toBe(suffix);
});
