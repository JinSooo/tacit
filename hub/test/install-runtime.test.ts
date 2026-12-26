import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { stageRuntime } from "../../scripts/stage-runtime.ts";
import { relocateInstall } from "../src/relocate-install.ts";
import { agentStatus } from "../src/agents-install.ts";
import { tacitSkill, TACIT_SKILL_MARKER } from "../src/agent-cli/prompts.ts";

// Every connection keeps the open project's bunfig.toml and .env out (agent-start-dir.test.ts).
const start = ["--config=/dev/null", "--no-env-file"], windowsStart = ["--config=NUL", "--no-env-file"];
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function temp() { const d = mkdtempSync(join(tmpdir(), "ra-runtime-")); dirs.push(d); return d; }
function write(file: string, data: unknown) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof data === "string" ? data : JSON.stringify(data)); }

test("Windows upgrade migrates MCP registrations and removes backslash-path hooks", () => {
  const home = temp(), roaming = join(home, "Custom Roaming");
  const desktop = join(roaming, "Claude", "claude_desktop_config.json");
  const config = join(home, ".codex", "config.toml"), hooks = join(home, ".codex", "hooks.json");
  const oldBun = "C:\\Old Install\\bun.exe", oldCLI = "C:\\Old Install\\HUB\\Src\\cli.ts";
  const bun = "D:\\Tacit Runtime\\bun.exe", runtime = "D:\\Tacit Runtime";
  const cli = runtime + "\\hub\\src\\cli.ts";
  const legacy = (tool: string) => ({ command: oldBun, args: [oldCLI, "mcp", "--tool", tool] });
  const other = { type: "command", command: '"C:\\Some Tool\\bin.exe" custom' };
  write(hooks, { hooks: { SessionStart: [{ hooks: [{ type: "command",
    command: `"${oldBun}" "${oldCLI}" hook session-start --tool codex` }, other] }] } });
  write(config, `[mcp_servers.record-anything]\ncommand = ${JSON.stringify(oldBun)}\nargs = ${JSON.stringify(legacy("codex").args)}\n`);
  write(desktop, { mcpServers: { "record-anything": legacy("claude-desktop"), other: { command: "other" } } });
  const upgrade = () => relocateInstall(runtime, bun, home, () => {}, { windows: true, env: { AppData: roaming } });
  expect(new Set(upgrade())).toEqual(new Set([desktop, config, hooks]));
  expect(JSON.parse(readFileSync(hooks, "utf8")).hooks.SessionStart).toEqual([{ hooks: [other] }]);
  expect(Bun.TOML.parse(readFileSync(config, "utf8"))).toMatchObject({
    mcp_servers: { tacit: { command: bun, args: [...windowsStart, cli, "mcp", "--tool", "codex"] } },
  });
  // Windows 升级也要给 2026-11-27 新加的 project 补免确认规则，否则 Codex 每次查项目进展都要确认。
  expect((Bun.TOML.parse(readFileSync(config, "utf8")) as any).mcp_servers.tacit.tools?.project?.approval_mode).toBe("approve");
  expect(JSON.parse(readFileSync(desktop, "utf8")).mcpServers).toEqual({
    tacit: { command: bun, args: [...windowsStart, cli, "mcp", "--tool", "claude-desktop"] }, other: { command: "other" },
  });
  expect(upgrade()).toEqual([]);
});

// Windows connects these tools by editing their files since 0.5.0, so a later upgrade has to move them too.
test("Windows upgrade moves the file-based connections and keeps byte order marks, line endings and spacing", () => {
  const home = temp(), runtime = "D:\\Tacit Runtime", bun = runtime + "\\bun.exe", cli = runtime + "\\hub\\src\\cli.ts";
  const oldBun = "C:\\Old Install\\bun.exe", oldCLI = "C:\\Old Install\\hub\\src\\cli.ts";
  const qwen = join(home, ".qwen", "settings.json"), antigravity = join(home, ".gemini", "config", "mcp_config.json");
  const dsh = join(home, ".dsh", "cordis.patch.yml"), quoted = (value: unknown) => JSON.stringify(value);
  const entry = (command: string, args: string[], tool: string) => `{ "command": ${quoted(command)}, "args": ${quoted([...args, "mcp", "--tool", tool])} }`;
  const json = (tool: string, command: string, args: string[]) =>
    `\uFEFF{\r\n    "theme" : "synthetic",\r\n    "mcpServers": {\r\n        "other":  { "command": "other-mcp" },\r\n        "tacit": ${entry(command, args, tool)}\r\n    }\r\n}\r\n`;
  write(qwen, json("qwen-code", oldBun, [oldCLI]));
  write(antigravity, json("antigravity", oldBun, [oldCLI]));
  const yaml = (command: string, args: string[]) => ["\uFEFF- remove: synthetic-first", "# >>> tacit: managed by Tacit, edits inside these markers are replaced",
    "- insert:", "    - id: tacit", '      name: "@deepseek-ai/dsh-mcp-client"', "      config:", "        serverName: tacit", "        transport: stdio",
    `        command: ${quoted(command)}`, `        args: [${[...args, "mcp", "--tool", "deepseek-harness"].map(quoted).join(", ")}]`,
    "# <<< tacit", "- remove: synthetic-last", ""].join("\r\n");
  write(dsh, yaml(oldBun, [oldCLI]));
  const upgrade = () => relocateInstall(runtime, bun, home, () => {}, { windows: true, env: {} });
  expect(new Set(upgrade())).toEqual(new Set([qwen, antigravity, dsh]));
  const next = (file: string, tool: string) => {
    const text = readFileSync(file, "utf8");
    expect(text).toStartWith('\uFEFF{\r\n    "theme" : "synthetic",\r\n    "mcpServers": {\r\n        "other":  { "command": "other-mcp" },');
    expect(text).toEndWith("\r\n    }\r\n}\r\n");
    expect(JSON.parse(text.slice(1)).mcpServers.tacit).toEqual({ command: bun, args: [...windowsStart, cli, "mcp", "--tool", tool] });
  };
  next(qwen, "qwen-code"); next(antigravity, "antigravity");
  expect(readFileSync(dsh, "utf8")).toBe(yaml(bun, [...windowsStart, cli]));
  expect(upgrade()).toEqual([]);
});

test("Upgrade refreshes only existing Tacit-managed skills and keeps the previous version", () => {
  const home = temp(), claude = join(home, "claude-profile"), codex = join(home, "codex-profile");
  const managed = join(claude, "skills", "tacit", "SKILL.md"), user = join(codex, "skills", "tacit", "SKILL.md");
  const old = `${TACIT_SKILL_MARKER}\nSynthetic old skill\n`, userSkill = "Synthetic user skill\n";
  const options = { windows: true, env: { Claude_Config_Dir: claude, Codex_Home: codex } };
  const upgrade = () => relocateInstall("D:\\Runtime", "D:\\Runtime\\bun.exe", home, () => {}, options);
  write(managed, old);
  expect(upgrade()).toEqual([managed]);
  expect(existsSync(user)).toBe(false);
  expect(readFileSync(managed, "utf8")).toBe(tacitSkill());
  const backup = readdirSync(claude).filter(name => name.startsWith(".tacit-skill.ra-backup-"));
  expect(backup).toHaveLength(1);
  expect(readFileSync(join(claude, backup[0]!), "utf8")).toBe(old);
  write(user, userSkill);
  expect(upgrade()).toEqual([]);
  expect(readFileSync(user, "utf8")).toBe(userSkill);
  expect(readdirSync(claude).filter(name => name.startsWith(".tacit-skill.ra-backup-"))).toEqual(backup);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("A skill refresh failure logs a fixed category and the upgrade still refreshes the other skill", () => {
  const home = temp(), claude = join(home, ".claude"), codex = join(home, ".codex");
  const blocked = join(claude, "skills", "tacit", "SKILL.md"), managed = join(codex, "skills", "tacit", "SKILL.md");
  const old = `${TACIT_SKILL_MARKER}\nSynthetic old skill\n`;
  write(blocked, old); write(managed, old);
  chmodSync(claude, 0o500);
  const log: string[] = [];
  try {
    expect(relocateInstall(join(home, "runtime"), process.execPath, home, category => log.push(category), { env: {} })).toEqual([managed]);
    expect(log).toEqual(["agent_skill_refresh_failed"]);
    expect(readFileSync(blocked, "utf8")).toBe(old);
    expect(readFileSync(managed, "utf8")).toBe(tacitSkill());
  } finally { chmodSync(claude, 0o700); }
});

// macOS 模式迁移：在 Windows 主机上 join() 会产出反斜杠路径，与 macOS 模式的 POSIX 判定混用，不是真实场景；Windows 由上一条用例覆盖。
test.skipIf(process.platform === "win32")("已连接工具迁移固定路径并删掉旧的会话开始钩子：保留用户配置、权限选择，幂等且不新建连接", () => {
  const home = temp(), runtime = join(home, "Tacit runtime's"), bun = process.execPath, old = "/old/repo/hub/src/cli.ts";
  const mcp = (tool: string) => ({ command: "/old/bun", args: [old, "mcp", "--tool", tool], disabled: true });
  const hook = (tool: string) => ({ type: "command", command: `/old/bun ${old} hook session-start --tool ${tool}`, timeout: 5 });
  write(join(home, ".claude/settings.json"), { unrelated: 2, permissions: { allow: ["mcp__record-anything__search", "mcp__record-anything", "mcp__tacit", "Bash(ls)"] }, hooks: { SessionStart: [{ hooks: [hook("claude-code"), { command: "echo unchanged" }] }] } });
  write(join(home, ".claude.json"), { mcpServers: { "record-anything": mcp("claude-code"), other: { command: "untouched" } } });
  write(join(home, ".codex/hooks.json"), { hooks: { SessionStart: [{ hooks: [hook("codex")] }] } });
  write(join(home, ".codex/config.toml"), `# keep comment\nmodel = "synthetic"\n[mcp_servers.record-anything]\ncommand = "/old/bun"\nargs = [\n "${old}",\n "mcp", "--tool", "codex"\n]\nenabled = false\n[mcp_servers.record-anything.tools.history_append]\napproval_mode = "prompt"\n[mcp_servers.other]\ncommand = "untouched"\n`);
  write(join(home, "Library/Application Support/Claude/claude_desktop_config.json"), { preferences: { theme: "dark" }, mcpServers: { "record-anything": mcp("claude-desktop") } });
  expect(relocateInstall(runtime, bun, home)).toHaveLength(5);
  const toml = readFileSync(join(home, ".codex/config.toml"), "utf8");
  expect(toml).toStartWith('# keep comment\nmodel = "synthetic"');
  const parsed = Bun.TOML.parse(toml) as any;
  // 服务名从 record-anything 改成 tacit：位置、用户选择和工具规则都保留。
  expect(parsed.mcp_servers["record-anything"]).toBeUndefined();
  expect(parsed.mcp_servers.tacit.args).toEqual([...start, join(runtime, "hub/src/cli.ts"), "mcp", "--tool", "codex"]);
  expect(parsed.mcp_servers.tacit.enabled).toBe(false);
  expect(parsed.mcp_servers.tacit.tools.history_append.approval_mode).toBe("prompt");
  expect(toml).toContain("[mcp_servers.tacit.tools.history_append]");
  // 只给新加的 project 补免确认规则；用户没有的其他工具规则不替他加回来。
  expect(Object.keys(parsed.mcp_servers.tacit.tools).sort()).toEqual(["history_append", "project"]);
  expect(parsed.mcp_servers.tacit.tools.project.approval_mode).toBe("approve");
  expect(parsed.mcp_servers.other.command).toBe("untouched");
  const claude = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
  expect(Object.keys(claude.mcpServers)).toEqual(["tacit", "other"]);
  expect(claude.mcpServers.tacit.disabled).toBe(true);
  const settings = JSON.parse(readFileSync(join(home, ".claude/settings.json"), "utf8"));
  expect(settings.permissions.allow).toEqual(["mcp__tacit__search", "mcp__tacit", "Bash(ls)"]);
  // 2026-11-27 起不在会话开始时带入，升级删掉旧钩子，同组的用户钩子保留。
  expect(settings.hooks).toEqual({ SessionStart: [{ hooks: [{ command: "echo unchanged" }] }] });
  expect(JSON.parse(readFileSync(join(home, ".codex/hooks.json"), "utf8"))).toEqual({});
  expect(Object.keys(JSON.parse(readFileSync(join(home, "Library/Application Support/Claude/claude_desktop_config.json"), "utf8")).mcpServers)).toEqual(["tacit"]);
  expect(relocateInstall(runtime, bun, home)).toEqual([]);
  const empty = temp(); expect(relocateInstall(runtime, bun, empty)).toEqual([]); expect(readdirSync(empty)).toEqual([]);
});

// 回归：v0.2.0 迁移把钩子写成全引号命令，设置页按未加引号的形式识别，已连接的工具显示成需要重新连接（2026-11-19 实测）。
test("迁移后的连接在设置页显示为已连接（路径不含需要引号的字符）", () => {
  const home = temp(), runtime = join(home, "runtime"), bun = join(home, "bin/bun"), old = "/old/repo/hub/src/cli.ts";
  const hook = (tool: string) => ({ type: "command", command: `/old/bun ${old} hook session-start --tool ${tool}`, timeout: 5 });
  write(join(home, ".claude/settings.json"), { hooks: { SessionStart: [{ hooks: [hook("claude-code")] }] } });
  write(join(home, ".claude.json"), { mcpServers: { tacit: { command: "/old/bun", args: [old, "mcp", "--tool", "claude-code"] } } });
  write(join(home, ".codex/hooks.json"), { hooks: { SessionStart: [{ hooks: [hook("codex")] }] } });
  write(join(home, ".codex/config.toml"), `[mcp_servers.tacit]\ncommand = "/old/bun"\nargs = ["${old}", "mcp", "--tool", "codex"]\n`);
  relocateInstall(runtime, bun, home);
  const states = agentStatus({ home, repo: runtime, bun, which: c => `/fake/${c}`, appExists: () => false });
  expect(states.filter(s => s.id === "claude-code" || s.id === "codex").map(s => [s.id, s.connected, s.partial])).toEqual([["claude-code", true, false], ["codex", true, false]]);
});

// Antigravity 在 Windows 上的配置路径尚未确认，产品代码在 win32 上不提供 Antigravity 自动连接与状态检查。
test.skipIf(process.platform === "win32")("升级迁移 Antigravity 的 MCP、删掉旧的会话开始钩子组，其他配置原样保留", () => {
  const home = temp(), runtime = join(home, "Tacit runtime's"), bun = join(home, "bin/bun");
  const mcp = join(home, ".gemini/config/mcp_config.json"), hooks = join(home, ".gemini/config/hooks.json");
  const original = { type: "command", command: "/old/bun /old/runtime/hub/src/cli.ts hook session-start --tool antigravity", timeout: 5 };
  const unrelated = { SessionStart: [{ command: "echo other" }] };
  write(mcp, { mcpServers: { tacit: { command: "/old/bun", args: ["/old/runtime/hub/src/cli.ts", "mcp", "--tool", "antigravity"] }, other: { command: "other" } } });
  write(hooks, { tacit: { SessionStart: [original] }, other: unrelated });
  expect(relocateInstall(runtime, bun, home)).toEqual([mcp, hooks]);
  expect(JSON.parse(readFileSync(mcp, "utf8")).mcpServers).toEqual({
    tacit: { command: bun, args: [...start, join(runtime, "hub/src/cli.ts"), "mcp", "--tool", "antigravity"] },
    other: { command: "other" },
  });
  expect(JSON.parse(readFileSync(hooks, "utf8"))).toEqual({ other: unrelated });
  expect(agentStatus({ home, repo: runtime, bun, which: () => null, appExists: () => true }).find(t => t.id === "antigravity"))
    .toMatchObject({ connected: true, partial: false });
  expect(relocateInstall(runtime, bun, home)).toEqual([]);
});

// 2026-12-17: the packaged app keeps its path, so an upgrade had never touched these entries. The start options have
// to reach every tool without switching a connection back on or losing what the user added to it.
test.skipIf(process.platform === "win32")("An upgrade adds the start options to every connection and leaves the rest alone", () => {
  const home = temp(), runtime = join(home, "runtime"), bun = join(home, "bun"), cli = join(runtime, "hub/src/cli.ts");
  const entry = (tool: string, options: string[]) => ({ command: bun, args: [...options, cli, "mcp", "--tool", tool], timeout: 60 });
  const jsonFiles = { ".claude.json": "claude-code", "Library/Application Support/Claude/claude_desktop_config.json": "claude-desktop",
    ".gemini/config/mcp_config.json": "antigravity", ".qwen/settings.json": "qwen-code", ".kimi-code/mcp.json": "kimi-cli",
    ".codebuddy/mcp.json": "codebuddy", ".qoder/settings.json": "qoder", ".qoder-cn/settings.json": "qoder" };
  const json = (tool: string, options: string[]) => ({ theme: "dark", mcpServers: { other: { command: "other" },
    tacit: { ...entry(tool, options), ...(tool === "kimi-cli" ? { enabled: false } : {}) } } });
  for (const [file, tool] of Object.entries(jsonFiles)) write(join(home, file), json(tool, []));
  const toml = (options: string[]) => `# mine\n[mcp_servers.tacit]\ncommand = ${JSON.stringify(bun)}\nargs = ${JSON.stringify(entry("codex", options).args)}\nstartup_timeout_sec = 30\n\n[mcp_servers.tacit.tools.project]\napproval_mode = "approve"\n`;
  const codex = [join(home, ".codex/config.toml"), join(home, "codex-profile/config.toml")];
  for (const file of codex) write(file, toml([]));
  const dsh = join(home, ".dsh/cordis.patch.yml");
  const yaml = (options: string[]) => `# mine\n# >>> tacit: managed by Tacit, edits inside these markers are replaced\n- insert:\n    - id: tacit\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: tacit\n        transport: stdio\n        command: ${JSON.stringify(bun)}\n        args: [${entry("deepseek-harness", options).args.map(arg => JSON.stringify(arg)).join(", ")}]\n# <<< tacit\n- insert:\n    - id: after\n`;
  write(dsh, yaml([]));

  const env = { CODEX_HOME: dirname(codex[1]!) };
  const upgrade = () => relocateInstall(runtime, bun, home, () => {}, { env }).sort();
  const states = () => Object.fromEntries(agentStatus({ home, repo: runtime, bun, variables: env, which: command => command, appExists: () => true })
    .map(tool => [tool.id, tool.connected ? "connected" : tool.partial ? "repair" : "off"]));
  const tools = ["claude-code", "codex", "claude-desktop", "antigravity", "qwen-code", "kimi-cli", "codebuddy", "qoder", "deepseek-harness"];
  expect(states()).toEqual(Object.fromEntries(tools.map(tool => [tool, "repair"])));
  expect(upgrade()).toEqual([...Object.keys(jsonFiles).map(file => join(home, file)), ...codex, dsh].sort());
  for (const [file, tool] of Object.entries(jsonFiles)) expect(JSON.parse(readFileSync(join(home, file), "utf8"))).toEqual(json(tool, start));
  for (const file of codex) expect(Bun.TOML.parse(readFileSync(file, "utf8"))).toEqual(Bun.TOML.parse(toml(start)));
  expect(readFileSync(codex[0]!, "utf8")).toStartWith("# mine\n");
  expect(readFileSync(dsh, "utf8")).toBe(yaml(start));
  // Kimi Code was switched off by the user and stays off.
  expect(states()).toEqual(Object.fromEntries(tools.map(tool => [tool, tool === "kimi-cli" ? "repair" : "connected"])));
  expect(upgrade()).toEqual([]);

  const off = yaml([]).replace("    - id: tacit\n", "    - id: tacit\n      disabled: true\n");
  write(dsh, off);
  expect(upgrade()).toEqual([]);
  expect(readFileSync(dsh, "utf8")).toBe(off);
});

// Antigravity does not show the model the MCP instructions, so a connection from before the skill could not act in Tacit.
test.skipIf(process.platform === "win32")("An upgrade gives a connected Antigravity the skill once, and never brings back a deleted one", () => {
  const home = temp(), runtime = join(home, "runtime"), bun = join(home, "bun"), skill = join(home, ".gemini/config/skills/tacit/SKILL.md");
  const upgrade = (antigravitySkill: boolean) => relocateInstall(runtime, bun, home, () => {}, { env: {}, antigravitySkill });
  expect(upgrade(true)).toEqual([]); // Not connected, so nothing to add it to.
  write(join(home, ".gemini/config/mcp_config.json"), { mcpServers: { tacit: { command: bun, args: [...start, join(runtime, "hub/src/cli.ts"), "mcp", "--tool", "antigravity"] } } });
  expect(upgrade(true)).toEqual([skill]);
  expect(readFileSync(skill, "utf8")).toBe(tacitSkill(["<!-- Tacit created the skill directory -->", "<!-- Tacit created the skills directory -->"]));
  write(skill, readFileSync(skill, "utf8") + "An older edition\n");
  expect(upgrade(false)).toEqual([skill]);
  rmSync(skill);
  expect(upgrade(false)).toEqual([]);
  expect(existsSync(skill)).toBe(false);
  // The other two tools have had the skill since it existed, so a missing one was deleted.
  expect([".claude", ".codex"].filter(folder => existsSync(join(home, folder)))).toEqual([]);
});

// Claude Code saves ~/.claude.json all the time, also while an upgrade is running.
test("An upgrade keeps what a running AI tool saved after the file was read", () => {
  const home = temp(), claude = join(home, ".claude.json");
  const tacit = { command: "/bun", args: ["/runtime/hub/src/cli.ts", "mcp", "--tool", "claude-code"] };
  write(claude, { mcpServers: { tacit } });
  // Antigravity without a Tacit entry is reported after ~/.claude.json was read and before anything is written.
  write(join(home, ".gemini/config/mcp_config.json"), { mcpServers: { other: { command: "other" } } });
  const saveMeanwhile = () => write(claude, { projects: { "/synthetic": { trusted: true } }, mcpServers: { tacit } });
  expect(relocateInstall("/runtime", "/bun", home, saveMeanwhile)).toEqual([claude]);
  const saved = JSON.parse(readFileSync(claude, "utf8"));
  expect(saved.projects).toEqual({ "/synthetic": { trusted: true } });
  expect(saved.mcpServers.tacit.args).toHaveLength(6);
});

test.skipIf(process.platform === "win32")("An upgrade writes through a linked config file and keeps the link", () => {
  const home = temp(), shared = join(home, "dotfiles/codex.toml"), file = join(home, ".codex/config.toml");
  write(shared, '[mcp_servers.tacit]\ncommand = "/bun"\nargs = ["/runtime/hub/src/cli.ts", "mcp", "--tool", "codex"]\n');
  mkdirSync(dirname(file)); symlinkSync(shared, file);
  expect(relocateInstall("/runtime", "/bun", home)).toEqual([file]);
  expect(lstatSync(file).isSymbolicLink()).toBe(true);
  expect((Bun.TOML.parse(readFileSync(shared, "utf8")) as any).mcp_servers.tacit.args.slice(0, 2)).toEqual(start);
  expect(readdirSync(dirname(shared))).toEqual(["codex.toml"]);
});

test("迁移跳过损坏文件与非本应用条目，其他文件继续迁移", () => {
  const home = temp(), file = join(home, ".claude/settings.json");
  write(file, { hooks: { SessionStart: [{ hooks: [{ command: "/bun /old/hub/src/cli.ts hook session-start --tool claude-code" }] }] } });
  const codex = join(home, ".codex/config.toml"), hooks = join(home, ".gemini/config/hooks.json");
  const agMcp = join(home, ".gemini/config/mcp_config.json");
  const desktop = join(home, "Library/Application Support/Claude/claude_desktop_config.json");
  const entry = (tool: string) => ({ command: "/old/bun", args: ["/old/hub/src/cli.ts", "mcp", "--tool", tool] });
  write(codex, "synthetic-private-value = [");
  write(hooks, "{synthetic-private-value");
  write(agMcp, { mcpServers: { tacit: { command: "synthetic unrelated MCP" } } });
  write(desktop, { mcpServers: { tacit: entry("claude-desktop") } });
  const before = [codex, hooks, agMcp].map(path => readFileSync(path, "utf8"));
  const messages: string[] = [];
  expect(relocateInstall("/runtime", "/bun", home, message => messages.push(message))).toEqual([file, desktop]);
  expect([codex, hooks, agMcp].map(path => readFileSync(path, "utf8"))).toEqual(before);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({});
  expect(JSON.parse(readFileSync(desktop, "utf8")).mcpServers.tacit.args).toContain(join(resolve("/runtime"), "hub/src/cli.ts"));
  expect(messages).toEqual(["agent_config_no_tacit_entry", "agent_config_invalid_json", "agent_config_invalid_toml"]);
  write(join(home, ".codex/config.toml"), '[mcp_servers.record-anything]\ncommand="other"\nargs=["custom"]\n');
  write(join(home, ".claude.json"), { mcpServers: { "record-anything": { command: "other" } } });
  relocateInstall("/runtime", "/bun", home);
  expect(readFileSync(join(home, ".codex/config.toml"), "utf8")).toBe('[mcp_servers.record-anything]\ncommand="other"\nargs=["custom"]\n');
  expect(Object.keys(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers)).toEqual(["record-anything"]);
});

// A fresh checkout has no web/dist. The frozen UI is built by the real release scripts,
// while these tests only need a recognizable status page to verify the staged snapshot.
function runtimeFixture() {
  const repo = resolve(import.meta.dir, "../.."), root = temp();
  for (const dir of ["hub", "packages", "schema", "plugins", "node_modules"]) {
    symlinkSync(join(repo, dir), join(root, dir), process.platform === "win32" ? "junction" : "dir");
  }
  for (const file of ["package.json", "bun.lock"]) cpSync(join(repo, file), join(root, file));
  write(join(root, "web/dist/index.html"), "<title>Fixture status</title>");
  return root;
}

test("打包运行目录独立启动真实数据库与 MCP，修改源码副本不影响安装快照", () => {
  const root = temp(), source = join(root, "source"), runtime = join(root, "installed runtime");
  // 先打包真实运行代码，再从这个隔离的源码副本安装，随后破坏源码入口。
  stageRuntime(runtimeFixture(), source);
  stageRuntime(source, runtime);
  writeFileSync(join(source, "hub/src/cli.ts"), 'throw new Error("工作区已被修改");');
  const data = join(root, "data"), env = { ...process.env, RA_DATA_DIR: data, RA_DB_KEY: "synthetic-runtime-key", RA_PORT: "0" };
  const init = spawnSync(process.execPath, [join(runtime, "hub/src/cli.ts"), "init"], { cwd: runtime, env, encoding: "utf8" });
  expect(init.status).toBe(0); expect(init.stderr).toBe(""); expect(existsSync(join(data, "history.db"))).toBe(true);
  const mcp = spawnSync(process.execPath, [join(runtime, "hub/src/cli.ts"), "mcp", "--tool", "codex"], { cwd: runtime, env,
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n", encoding: "utf8" });
  expect(mcp.status).toBe(0); expect(mcp.stdout).toContain("history_append");
  for (const [plugin, chinese, english] of [
    ["browser", "--since 必须是带时区的 RFC3339 时间", "--since must be an RFC 3339 timestamp with a time zone"],
    ["agent-sessions", "--since 必须是有效的 RFC3339 时间", "--since must be a valid RFC 3339 timestamp"],
  ] as const) {
    const args = [join(runtime, "plugins", plugin, "main.ts"), "--device", "synthetic", "--since", "invalid"];
    for (const [LC_ALL, message] of [["ZH_TW.UTF-8", chinese], ["en_GB.UTF-8", english]]) {
      const result = spawnSync(process.execPath, args, {
        cwd: runtime, env: { ...env, LC_ALL, LC_MESSAGES: "zh_CN", LANG: "zh_CN" }, encoding: "utf8",
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.trim()).toBe(message);
    }
  }
  expect(existsSync(join(runtime, "node_modules/vite"))).toBe(false);
  for (const path of ["schema/fixtures", "node_modules/react", "node_modules/react-dom",
    "node_modules/ajv-formats/node_modules/ajv", "node_modules/ajv/dist/ajv.js.map", "node_modules/ajv/dist/ajv.d.ts"]) {
    expect(existsSync(join(runtime, path))).toBe(false);
  }
  expect(existsSync(join(runtime, "node_modules/ajv/dist/ajv.js"))).toBe(true);
  expect(readFileSync(join(runtime, "web/dist/index.html"), "utf8")).toBe("<title>Fixture status</title>");
  const sqliteDir = join(runtime, "node_modules/better-sqlite3-multiple-ciphers");
  expect(readdirSync(join(sqliteDir, "prebuilds"))).toEqual([`${process.platform}-${process.arch}.node`]);
  expect(existsSync(join(sqliteDir, "deps"))).toBe(false);
  expect(existsSync(join(sqliteDir, "src"))).toBe(false);
  expect(existsSync(join(sqliteDir, "binding.gyp"))).toBe(false);
}, 30_000);

test("运行目录复用顶层依赖，同时保留调用方私有版本", () => {
  const source = temp(), runtime = join(temp(), "runtime");
  for (const part of ["hub/src", "packages", "schema", "plugins", "web/dist"]) {
    mkdirSync(join(source, part), { recursive: true });
  }
  write(join(source, "bun.lock"), "");
  write(join(source, "package.json"), { dependencies: { a: "1", b: "1", c: "1" } });
  for (const name of ["a", "b", "c"]) {
    const path = join(source, "node_modules", name);
    write(join(path, "package.json"), { name, dependencies: { shared: name === "b" ? "2" : "1" } });
    write(join(path, "index.js"), "module.exports = require('shared')");
  }
  for (const [path, version] of [["shared", "1"], ["b/node_modules/shared", "2"]] as const) {
    write(join(source, "node_modules", path, "package.json"), { name: "shared", version });
    write(join(source, "node_modules", path, "index.js"), `module.exports = ${version}`);
  }
  stageRuntime(source, runtime);
  expect(existsSync(join(runtime, "node_modules/a/node_modules/shared"))).toBe(false);
  expect(existsSync(join(runtime, "node_modules/c/node_modules/shared"))).toBe(false);
  const run = spawnSync(process.execPath, ["-e", "console.log(require('a'), require('b'), require('c'))"],
    { cwd: runtime, encoding: "utf8" });
  expect(run.status).toBe(0);
  expect(run.stdout.trim()).toBe("1 2 1");
});

test("缺少当前平台 SQLite 原生模块时打包失败", () => {
  const root = temp(), source = join(root, "source"), runtime = join(root, "runtime");
  stageRuntime(runtimeFixture(), source);
  rmSync(join(source, "node_modules/better-sqlite3-multiple-ciphers/prebuilds", `${process.platform}-${process.arch}.node`));
  expect(() => stageRuntime(source, runtime)).toThrow(/prebuilds/);
}, 30_000);

// 回归（第 2 轮审查）：按文件隔离失败时，.claude/settings.json 的权限已改名为 tacit，.claude.json 却因名字被占用没迁，权限错给了别人的 tacit 服务。
test("同一工具的配置有一份迁移失败时，这个工具的配置都不动，其他工具照常迁移", () => {
  const home = temp(), settings = join(home, ".claude/settings.json"), claude = join(home, ".claude.json");
  const desktop = join(home, "Library/Application Support/Claude/claude_desktop_config.json");
  const entry = (tool: string) => ({ command: "/old/bun", args: ["/old/hub/src/cli.ts", "mcp", "--tool", tool] });
  write(settings, { permissions: { allow: ["mcp__record-anything__search"] }, hooks: { SessionStart: [{ hooks: [{ type: "command", command: "/old/bun /old/hub/src/cli.ts hook session-start --tool claude-code" }] }] } });
  write(claude, { mcpServers: { "record-anything": entry("claude-code"), tacit: { command: "synthetic third party" } } });
  write(desktop, { mcpServers: { tacit: entry("claude-desktop") } });
  const before = [settings, claude].map(path => readFileSync(path, "utf8"));
  const messages: string[] = [];
  expect(relocateInstall("/runtime", "/bun", home, message => messages.push(message))).toEqual([desktop]);
  expect([settings, claude].map(path => readFileSync(path, "utf8"))).toEqual(before);
  expect(messages).toContain("agent_config_migration_failed");
});
