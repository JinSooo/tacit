import { cliText } from "../../packages/i18n/cli.ts";
import type { Lang } from "../../packages/i18n/language.ts";
import { chmodSync, copyFileSync, readdirSync, lstatSync, existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

import { agentBinDirectories } from "./agent-path.ts";
import { windowsCommand } from "./llm/windows-command.ts";
import { decodeWindowsOutput } from "./llm/windows-output.ts";
import { capturedCLIEnv } from "./net/system-proxy.ts";
import { windowsEnvValue } from "./windows-env.ts";
import { commandLink, linkCommand, unlinkCommand } from "./command-link.ts";
import { publishPrivateFile, removeFile, replaceFile, unlinkFile } from "./file-operations.ts";
import { redactString } from "./redact.ts";
import { shellWord, tacitCommand } from "./agent-cli/launcher.ts";
import { tools as mcpTools } from "./agent-cli/mcp.ts";
import { tacitSkill, TACIT_SKILL_MARKER } from "./agent-cli/prompts.ts";
import { configEol, patchJsonConfig, patchWindowsYaml, tomlSections, windowsAgentExecutable,
  windowsAntigravityInstalled, withoutBom } from "./windows-agents.ts";

export const AGENT_TOOLS = ["claude-code", "codex", "claude-desktop", "antigravity", "qwen-code", "kimi-cli", "codebuddy", "qoder", "deepseek-harness"] as const;
/** 在 Claude Code、Codex 里登记的服务名。旧版用 record-anything，连接、断开和升级时一并清理或迁移。 */
export const SERVER = "tacit", LEGACY_SERVER = "record-anything";
export type AgentTool = typeof AGENT_TOOLS[number];
type CliTool = "claude-code" | "codex";
/** Tools that read skills from a folder in the user's home. The others get the same guidance through MCP alone. */
export const SKILL_TOOLS = ["claude-code", "codex", "antigravity"] as const;
type SkillTool = typeof SKILL_TOOLS[number];
/**
 * Tools connected by editing their user-level MCP file directly (2026-12-15). Paths follow each
 * tool's published package source; "last read" in settings confirms the tool actually picked it up.
 */
type FileTool = "qwen-code" | "kimi-cli" | "codebuddy" | "qoder" | "deepseek-harness";
export const FILE_TOOLS: readonly FileTool[] = ["qwen-code", "kimi-cli", "codebuddy", "qoder", "deepseek-harness"];
const isFileTool = (tool: string): tool is FileTool => (FILE_TOOLS as readonly string[]).includes(tool);

/** 失败只带固定类别给日志和诊断（code），界面另给大白话，不显示原文。 */
export class AgentCommandError extends Error {
  override name = "AgentCommandError";
  constructor(message: string, readonly code: "agent_spawn_failed" | "agent_mcp_get_failed" | "agent_mcp_update_failed") { super(message); }
}
export class AgentConfigError extends Error {
  override name = "AgentConfigError";
  constructor(message: string, readonly code: "agent_config_invalid_json" | "agent_config_invalid_schema" | "agent_config_conflict") { super(message); }
}

type Json = Record<string, any>;
export interface InstallEnvironment {
  lang?: Lang;
  home?: string; repo?: string; bun?: string;
  variables?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isFile?: (path: string) => boolean;
  which?: (command: string) => string | null;
  appExists?: (path: string) => boolean;
  run?: (command: string, args: string[], home: string) => { status: number | null; stdout: string; stderr: string };
  print?: (text: string) => void;
}
/** 只解析本应用生成的简单命令，不执行 shell 或展开变量。 */
export function words(s: string): string[] | null {
  const result: string[] = []; let value = "", active = false, mode = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (mode) {
      if (c === mode) mode = "";
      else if (c === "\\" && mode === '"') { if (++i >= s.length) return null; value += s[i]; }
      else value += c;
    } else if (c === "'" || c === '"') { mode = c; active = true; }
    else if (c === "\\") { if (++i >= s.length) return null; value += s[i]; active = true; }
    else if (/\s/.test(c)) { if (active) { result.push(value); value = ""; active = false; } }
    else { if (/[;$`|&<>]/.test(c)) return null; value += c; active = true; }
  }
  if (mode) return null;
  if (active) result.push(value);
  return result;
}
const object = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);

const isWindows = (env: InstallEnvironment) => (env.platform ?? process.platform) === "win32";
const variables = (env: InstallEnvironment) => env.variables ?? process.env;
const userHome = (env: InstallEnvironment) => resolve(env.home ?? (isWindows(env) ? windowsEnvValue(variables(env), "USERPROFILE") : undefined) ?? homedir());

function configOverride(tool: SkillTool, env: InstallEnvironment) {
  const name = tool === "codex" ? "CODEX_HOME" : "CLAUDE_CONFIG_DIR";
  // An explicit home is an isolated account unless the caller also supplies its environment.
  const overrides = env.variables ?? (env.home === undefined ? process.env : {});
  const windows = isWindows(env);
  const read = (vars: NodeJS.ProcessEnv) => windows ? windowsEnvValue(vars, name) : vars[name];
  const direct = read(overrides);
  return (tool === "codex" ? direct ?? read(capturedCLIEnv(overrides, windows)) : direct) || undefined;
}

function agentPath(home: string, env: InstallEnvironment) {
  // Windows fixtures can exercise the installer with a native temporary home on another OS.
  return !posix.isAbsolute(home) && (isWindows(env) || process.platform === "win32") ? win32 : posix;
}

function configHome(tool: CliTool, home: string, env: InstallEnvironment) {
  return agentPath(home, env).resolve(home, configOverride(tool, env) ?? (tool === "codex" ? ".codex" : ".claude"));
}

/** The user-level file where Claude Code or Codex keeps its MCP servers. */
export function cliConfigFile(tool: CliTool, home: string, env: InstallEnvironment) {
  if (tool === "codex") return join(configHome(tool, home, env), "config.toml");
  return join(configOverride(tool, env) ? configHome(tool, home, env) : home, ".claude.json");
}

export function agentSkillPath(tool: SkillTool, home: string, env: InstallEnvironment = {}) {
  const path = agentPath(home, env);
  return path.join(tool === "antigravity" ? path.join(home, ".gemini", "config") : configHome(tool, home, env), "skills", "tacit", "SKILL.md");
}

function desktopConfig(home: string, env: InstallEnvironment): string | null {
  if (!isWindows(env)) return resolve(home, "Library/Application Support/Claude/claude_desktop_config.json");
  const roaming = windowsEnvValue(variables(env), "APPDATA");
  return roaming ? join(roaming, "Claude", "claude_desktop_config.json") : null;
}
export const antigravityConfig = ".gemini/config/mcp_config.json";
export const antigravityHooks = ".gemini/config/hooks.json";

function appInstalled(app: string, home: string, env: InstallEnvironment): boolean {
  const exists = env.appExists ?? existsSync;
  return exists(`/Applications/${app}.app`) || exists(resolve(home, `Applications/${app}.app`));
}
function findAgentExecutable(command: string, home: string, env: InstallEnvironment): string | null {
  if (env.which) return env.which(command);
  if (isWindows(env)) return windowsAgentExecutable(command, home, variables(env), env.isFile);
  const path = variables(env).PATH;
  return Bun.which(command, { PATH: path }) ?? Bun.which(command, { PATH: agentBinDirectories(home).join(":") });
}

function desktopInstalled(home: string, env: InstallEnvironment): boolean {
  if (!isWindows(env)) return appInstalled("Claude", home, env);
  const config = desktopConfig(home, env);
  return !!config && (env.appExists ?? (path => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true))(dirname(config));
}
const antigravityInstalled = (home: string, env: InstallEnvironment) =>
  !!findAgentExecutable("agy", home, env) || (isWindows(env)
    ? windowsAntigravityInstalled(home, variables(env), env.isFile ?? env.appExists)
    : appInstalled("Antigravity", home, env));

const envDirectory = (env: InstallEnvironment, name: string) => (isWindows(env) ? windowsEnvValue(variables(env), name) : variables(env)[name])?.trim() || undefined;
const toolHome = (home: string, env: InstallEnvironment, name: string, fallback: string) => resolve(home, envDirectory(env, name) ?? fallback);
const QODER_BRANDS = [{ command: "qodercli", dir: ".qoder" }, { command: "qoderclicn", dir: ".qoder-cn" }] as const;

/**
 * The user-level config files Tacit edits for a tool. `all` (disconnect) also returns files the tool
 * would not read right now, so a stale entry is still removed.
 */
export function fileToolTargets(tool: FileTool, home: string, env: InstallEnvironment, all = false): { file: string; yaml: boolean }[] {
  const json = (file: string) => ({ file, yaml: false });
  switch (tool) {
    case "qwen-code": return [json(join(toolHome(home, env, "QWEN_HOME", ".qwen"), "settings.json"))];
    case "kimi-cli": return [json(join(toolHome(home, env, "KIMI_CODE_HOME", ".kimi-code"), "mcp.json"))];
    case "codebuddy": {
      // CodeBuddy reads and writes the first user-level file that exists, else creates .mcp.json.
      const base = toolHome(home, env, "CODEBUDDY_CONFIG_DIR", ".codebuddy");
      const files = [join(base, ".mcp.json"), join(base, "mcp.json"), ...(envDirectory(env, "CODEBUDDY_CONFIG_DIR") ? [] : [resolve(home, ".codebuddy.json")])];
      if (all) return files.filter(file => existsSync(file)).map(json);
      return [json(files.find(file => existsSync(file)) ?? files[0]!)];
    }
    case "qoder": return QODER_BRANDS
      .filter(brand => findAgentExecutable(brand.command, home, env) || all && existsSync(resolve(home, brand.dir, "settings.json")))
      .map(brand => json(resolve(home, brand.dir, "settings.json")));
    case "deepseek-harness": return [{ file: join(toolHome(home, env, "DSH_HOME", ".dsh"), "cordis.patch.yml"), yaml: true }];
  }
}

function fileToolInstalled(tool: FileTool, home: string, env: InstallEnvironment): boolean {
  const has = (command: string) => !!findAgentExecutable(command, home, env);
  switch (tool) {
    case "qwen-code": return has("qwen");
    // The archived Kimi CLI also installs `kimi` but reads ~/.kimi; only Kimi Code creates this data root.
    case "kimi-cli": return (env.appExists ?? existsSync)(toolHome(home, env, "KIMI_CODE_HOME", ".kimi-code"));
    case "codebuddy": return has("codebuddy") || has("cbc");
    case "qoder": return QODER_BRANDS.some(brand => has(brand.command));
    case "deepseek-harness": return has("dsh");
  }
}

/**
 * AI tools start this process inside whatever project is open, where Bun would first run the code that project's
 * bunfig.toml preloads and load its .env. Every connection turns both off (2026-12-17).
 */
const startOptions = (windows: boolean) => [windows ? "--config=NUL" : "--config=/dev/null", "--no-env-file"];
export const mcpEntry = (cli: string, bun: string, tool: string, windows = false) =>
  ({ command: bun, args: [...startOptions(windows), cli, "mcp", "--tool", tool] });
/** Whether an entry Tacit owns already starts exactly like a new connection would. */
export const startsLike = (entry: Json, next: ReturnType<typeof mcpEntry>) =>
  entry.command === next.command && entry.args.join("\n") === next.args.join("\n");

function agentRuntime(env: InstallEnvironment) {
  const resolvePath = isWindows(env) ? win32.resolve : env.platform ? posix.resolve : resolve;
  const runtime = env.repo ?? fileURLToPath(new URL("../../", import.meta.url));
  const repo = resolvePath(runtime);
  return { bun: resolvePath(env.bun ?? process.execPath), cli: resolvePath(repo, "hub/src/cli.ts"),
    command: isWindows(env) ? tacitCommand(runtime, "win32", env.isFile) : tacitCommand(repo) };
}

export function otherMcpConfig(env: InstallEnvironment = {}) {
  const { cli, bun } = agentRuntime(env);
  return mcpEntry(cli, bun, "mcp", isWindows(env));
}

const isTacitCLIPath = (file: string, windows: boolean) => windows
  ? /[\\/]hub[\\/]src[\\/]cli\.ts$/i.test(file) : file.endsWith("/hub/src/cli.ts");

export function ownsMcpEntry(value: unknown, tool: string, windows = process.platform === "win32"): value is Json {
  if (!object(value) || typeof value.command !== "string" || !Array.isArray(value.args)) return false;
  const file = value.args.at(-4);
  if (typeof file !== "string" || !isTacitCLIPath(file, windows)) return false;
  // Connections written before 2026-12-17 have no start options. They are still ours to update or remove.
  const { args } = mcpEntry(file, value.command, tool, windows);
  return [args, args.slice(-4)].some(known => known.join("\n") === value.args.join("\n"));
}

/** 认出旧版写入的会话开始钩子（2026-11-27 起不再写入，连接、断开和升级时删掉）。 */
export function sessionStartCommandPaths(command: unknown, tool: string): string[] | null {
  const tokens = typeof command === "string" ? words(command) : null;
  return tokens?.length === 6 && tokens[1]?.endsWith("/hub/src/cli.ts")
    && tokens.slice(2).join("\n") === `hook\nsession-start\n--tool\n${tool}` ? tokens : null;
}

/** Recognize a retired Tacit hook across install, uninstall and upgrade. */
export function isLegacySessionStartHook(hook: unknown, windows: boolean): boolean {
  if (!object(hook) || typeof hook.command !== "string") return false;
  if (windows) {
    const match = /^\s*(?:"[^"]+"|'[^']+'|[^\s"';&|<>]+)\s+(?:"([^"]+)"|'([^']+)'|([^\s"';&|<>]+))\s+hook\s+session-start(?:\s|$)/.exec(hook.command);
    if (match && isTacitCLIPath((match[1] ?? match[2] ?? match[3])!, true)) return true;
  }
  const tokens = words(hook.command);
  return !!tokens && !!tokens[1]?.endsWith("/hub/src/cli.ts") && tokens[2] === "hook" && tokens[3] === "session-start";
}

function jsonFile(file: string, lang: Lang, windows = false) {
  const existed = existsSync(file), before = existed ? readFileSync(file, "utf8") : "";
  let data: unknown;
  try { data = existed ? JSON.parse(windows ? withoutBom(before) : before) : {}; }
  catch { throw new AgentConfigError(cliText(`${file} 不是合法 JSON，未写入配置`, `${file} contains invalid JSON. The configuration was not saved.`, lang), "agent_config_invalid_json"); }
  if (!object(data)) throw new AgentConfigError(cliText(`${file} 的配置结构无效，未写入配置`, `The configuration in ${file} has an invalid structure and was not saved.`, lang), "agent_config_invalid_schema");
  return { file, existed, before, data };
}

function mcpFile(file: string, tool: Exclude<AgentTool, CliTool>, install: boolean, cli: string, bun: string, lang: Lang, windows = false) {
  const { data, ...plan } = jsonFile(file, lang, windows);
  if (data.mcpServers !== undefined && !object(data.mcpServers)) throw new AgentConfigError(cliText(`${file} 的 mcpServers 结构无效，未写入配置`, `The mcpServers section in ${file} is invalid. The configuration was not saved.`, lang), "agent_config_invalid_schema");
  const original = windows ? structuredClone(data) : data;
  const current = data.mcpServers?.[SERVER];
  if (Object.hasOwn(data.mcpServers ?? {}, SERVER) && !ownsMcpEntry(current, tool, windows)) {
    const name = LABELS[tool];
    throw new AgentConfigError(cliText(`${name} 中的 ${SERVER} 名称已被其他配置占用，请先在 ${name} 中检查该配置`, `Another ${name} connection already uses the name ${SERVER}. Check that connection first.`, lang), "agent_config_conflict");
  }
  const legacy = ownsMcpEntry(data.mcpServers?.[LEGACY_SERVER], tool, windows);
  if (!install && current === undefined && !legacy) return { ...plan, after: plan.before };
  if (legacy) delete data.mcpServers[LEGACY_SERVER];
  if (install) {
    // Keep the user's own settings on our entry (approval, deferred loading, timeouts) except Claude Desktop's.
    const entry: Json = tool !== "claude-desktop"
      ? { ...(ownsMcpEntry(current, tool, windows) ? current : {}), ...mcpEntry(cli, bun, tool, windows) }
      : mcpEntry(cli, bun, tool, windows);
    if (entry.disabled === true) delete entry.disabled;
    if (entry.enabled === false) delete entry.enabled;
    if (!legacy && JSON.stringify(current) === JSON.stringify(entry)) return { ...plan, after: plan.before };
    data.mcpServers ??= {};
    data.mcpServers[SERVER] = entry;
  } else {
    delete data.mcpServers[SERVER];
    if (!Object.keys(data.mcpServers).length) delete data.mcpServers;
  }
  return { ...plan, after: windows ? patchJsonConfig(plan.before, original, data) : JSON.stringify(data, null, 2) + "\n" };
}

/** DeepSeek Harness merges `$DSH_HOME/cordis.patch.yml` over every profile; Tacit owns one marked insert there. */
const DSH_BEGIN = "# >>> tacit: managed by Tacit, edits inside these markers are replaced", DSH_END = "# <<< tacit";
const DSH_MCP_PLUGIN = "@deepseek-ai/dsh-mcp-client";
const dshEntries = (data: unknown): Json[] => Array.isArray(data)
  ? data.flatMap(patch => object(patch) && Array.isArray(patch.insert) ? patch.insert.filter((entry: unknown): entry is Json => object(entry) && entry.id === SERVER) : [])
  : [];

const dshStartsLike = (entry: Json, next: ReturnType<typeof mcpEntry>) =>
  object(entry.config) && Array.isArray(entry.config.args) && startsLike(entry.config, next);

function dshFile(file: string, install: boolean, cli: string, bun: string, lang: Lang, windows = false) {
  const existed = existsSync(file), before = existed ? readFileSync(file, "utf8") : "";
  const invalid = () => new AgentConfigError(cliText(`${file} 的配置结构无效，未写入配置`, `The configuration in ${file} has an invalid structure and was not saved.`, lang), "agent_config_invalid_schema");
  const lines = before.split("\n");
  const start = lines.findIndex(line => withoutBom(line).trim() === DSH_BEGIN);
  const end = start === -1 ? -1 : lines.findIndex((line, index) => index > start && line.trim() === DSH_END);
  if (start !== -1 && end === -1) throw invalid();
  const rest = start === -1 ? before : windows ? patchWindowsYaml(before, DSH_BEGIN, DSH_END)
    : [...lines.slice(0, start), ...lines.slice(end + 1)].join("\n");
  let data: unknown;
  try { data = Bun.YAML.parse(withoutBom(rest)); }
  catch { throw new AgentConfigError(cliText(`${file} 不是合法 YAML，未写入配置`, `${file} contains invalid YAML. The configuration was not saved.`, lang), "agent_config_invalid_json"); }
  if (data != null && !Array.isArray(data)) throw invalid();
  if (dshEntries(data).length) throw new AgentConfigError(cliText(`DeepSeek Harness 中的 ${SERVER} 名称已被其他配置占用，请先检查 ${file}`, `Another DeepSeek Harness entry already uses the name ${SERVER}. Check ${file} first.`, lang), "agent_config_conflict");
  if (!install) return { file, existed, before, after: rest };
  const base = Array.isArray(data) && !data.length
    ? (windows ? rest.replace(/^(\uFEFF?[ \t]*|[ \t]*)\[\](?=[ \t]*(?:#|\r?$))/m, "$1")
      : rest.replace(/^\s*\[\]\s*$/m, "")) : rest;
  const quoted = (value: string) => JSON.stringify(value);
  const { command, args } = mcpEntry(cli, bun, "deepseek-harness", windows);
  const block = [DSH_BEGIN, "- insert:", `    - id: ${SERVER}`, `      name: ${quoted(DSH_MCP_PLUGIN)}`, "      config:",
    `        serverName: ${SERVER}`, "        transport: stdio", `        command: ${quoted(command)}`,
    `        args: [${args.map(quoted).join(", ")}]`, DSH_END];
  // An existing block keeps its place: later patches in the file may refer to it.
  const after = windows ? patchWindowsYaml(start === -1 ? base : before, DSH_BEGIN, DSH_END, block.join("\n") + "\n")
    : start === -1 ? (base.trim() ? base.replace(/\n*$/, "\n") : "") + block.join("\n") + "\n"
    : [...lines.slice(0, start), ...block, ...lines.slice(end + 1)].join("\n");
  if (dshEntries(Bun.YAML.parse(withoutBom(after))).length !== 1) throw invalid();
  return { file, existed, before, after };
}

/** The file after an upgrade. Nothing changes when Tacit is not connected here or the user turned it off. */
export function upgradeDshFile(file: string, before: string, cli: string, bun: string, windows = false): string {
  const entry = dshEntries(Bun.YAML.parse(withoutBom(before)))[0];
  if (!entry || entry.disabled === true || dshStartsLike(entry, mcpEntry(cli, bun, "deepseek-harness", windows))) return before;
  return dshFile(file, true, cli, bun, "zh", windows).after;
}

function dshState(file: string, cli: string, bun: string, windows: boolean) {
  try {
    const entries = dshEntries(Bun.YAML.parse(withoutBom(readFileSync(file, "utf8"))));
    const entry = entries[0];
    const connected = entries.length === 1 && entry?.name === DSH_MCP_PLUGIN && entry.disabled !== true
      && dshStartsLike(entry, mcpEntry(cli, bun, "deepseek-harness", windows));
    return { connected, configured: entries.length > 0 };
  } catch (error) { return { connected: false, configured: (error as NodeJS.ErrnoException).code !== "ENOENT" }; }
}

function jsonState(file: string, tool: AgentTool, cli: string, bun: string, windows: boolean) {
  try {
    const data = JSON.parse(withoutBom(readFileSync(file, "utf8")));
    const entry = data?.mcpServers?.[SERVER];
    const connected = ownsMcpEntry(entry, tool, windows) && startsLike(entry, mcpEntry(cli, bun, tool, windows)) && entry.disabled !== true && entry.enabled !== false;
    return { connected, configured: Object.hasOwn(data?.mcpServers ?? {}, SERVER) || ownsMcpEntry(data?.mcpServers?.[LEGACY_SERVER], tool, windows) };
  } catch (error) { return { connected: false, configured: (error as NodeJS.ErrnoException).code !== "ENOENT" }; }
}

function planFileTool(tool: FileTool, install: boolean, home: string, env: InstallEnvironment, cli: string, bun: string, lang: Lang) {
  return fileToolTargets(tool, home, env, !install).map(target => target.yaml
    ? dshFile(target.file, install, cli, bun, lang, isWindows(env)) : mcpFile(target.file, tool, install, cli, bun, lang, isWindows(env)));
}

function antigravityHookFile(file: string, lang: Lang, windows = false) {
  const { data, ...plan } = jsonFile(file, lang, windows);
  const original = windows ? structuredClone(data) : data;
  const group = data[SERVER];
  const ours = (hook: unknown) => windows ? isLegacySessionStartHook(hook, true) : object(hook) && sessionStartCommandPaths(hook.command, "antigravity") !== null;
  // 同名但不是本应用写的钩子组不归我们管，原样留着。
  if (!object(group) || !Array.isArray(group.SessionStart) || !group.SessionStart.some(ours)) return { ...plan, after: plan.before };
  const before = group.SessionStart;
  const next = before.filter((hook: unknown) => !ours(hook));
  if (JSON.stringify(before) === JSON.stringify(next)) return { ...plan, after: plan.before };
  if (next.length) data[SERVER] = { ...group, SessionStart: next };
  else {
    delete group.SessionStart;
    if (!Object.keys(group).some(key => key !== "enabled")) delete data[SERVER];
  }
  return { ...plan, after: windows ? patchJsonConfig(plan.before, original, data) : JSON.stringify(data, null, 2) + "\n" };
}

// 预览只展示 Tacit 管理的字段，其他服务器与钩子可能含凭据。
function antigravityDiff(plan: ReturnType<typeof antigravityHookFile>, isHook: boolean, windows = false) {
  const selection = (text: string) => {
    const data = text ? JSON.parse(withoutBom(text)) : {};
    if (isHook) {
      const hooks = (data[SERVER]?.SessionStart ?? []).flatMap((hook: Json) => {
        const command = sessionStartCommandPaths(hook?.command, "antigravity");
        return command ? [{ type: hook.type, command: hook.command, timeout: hook.timeout }] : [];
      });
      return hooks.length ? JSON.stringify({ [SERVER]: { SessionStart: hooks } }, null, 2) : "";
    }
    const servers = Object.fromEntries([SERVER, LEGACY_SERVER].flatMap(name => {
      const entry = data.mcpServers?.[name];
      return ownsMcpEntry(entry, "antigravity", windows) ? [[name, { command: entry.command, args: entry.args }]] : [];
    }));
    return Object.keys(servers).length ? JSON.stringify({ mcpServers: servers }, null, 2) : "";
  };
  return redactString(diff(plan.file, selection(plan.before), selection(plan.after), plan.existed)).text;
}

// 用一整个 hunk 展示原文和目标，预览本身不创建临时文件。
function diff(file: string, before: string, after: string, existed: boolean, deleting = false) {
  const lines = (text: string) => text ? text.replace(/\n$/, "").split("\n") : [];
  const a = lines(before), b = lines(after);
  return [`--- ${existed ? file : "/dev/null"}`, `+++ ${deleting ? "/dev/null" : file}`, `@@ -${a.length ? 1 : 0},${a.length} +${b.length ? 1 : 0},${b.length} @@`,
    ...a.map(line => `-${line}`), ...(before && !before.endsWith("\n") ? ["\\ No newline at end of file"] : []), ...b.map(line => `+${line}`)].join("\n");
}
/** 删掉旧版写入的会话开始钩子，其他钩子原样保留；没有时不改、不建文件。 */
function hookFile(file: string, lang: Lang = "zh", windows = false) {
  const existed = existsSync(file), before = existed ? readFileSync(file, "utf8") : "";
  let data: Json;
  try { data = existed ? JSON.parse(windows ? withoutBom(before) : before) : {}; } catch { throw new AgentConfigError(cliText("配置文件不是合法 JSON，未写入配置。", "The configuration contains invalid JSON and was not saved.", lang), "agent_config_invalid_json"); }
  if (!object(data) || data.hooks !== undefined && !object(data.hooks) || data.hooks?.SessionStart !== undefined && !Array.isArray(data.hooks.SessionStart)) throw new AgentConfigError(cliText("配置文件结构无效，未写入配置。", "The configuration has an invalid structure and was not saved.", lang), "agent_config_invalid_schema");
  const original = windows ? structuredClone(data) : data;
  const ours = (hook: unknown) => isLegacySessionStartHook(hook, windows);
  if (!(data.hooks?.SessionStart ?? []).some((row: any) => object(row) && Array.isArray(row.hooks) && row.hooks.some(ours))) return { file, existed, before, after: before };
  const rows: any[] = [];
  for (const row of data.hooks.SessionStart) {
    if (!object(row) || !Array.isArray(row.hooks) || !row.hooks.some(ours)) { rows.push(row); continue; }
    const remaining = row.hooks.filter((hook: any) => !ours(hook));
    if (remaining.length) rows.push({ ...row, hooks: remaining });
  }
  if (rows.length) data.hooks.SessionStart = rows;
  else { delete data.hooks.SessionStart; if (!Object.keys(data.hooks).length) delete data.hooks; }
  return { file, existed, before, after: windows ? patchJsonConfig(before, original, data) : JSON.stringify(data, null, 2) + "\n" };
}
/** 每个配置只留最近一份；只清理本应用命名的普通文件。 */
export function pruneConnectionBackups(file: string): number {
  const prefix = `${basename(file)}.ra-backup-`;
  const backups = readdirSync(dirname(file)).filter(name => name.startsWith(prefix) && /^\d+-[0-9a-f-]+$/.test(name.slice(prefix.length)))
    .map(name => ({ name, path: resolve(dirname(file), name) }))
    .filter(item => lstatSync(item.path).isFile()).sort((a, b) => b.name.localeCompare(a.name));
  for (const item of backups) chmodSync(item.path, 0o600);
  for (const item of backups.slice(1)) unlinkFile(item.path);
  return Math.max(0, backups.length - 1);
}
function backupConnection(file: string, backupBase = file) {
  const prefix = `${basename(backupBase)}.ra-backup-`;
  const previous = readdirSync(dirname(backupBase)).filter(n => n.startsWith(prefix)).map(n => Number(n.slice(prefix.length).split("-")[0])).filter(Number.isFinite);
  const stamp = Math.max(Date.now(), ...previous.map(n => n + 1));
  const backup = `${backupBase}.ra-backup-${stamp}-${crypto.randomUUID()}`;
  copyFileSync(file, backup); chmodSync(backup, 0o600);
}
export function saveConnectionPlan(plan: ReturnType<typeof hookFile>, { backupBase = plan.file, deleting = false, exclusive = false } = {}) {
  if (deleting) {
    backupConnection(plan.file, backupBase);
    unlinkFile(plan.file);
    pruneConnectionBackups(backupBase);
    return true;
  }
  const mode = plan.existed ? statSync(plan.file).mode & 0o7777 : 0o600;
  if (plan.existed) backupConnection(plan.file, backupBase);
  mkdirSync(dirname(plan.file), { recursive: true });
  if (exclusive && !plan.existed) return publishPrivateFile(plan.file, plan.after);
  // Someone may keep this file elsewhere and link to it. Write there, as Codex and Claude Code do, and keep the link.
  const target = plan.existed && lstatSync(plan.file).isSymbolicLink() ? realpathSync(plan.file) : plan.file;
  const temp = `${target}.ra-tmp-${crypto.randomUUID()}`;
  try {
    writeFileSync(temp, plan.after, { mode, flag: "wx" });
    chmodSync(temp, mode);
    replaceFile(temp, target);
    pruneConnectionBackups(backupBase);
  } finally { removeFile(temp, { force: true }); }
  return true;
}

const skillDirMarker = "<!-- Tacit created the skill directory -->";
const skillsDirMarker = "<!-- Tacit created the skills directory -->";

function planSkill(file: string, installing: boolean, command: string | null) {
  const skillDir = dirname(file), skillsDir = dirname(skillDir);
  const parent = lstatSync(skillsDir, { throwIfNoEntry: false });
  if (parent && !statSync(skillsDir, { throwIfNoEntry: false })?.isDirectory()) return { blocked: true } as const;
  const directory = lstatSync(skillDir, { throwIfNoEntry: false });
  if (directory && !directory.isDirectory()) return { blocked: true } as const;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) return { blocked: true } as const;
  const existed = !!stat, before = existed ? readFileSync(file, "utf8") : "";
  const lines = before.split(/\r?\n/);
  if (existed && !lines.includes(TACIT_SKILL_MARKER)) return { blocked: true } as const;
  const ownedSkillDir = !directory || lines.includes(skillDirMarker);
  const ownedSkillsDir = !parent || parent.isDirectory() && lines.includes(skillsDirMarker);
  const ownership = [...(ownedSkillDir ? [skillDirMarker] : []), ...(ownedSkillsDir ? [skillsDirMarker] : [])];
  const after = installing ? tacitSkill(ownership, command) : "";
  const directories = [...(ownedSkillDir ? [skillDir] : []), ...(ownedSkillsDir ? [skillsDir] : [])];
  return { blocked: false, file, existed, before, after, directories } as const;
}

function saveSkill(plan: Extract<ReturnType<typeof planSkill>, { blocked: false }>, installing: boolean) {
  // Keep backups outside of the skills tree so they are not discoverable skills and the empty directories can be removed.
  const backupBase = join(dirname(dirname(dirname(plan.file))), ".tacit-skill");
  if (!saveConnectionPlan(plan, { backupBase, deleting: !installing, exclusive: true })) return false;
  if (!installing) for (const directory of plan.directories) {
    try { rmdirSync(directory); }
    catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  return true;
}

/** Brings an installed skill up to date. One the user deleted stays gone, unless `install` says this tool never had one. */
export function refreshAgentSkill(tool: SkillTool, home: string, env: InstallEnvironment, install = false) {
  const plan = planSkill(agentSkillPath(tool, home, env), true, agentRuntime(env).command);
  if (plan.blocked || !plan.existed && !install || plan.before === plan.after) return;
  if (saveSkill(plan, true)) return plan.file;
}

const skillConflictNote = (lang: Lang) => cliText("同名技能已存在，已跳过。", "A skill named tacit already exists. Skipped installing the Tacit skill.", lang);

// 配置可能包含其他服务的凭据，预览仅展示实际变动的行。
function approvalDiff(plan: ReturnType<typeof codexApprovals>) {
  const before = plan.before.split("\n"), after = plan.after.split("\n");
  let first = 0, tail = 0;
  while (first < Math.min(before.length, after.length) && before[first] === after[first]) first++;
  while (tail < Math.min(before.length, after.length) - first && before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
  return redactString([`--- ${plan.existed ? plan.file : "/dev/null"}`, `+++ ${plan.file}`,
    `@@ -${first + 1},${before.length - first - tail} +${first + 1},${after.length - first - tail} @@`,
    ...before.slice(first, before.length - tail).map(line => `-${line}`), ...after.slice(first, after.length - tail).map(line => `+${line}`)].join("\n")).text;
}

// 只定位普通 TOML 表；解析表头以兼容引号和空白，不重排其余文本。
/** `only` 限定只补这些工具的规则（升级时只补新加的工具，不把用户删掉的规则加回来）。 */
export function codexApprovals(file: string, install: boolean, preserved: string[] = [], server: string = SERVER, text?: string, only?: string[]) {
  const existed = text !== undefined || existsSync(file), before = text ?? (existed ? readFileSync(file, "utf8") : "");
  const data = Bun.TOML.parse(withoutBom(before)) as Json;
  const target = data.mcp_servers?.[server]?.tools ?? {};
  const names = new Set(mcpTools.map(tool => tool.name));
  const sections = tomlSections(before);
  const ours = (keys: string[]) => keys.length === 4 && keys[0] === "mcp_servers" && keys[1] === server && keys[2] === "tools" && names.has(keys[3]!);
  let after = before;
  if (install) {
    const missing = mcpTools.filter(tool => !Object.hasOwn(target, tool.name) && (!only || only.includes(tool.name)));
    const additions = missing.map(tool => preserved.find(text => {
      const parsed = Bun.TOML.parse(text) as Json;
      const tools = parsed.mcp_servers?.[server]?.tools ?? parsed.mcp_servers?.[LEGACY_SERVER]?.tools ?? {};
      return Object.hasOwn(tools, tool.name);
    // 只读工具默认免确认；写入工具（history_append）每次都要用户在 Codex 里确认。旧服务名下的用户规则改到新名下沿用。
    })?.replace(new RegExp(`^(\\s*\\[\\s*mcp_servers\\s*\\.\\s*)(?:"${LEGACY_SERVER}"|${LEGACY_SERVER})(?=\\s*\\.)`, "m"), `$1${server}`)
      ?? `[mcp_servers.${server}.tools.${tool.name}]\napproval_mode = "${tool.annotations.readOnlyHint ? "approve" : "prompt"}"\n`).join("\n");
    if (additions) {
      const parent = sections.find(section => section.path.join(".") === `mcp_servers.${server}`);
      const at = parent?.end ?? before.length;
      const eol = configEol(before);
      const prefix = at && before[at - 1] !== "\n" && before.slice(0, at) !== "\uFEFF" ? eol : "";
      after = before.slice(0, at) + prefix + eol + additions.replace(/\r?\n/g, eol) + eol + before.slice(at);
    }
  } else {
    for (const section of sections.filter(section => ours(section.path)).reverse()) after = after.slice(0, section.start) + after.slice(section.end);
  }
  Bun.TOML.parse(withoutBom(after));
  return { file, existed, before, after, preserved: sections.filter(section => ours(section.path)).map(section => before.slice(section.start, section.end)) };
}

export function runAgents(argv: string[], env: InstallEnvironment = {}, registerIdentity?: () => Promise<unknown>) {
  const lang = env.lang ?? "zh";
  const t = (zh: string, en: string) => cliText(zh, en, lang);
  const [action, ...flags] = argv;
  const usage = `agents <install|uninstall> [--tool ${AGENT_TOOLS.join("|")}] [--yes]`;
  if (action !== "install" && action !== "uninstall") throw new Error(t(`用法：${usage}`, `Usage: ${usage}`));
  let selected: AgentTool | undefined, yes = false;
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === "--yes") yes = true;
    else if (flags[i] === "--tool" && !selected && AGENT_TOOLS.includes(flags[i + 1] as AgentTool)) selected = flags[++i] as AgentTool;
    else throw new Error(t("agents 参数无效", "Invalid agents arguments"));
  }
  const home = userHome(env);
  const windows = isWindows(env);
  const desktopFile = desktopConfig(home, env);
  const { bun, cli, command: shellCommand } = agentRuntime(env);
  const print = env.print ?? console.log;
  const run: NonNullable<InstallEnvironment["run"]> = env.run ?? ((command, args, home) => {
    if (windows) {
      const childEnv = Object.fromEntries(Object.entries(variables(env)).filter(([key]) => !/^(codex_home|claude_config_dir|userprofile)$/i.test(key)));
      Object.assign(childEnv, { USERPROFILE: home, CODEX_HOME: configHome("codex", home, env) });
      if (configOverride("claude-code", env)) childEnv.CLAUDE_CONFIG_DIR = configHome("claude-code", home, env);
      const invocation = windowsCommand(command, args, childEnv);
      const result = spawnSync(invocation.command, invocation.args, { env: childEnv, timeout: 30000,
        windowsHide: true, windowsVerbatimArguments: invocation.windowsVerbatimArguments });
      if (result.error) throw result.error;
      return { status: result.status, stdout: decodeWindowsOutput(result.stdout, childEnv),
        stderr: decodeWindowsOutput(result.stderr, childEnv) };
    }
    const childEnv = { ...variables(env), HOME: home, CODEX_HOME: configHome("codex", home, env) };
    // Claude uses ~/.claude.json when the override is absent on the real account.
    if (configOverride("claude-code", env) || home !== resolve(homedir())) Object.assign(childEnv, { CLAUDE_CONFIG_DIR: configHome("claude-code", home, env) });
    return spawnSync(command, args, { encoding: "utf8", env: childEnv, timeout: 30000 });
  });
  const tools: AgentTool[] = selected ? [selected] : ["claude-code", "codex"];
  if (!selected && action === "uninstall" && desktopFile && existsSync(desktopFile)) tools.push("claude-desktop");
  if (windows && tools.includes("claude-desktop") && !desktopFile) throw new Error(t("找不到 Windows 的 APPDATA，无法连接 Claude Desktop。", "Windows APPDATA is unavailable. Claude Desktop cannot be connected."));
  if (action === "install" && tools.includes("claude-desktop") && !desktopInstalled(home, env)) {
    throw new Error(t(`这台 ${windows ? "Windows 电脑" : "Mac "}上没找到 Claude Desktop，安装后再连接。`,
      `Claude Desktop was not found on this ${windows ? "Windows PC" : "Mac"}. Install it before connecting.`));
  }
  if (!selected && action === "uninstall" && [antigravityConfig, antigravityHooks].some(file => existsSync(resolve(home, file)))) tools.push("antigravity");
  if (action === "install" && tools.includes("antigravity") && !antigravityInstalled(home, env)) throw new Error(t("这台电脑上没找到 Antigravity，安装后再连接。", "Antigravity was not found on this computer. Install it before connecting."));
  // 先预检配置；显式断开 Antigravity 时两份文件都必须能安全更新。
  const desktopPlan = tools.includes("claude-desktop") && desktopFile ? mcpFile(desktopFile, "claude-desktop", action === "install", cli, bun, lang, windows) : undefined;
  const planAntigravity = () => [
    mcpFile(resolve(home, antigravityConfig), "antigravity", action === "install", cli, bun, lang, windows),
    antigravityHookFile(resolve(home, antigravityHooks), lang, windows),
  ];
  let antigravityPlans: ReturnType<typeof planAntigravity> = [];
  if (tools.includes("antigravity")) {
    if (selected) antigravityPlans = planAntigravity();
    else {
      try {
        const plans = planAntigravity();
        if (plans.some(plan => plan.before !== plan.after)) antigravityPlans = plans;
        else print(t("跳过 Antigravity：没有 Tacit 的连接配置。", "Skipping Antigravity. No Tacit connection was found."));
      } catch {
        print(t("跳过 Antigravity：无法安全清理连接配置。", "Skipping Antigravity. Its connection settings could not be safely cleaned up."));
      }
    }
  }
  let filePlans: ReturnType<typeof planFileTool> = [];
  if (selected && isFileTool(selected)) {
    if (action === "install" && !fileToolInstalled(selected, home, env)) throw new Error(t(`这台电脑上没找到 ${LABELS[selected]}，安装后再连接。`, `${LABELS[selected]} was not found on this computer. Install it before connecting.`));
    filePlans = planFileTool(selected, action === "install", home, env, cli, bun, lang);
  } else if (!selected && action === "uninstall") {
    for (const tool of FILE_TOOLS) {
      try {
        const plans = planFileTool(tool, false, home, env, cli, bun, lang);
        filePlans.push(...plans.filter(plan => plan.before !== plan.after));
      } catch {
        print(t(`跳过 ${LABELS[tool]}：无法安全清理连接配置。`, `Skipping ${LABELS[tool]}. Its connection settings could not be safely cleaned up.`));
      }
    }
  }
  const cliTools = tools.filter(tool => tool === "claude-code" || tool === "codex");
  // 连接和断开都清掉旧版的会话开始钩子：上下文改由 AI 调用 MCP 的 project 自己查（2026-11-27）。
  const plans = cliTools.map(tool => hookFile(resolve(home, tool === "codex" ? ".codex/hooks.json" : ".claude/settings.json"), lang, windows));
  const commands = cliTools.map(tool => ({ tool, command: findAgentExecutable(tool === "codex" ? "codex" : "claude", home, env) }));
  const installing = action === "install";
  const skillTools: SkillTool[] = [...commands.filter(({ command }) => !installing || command).map(({ tool }) => tool),
    ...(selected === "antigravity" || !selected && !installing ? ["antigravity" as const] : [])];
  const skillPaths = new Set(skillTools.map(tool => agentSkillPath(tool, home, env)));
  const skillPlans = [...skillPaths].map(file => ({ file, plan: planSkill(file, installing, shellCommand) }));
  const codexFile = cliConfigFile("codex", home, env);
  // 提前校验 TOML，避免改完 MCP 后才发现原配置损坏。
  const approvalPlan = tools.includes("codex") ? codexApprovals(codexFile, action === "install") : undefined;
  const legacyApprovals = tools.includes("codex") ? codexApprovals(codexFile, false, [], LEGACY_SERVER).preserved : [];
  print(yes ? t("将执行以下改动：", "The following changes will be applied:") : t("预览（未写入；加 --yes 执行）：", "Preview. Add --yes to apply these changes."));
  for (const plan of plans) {
    if (plan.before !== plan.after) print(diff(plan.file, plan.before, plan.after, plan.existed));
    else print(t(`${plan.file}：无需改动`, `${plan.file}: No changes needed`));
  }
  const skillConflict = skillConflictNote(lang);
  for (const { file, plan } of skillPlans) {
    if (plan.blocked) {
      if (installing) print(`${file}: ${skillConflict}`);
    } else if (plan.before !== plan.after) {
      print(redactString(diff(file, plan.before, plan.after, plan.existed, !installing)).text);
    }
  }
  // Desktop 配置含其他连接器及用户偏好，预览不输出原文或凭据。
  if (desktopPlan) {
    const unchanged = desktopPlan.before === desktopPlan.after;
    const zh = unchanged ? "无需改动" : `${action === "install" ? "登记" : "移除"} Tacit 查询服务（保留其他配置）`;
    const en = unchanged ? "No changes needed" : `${action === "install" ? "Connect" : "Disconnect"} Tacit, keeping other settings`;
    print(t(`${desktopPlan.file}：${zh}`, `${desktopPlan.file}: ${en}`));
  }
  for (const [index, plan] of antigravityPlans.entries()) {
    print(plan.before === plan.after ? t(`${plan.file}：无需改动`, `${plan.file}: No changes needed`) : antigravityDiff(plan, index === 1, windows));
  }
  // These files can hold other servers' keys and model credentials, so the preview names the change only.
  for (const plan of filePlans) {
    const unchanged = plan.before === plan.after;
    const zh = unchanged ? "无需改动" : `${action === "install" ? "登记" : "移除"} Tacit 查询服务（保留其他配置）`;
    const en = unchanged ? "No changes needed" : `${action === "install" ? "Connect" : "Disconnect"} Tacit, keeping other settings`;
    print(t(`${plan.file}：${zh}`, `${plan.file}: ${en}`));
  }
  const apply = () => {
    for (const { tool, command } of commands) {
      if (!command) {
        const name = tool === "codex" ? "codex" : "claude";
        print(t(`找不到 ${name}，跳过 MCP 注册/移除`, `Could not find ${name}. Skipping MCP setup.`));
        continue;
      }
      const remove = (name: string) => tool === "codex" ? ["mcp", "remove", name] : ["mcp", "remove", "--scope", "user", name];
      const entry = mcpEntry(cli, bun, tool, windows);
      const add = ["mcp", "add", ...(tool === "codex" ? [] : ["--scope", "user"]), SERVER, "--", entry.command, ...entry.args];
      const get = (name: string) => ["mcp", "get", name];
      print(`$ ${[command, ...get(SERVER)].map(shellWord).join(" ")}`);
      print(t("已注册时执行：", "If registered: ") + [command, ...remove(SERVER)].map(shellWord).join(" "));
      print(t("旧名称已注册时执行：", "If the old name is registered: ") + [command, ...remove(LEGACY_SERVER)].map(shellWord).join(" "));
      if (action === "install") print(`$ ${[command, ...add].map(shellWord).join(" ")}`);
      if (tool === "codex" && !yes && approvalPlan && approvalPlan.before !== approvalPlan.after) print(approvalDiff(approvalPlan));
      if (yes) {
        if (windows && tool === "codex") {
          if (action === "install") mkdirSync(dirname(codexFile), { recursive: true });
          else if (!existsSync(dirname(codexFile))) continue;
        }
        const execute = (args: string[]) => {
          try { return run(command, args, home); }
          catch { throw new AgentCommandError(t("无法启动 AI 工具。", "Could not start the AI tool."), "agent_spawn_failed"); }
        };
        const registered = (name: string) => {
          const result = execute(get(name));
          if (result.status !== 0 && !/not found|no .*server|does not exist|未找到|不存在/i.test(result.stderr + result.stdout)) throw new AgentCommandError(t(`查询失败，未继续${action === "install" ? "连接" : "断开"}。`, "Could not check the current MCP registration. No connection changes were made."), "agent_mcp_get_failed");
          return result.status === 0;
        };
        const current = registered(SERVER), legacy = registered(LEGACY_SERVER);
        if (tool === "codex" && approvalPlan?.existed) backupConnection(codexFile);
        for (const args of [...(legacy ? [remove(LEGACY_SERVER)] : []), ...(current ? [remove(SERVER)] : []), ...(action === "install" ? [add] : [])]) {
          if (execute(args).status !== 0) throw new AgentCommandError(t("无法更新 AI 工具的连接。", "Could not update the AI tool connection."), "agent_mcp_update_failed");
        }
        if (tool === "codex") {
          // 依次读取并保存：第二步必须基于第一步写入后的文件。
          for (const next of [() => codexApprovals(codexFile, false, [], LEGACY_SERVER), () => codexApprovals(codexFile, action === "install", [...(approvalPlan?.preserved ?? []), ...legacyApprovals])]) {
            const plan = next();
            if (plan.before !== plan.after) { print(approvalDiff(plan)); saveConnectionPlan(plan); }
          }
          if (existsSync(dirname(codexFile))) pruneConnectionBackups(codexFile);
        }
      }
    }
    if (yes) for (const plan of [...plans, ...antigravityPlans]) if (plan.before !== plan.after) saveConnectionPlan(plan);
    if (yes && desktopPlan && desktopPlan.before !== desktopPlan.after) saveConnectionPlan(desktopPlan);
    if (yes) for (const plan of filePlans) {
      if (plan.before === plan.after) continue;
      // A patch file that held only Tacit's block goes away instead of staying as an empty YAML document.
      if (plan.file.endsWith(".yml") && (windows ? !plan.after : !plan.after.trim())) saveConnectionPlan(plan, { deleting: true });
      else saveConnectionPlan(plan);
    }
    if (desktopPlan) print(t("完全退出并重新打开 Claude Desktop 后生效；连接后可让它查询历史记录。", "Quit and reopen Claude Desktop to apply the change."));
    let skipped = false;
    if (yes) for (const { file, plan } of skillPlans) {
      if (plan.blocked) { skipped ||= installing; continue; }
      // The CLI may have taken time. Check ownership again before modifying the file.
      const current = planSkill(file, installing, shellCommand);
      if (current.blocked || current.before !== current.after && !saveSkill(current, installing)) {
        if (installing) { print(`${file}: ${skillConflict}`); skipped = true; }
      }
    }
    // The short name follows the connections: there while any AI tool is connected, gone after the last one leaves.
    if (yes && shellCommand) {
      try {
        const link = { platform: env.platform ?? process.platform, env: variables(env) };
        const connected = !windows && installing || agentStatus(env).some(tool => tool.connected);
        if (installing && connected) linkCommand(home, shellCommand, link);
        else if (!connected) unlinkCommand(home, link);
      } catch { print(t(`${commandLink(home, windows)}：没能更新，AI 工具仍可用完整路径。`,
        `${commandLink(home, windows)} could not be updated. AI tools can still use the full path.`)); }
    }
    return skipped ? skillConflict : null;
  };
  if (yes && action === "install" && (cliTools.length || antigravityPlans.length || filePlans.length) && registerIdentity) {
    // 登记失败（中枢没在运行等）不挡接入：没有身份时 agent-cli 退回本机令牌（6.10.6 双栈），之后再接入一次即可补上。
    return registerIdentity().catch(error => print(t(
      `暂未登记 AI 工具的设备身份（${error instanceof Error ? error.message : "原因未知"}），先用本机令牌接入。`,
      "AI tool identity registration failed. Using the local token for this connection.",
    ))).then(apply);
  }
  return apply();
}

export interface AgentState {
  id: string;
  label: string;
  /** 本机找得到应用或命令行工具。 */
  installed: boolean;
  /** 已登记 Tacit 的 MCP 查询服务。 */
  connected: boolean;
  /** 只登记了一半（例如手动删过其中一个），需要重新连接。 */
  partial: boolean;
}

const LABELS: Record<AgentTool, string> = {
  "claude-code": "Claude Code", codex: "Codex", "claude-desktop": "Claude Desktop", antigravity: "Antigravity",
  "qwen-code": "Qwen Code", "kimi-cli": "Kimi Code", codebuddy: "CodeBuddy", qoder: "Qoder CLI", "deepseek-harness": "DeepSeek Harness",
};

/** 只读配置文件判断是否已接入，不调用外部命令：设置页每次打开都会查，不能卡住中枢。 */
export function agentStatus(env: InstallEnvironment = {}): AgentState[] {
  const home = userHome(env);
  const windows = isWindows(env);
  const desktopFile = desktopConfig(home, env);
  const { bun, cli } = agentRuntime(env);
  const read = (file: string) => { try { return withoutBom(readFileSync(file, "utf8")); } catch { return null; } };
  return AGENT_TOOLS.map(id => {
    if (isFileTool(id)) {
      const states = fileToolTargets(id, home, env).map(target => target.yaml
        ? dshState(target.file, cli, bun, windows) : jsonState(target.file, id, cli, bun, windows));
      const connected = states.length > 0 && states.every(state => state.connected);
      const partial = !connected && states.some(state => state.connected || state.configured);
      return { id, label: LABELS[id], installed: fileToolInstalled(id, home, env), connected, partial };
    }
    if (id === "claude-desktop") {
      let connected = false, partial = false;
      try {
        const text = desktopFile && read(desktopFile);
        const data = text ? JSON.parse(text) : {};
        const entry = data?.mcpServers?.[SERVER];
        connected = ownsMcpEntry(entry, id, windows) && startsLike(entry, mcpEntry(cli, bun, id, windows)) && entry.disabled !== true;
        partial = (Object.hasOwn(data?.mcpServers ?? {}, SERVER) || ownsMcpEntry(data?.mcpServers?.[LEGACY_SERVER], id, windows)) && !connected;
      } catch { partial = true; }
      return { id, label: LABELS[id], installed: desktopInstalled(home, env), connected, partial };
    }
    if (id === "antigravity") {
      let mcp = false, configured = false;
      try {
        const data = JSON.parse(read(resolve(home, antigravityConfig)) ?? "{}");
        const entry = data?.mcpServers?.[SERVER];
        mcp = ownsMcpEntry(entry, id, windows) && startsLike(entry, mcpEntry(cli, bun, id, windows)) && entry.disabled !== true;
        configured = Object.hasOwn(data?.mcpServers ?? {}, SERVER) || ownsMcpEntry(data?.mcpServers?.[LEGACY_SERVER], id, windows);
      } catch { configured = true; }
      return { id, label: LABELS[id], installed: antigravityInstalled(home, env), connected: mcp, partial: configured && !mcp };
    }
    let entry: unknown;
    try {
      const text = read(cliConfigFile(id, home, env));
      if (text) entry = id === "codex" ? (Bun.TOML.parse(text) as Json).mcp_servers?.[SERVER] : JSON.parse(text)?.mcpServers?.[SERVER];
    } catch {}
    // The upgrade adds the start options. If it could not, ask to reconnect instead of showing the old connection as fine.
    const partial = ownsMcpEntry(entry, id, windows) && !startsLike(entry, mcpEntry(entry.args.at(-4), entry.command, id, windows))
      || object(entry) && (entry.enabled === false || entry.disabled === true); // Turned off in the tool itself.
    return { id, label: LABELS[id], installed: !!findAgentExecutable(id === "codex" ? "codex" : "claude", home, env), connected: (windows ? ownsMcpEntry(entry, id, true) : object(entry)) && !partial, partial };
  });
}

/** 设置页的"连接 / 断开"：等同 `agents install|uninstall --tool <id> --yes`，返回执行后的状态。 */
export function connectAgent(id: AgentTool, connect: boolean, env: InstallEnvironment = {}): { states: AgentState[]; note: string | null } {
  const skillNote = runAgents([connect ? "install" : "uninstall", "--tool", id, "--yes"], { ...env, print: () => {} });
  const lang = env.lang ?? "zh";
  const next = isFileTool(id) ? cliText(`新开一个 ${LABELS[id]} 会话后生效。`, `Start a new ${LABELS[id]} session to apply this.`, lang)
    : id === "antigravity" ? (connect ? "重开 Antigravity 后生效，它会在首次调用 Tacit 查询时请你批准。" : "重开 Antigravity 后生效。")
    : id === "claude-desktop" ? `完全退出并重新打开 Claude Desktop 后生效。${connect ? "连接后可以问它“我昨天下午在做什么”。" : "重启后将停止提供历史记录查询。"}`
    : "";
  const note = [next, typeof skillNote === "string" ? skillNote : ""].filter(Boolean).join(lang === "zh" ? "" : " ");
  return { states: agentStatus(env), note: note || null };
}
