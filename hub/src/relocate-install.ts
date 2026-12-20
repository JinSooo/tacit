import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { tacitCommand } from "./agent-cli/launcher.ts";
import { agentStatus, antigravityConfig, antigravityHooks, cliConfigFile, codexApprovals, FILE_TOOLS, fileToolTargets, isLegacySessionStartHook, LEGACY_SERVER, mcpEntry, SERVER, ownsMcpEntry, refreshAgentSkill, SKILL_TOOLS, saveConnectionPlan, startsLike, upgradeDshFile, type AgentTool } from "./agents-install.ts";
import { linkCommand, unlinkCommand } from "./command-link.ts";
import { patchJsonConfig, withoutBom } from "./windows-agents.ts";
import { windowsEnvValue } from "./windows-env.ts";
import { dataDirOf } from "./hub-json.ts";
import { publishPrivateFile } from "./file-operations.ts";

const tomlKey = (key: string) => /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
/** 把 Codex 配置里 [mcp_servers.record-anything…] 各段的表头改成 tacit，其余文本原样保留；多行字符串里的同形文字不动。 */
function renameCodexServer(text: string, parsed: any, windows: boolean): string {
  const legacy = parsed.mcp_servers?.[LEGACY_SERVER];
  // 只改本应用登记的条目；同名的其他服务原样保留。
  if (!ownsMcpEntry(legacy, "codex", windows)) return text;
  if (parsed.mcp_servers?.[SERVER] !== undefined) throw new Error(`Codex 配置里已有名为 ${SERVER} 的其他服务，未迁移`);
  let multiline = "", out = "";
  for (const line of text.split(/(?<=\n)/)) {
    const header = !multiline && line.match(/^(\s*)(\[(?!\[).*?\])(.*)$/s);
    let next = line;
    if (header) {
      try {
        let node = Bun.TOML.parse(`${header[2]}\n__ra = true`) as any; const keys: string[] = [];
        while (!("__ra" in node)) { const key = Object.keys(node)[0]!; keys.push(key); node = node[key]; }
        if (keys[0] === "mcp_servers" && keys[1] === LEGACY_SERVER) next = `${header[1]}[${["mcp_servers", SERVER, ...keys.slice(2)].map(tomlKey).join(".")}]${header[3]}`;
      } catch {}
    }
    for (const token of line.match(/"""|'''|"(?:\\.|[^"\\])*"|'[^']*'|#.*$/g) ?? []) {
      if (multiline) { if (token === multiline) multiline = ""; }
      else if (token.startsWith("#")) break;
      else if (token === "'''" || token === '"""') multiline = token;
    }
    out += next;
  }
  const after = Bun.TOML.parse(out) as any;
  if (after.mcp_servers?.[LEGACY_SERVER] !== undefined || JSON.stringify(after.mcp_servers?.[SERVER]) !== JSON.stringify(legacy)) {
    throw new Error("Codex 的连接配置格式无法安全改名，请在设置中重新连接");
  }
  return out;
}

type MigrationCategory = "agent_config_read_failed" | "agent_config_invalid_json" | "agent_config_invalid_toml"
  | "agent_config_migration_failed" | "agent_config_write_failed" | "agent_config_no_tacit_entry" | "agent_skill_refresh_failed"
  | "agent_command_link_failed";

// Windows editors may leave a byte order mark, which the parsers refuse.
function parseToml(text: string) {
  return Bun.TOML.parse(withoutBom(text)) as any;
}
const parseJson = (text: string) => JSON.parse(withoutBom(text));

/**
 * 仅迁移本应用已有的 AI 连接。同一工具的几份配置要么全部迁移、要么都不动（避免半迁移，例如权限规则已改名而 MCP 登记还是旧名）；工具之间互不影响。
 * `antigravitySkill`：给已连接的 Antigravity 补装技能。它不把 MCP 说明给模型看，没有技能就不知道能替用户操作。只在升级后第一次传 true，用户删掉后不再装回来。
 */
export function relocateInstall(
  runtime: string, bun: string, home = homedir(), log: (category: MigrationCategory) => void = console.warn,
  options: { windows?: boolean; env?: NodeJS.ProcessEnv; antigravitySkill?: boolean } = {},
) {
  const windows = options.windows ?? false;
  if (windows) bun = win32.resolve(bun);
  const cli = windows ? win32.resolve(runtime, "hub/src/cli.ts") : join(resolve(runtime), "hub/src/cli.ts");
  const updated: string[] = [];
  const toolEnv = {
    home, platform: windows ? "win32" as const : process.platform,
    variables: options.env ?? (resolve(home) === resolve(homedir()) ? process.env : {}),
  };
  // The default location and the one set through CODEX_HOME or CLAUDE_CONFIG_DIR may both hold a connection.
  const cliFiles = (tool: "claude-code" | "codex") =>
    [...new Set([{ ...toolEnv, variables: {} }, toolEnv].map(env => cliConfigFile(tool, home, env)))];
  const owns = (entry: unknown, tool: string) => ownsMcpEntry(entry, tool, windows);
  const oldHook = (hook: unknown) => isLegacySessionStartHook(hook, windows);
  const roaming = windowsEnvValue(options.env ?? process.env, "APPDATA") ?? join(home, "AppData", "Roaming");
  const desktop = windows
    ? resolve(roaming, "Claude", "claude_desktop_config.json")
    : "Library/Application Support/Claude/claude_desktop_config.json";
  const plans = new Map<string, { file: string; before: string; after: string; plan: (text: string) => string | undefined }[]>(), failed = new Set<string>();
  const migrate = (group: string, relative: string, parse: (text: string) => any, update: (data: any, before: string) => string | undefined) => {
    const file = resolve(home, relative);
    const fail = (category: MigrationCategory) => { log(category); failed.add(group); };
    let before: string, data: any, after: string | undefined;
    try { before = readFileSync(file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") fail("agent_config_read_failed");
      return;
    }
    try { data = parse(before); }
    catch { return fail(parse === parseToml ? "agent_config_invalid_toml" : "agent_config_invalid_json"); }
    try { after = update(data, before); }
    catch { return fail("agent_config_migration_failed"); }
    if (after === undefined) { log("agent_config_no_tacit_entry"); return; }
    if (before === after) return;
    if (!plans.has(group)) plans.set(group, []);
    plans.get(group)!.push({ file, before, after, plan: text => update(parse(text), text) });
  };
  const files: [string, AgentTool, boolean][] = [
    [".claude/settings.json", "claude-code", false], [".codex/hooks.json", "codex", false],
    ...cliFiles("claude-code").map((file): [string, AgentTool, boolean] => [file, "claude-code", true]),
    [antigravityConfig, "antigravity", true], [desktop, "claude-desktop", true],
  ];
  for (const tool of FILE_TOOLS) for (const { file, yaml } of fileToolTargets(tool, home, toolEnv, true)) {
    if (yaml) migrate(tool, file, text => text, (_, before) => upgradeDshFile(file, before, cli, bun, windows));
    else files.push([file, tool, true]);
  }
  // On Windows only the changed values are rewritten, so the byte order mark, line endings and spacing stay.
  const saved = (data: any, before: string) => windows ? patchJsonConfig(before, parseJson(before), data) : JSON.stringify(data, null, 2) + "\n";
  for (const [relative, tool, mcp] of files) {
    migrate(tool, relative, parseJson, (data, before) => {
      let changed = false;
      if (mcp) {
        // 旧服务名 record-anything 改成 tacit，保留在原来的位置。
        if (owns(data?.mcpServers?.[LEGACY_SERVER], tool)) {
          if (Object.hasOwn(data.mcpServers, SERVER)) throw new Error("Tacit MCP name already in use");
          data.mcpServers = Object.fromEntries(Object.entries(data.mcpServers).map(([k, v]) => [k === LEGACY_SERVER ? SERVER : k, v]));
          changed = true;
        }
        const entry = data?.mcpServers?.[SERVER], next = mcpEntry(cli, bun, tool, windows);
        if (owns(entry, tool)) {
          if (!startsLike(entry, next)) { Object.assign(entry, next); changed = true; }
        } else if (tool === "antigravity") return undefined;
      } else {
        // Claude Code 里按工具名允许过的规则跟着改名，不必重新允许。
        for (const kind of ["allow", "deny", "ask"]) {
          const rules = data?.permissions?.[kind];
          if (!Array.isArray(rules)) continue;
          const legacy = `mcp__${LEGACY_SERVER}`;
          const renamed = rules.map((r: unknown) => typeof r === "string" && (r === legacy || r.startsWith(`${legacy}__`)) ? `mcp__${SERVER}${r.slice(legacy.length)}` : r);
          if (renamed.some((r: unknown, i: number) => r !== rules[i])) { data.permissions[kind] = [...new Set(renamed)]; changed = true; }
        }
        const rows = data?.hooks?.SessionStart;
        if (Array.isArray(rows) && rows.some((row: any) => Array.isArray(row?.hooks) && row.hooks.some(oldHook))) {
          const kept = rows.flatMap((row: any) => {
            if (!Array.isArray(row?.hooks) || !row.hooks.some(oldHook)) return [row];
            const remaining = row.hooks.filter((hook: any) => !oldHook(hook));
            return remaining.length ? [{ ...row, hooks: remaining }] : [];
          });
          if (kept.length) data.hooks.SessionStart = kept;
          else { delete data.hooks.SessionStart; if (!Object.keys(data.hooks).length) delete data.hooks; }
          changed = true;
        }
      }
      return changed ? saved(data, before) : before;
    });
  }
  migrate("antigravity", antigravityHooks, parseJson, (data, before) => {
    const group = data?.[SERVER], hooks = group?.SessionStart;
    if (!Array.isArray(hooks) || !hooks.some(oldHook)) return before;
    const kept = hooks.filter((hook: any) => !oldHook(hook));
    if (kept.length) group.SessionStart = kept;
    else {
      delete group.SessionStart;
      if (!Object.keys(group).some(key => key !== "enabled")) delete data[SERVER];
    }
    return saved(data, before);
  });
  // 2026-11-27 新加的 project 补上免确认规则；其余工具的规则用户可能特意删过，不动。
  const withApprovals = (file: string, text: string) => owns(parseToml(text).mcp_servers?.[SERVER], "codex")
    ? codexApprovals(file, true, [], SERVER, text, ["project"]).after : text;
  for (const file of cliFiles("codex")) migrate("codex", file, parseToml, (existing, original) => {
    const before = renameCodexServer(original, existing, windows), data = before === original ? existing : parseToml(before);
    const entry = data.mcp_servers?.[SERVER], next = mcpEntry(cli, bun, "codex", windows);
    if (owns(entry, "codex") && !startsLike(entry, next)) {
      const sections = [...before.matchAll(/^[ \t]*(\[(?!\[)[^\n]+\])[ \t\r]*(?:#.*)?$/gm)];
      const index = sections.findIndex(s => {
        try { return !!(Bun.TOML.parse(`${s[1]}\n__ra = true`) as any).mcp_servers?.[SERVER]?.__ra; } catch { return false; }
      });
      if (index < 0) throw new Error("Codex 的连接配置格式无法安全迁移，请在设置中重新连接");
      const start = sections[index]!.index!, end = sections[index + 1]?.index ?? before.length;
      let block = before.slice(start, end), changes = 0;
      block = block.replace(/(^[ \t]*command[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\])*"|'[^']*')/gm, (_, prefix) => { changes++; return prefix + JSON.stringify(next.command); });
      block = block.replace(/(^[ \t]*args[ \t]*=[ \t]*)\[(?:[^\]"']|"(?:\\.|[^"\\])*"|'[^']*')*\]/gm, (_, prefix) => { changes++; return prefix + JSON.stringify(next.args); });
      const after = before.slice(0, start) + block + before.slice(end);
      Object.assign(entry, next);
      if (changes !== 2 || JSON.stringify(Bun.TOML.parse(after)) !== JSON.stringify(data)) throw new Error("Codex 连接配置校验失败，未迁移");
      return withApprovals(file, after);
    }
    return withApprovals(file, before);
  });
  for (const [group, files] of plans) {
    if (failed.has(group)) continue;
    for (const { file, before, after, plan } of files) {
      try {
        // The tool may be running and have saved its own changes since the file was read. Keep them.
        const current = readFileSync(file, "utf8"), next = current === before ? after : plan(current);
        if (next === undefined || next === current) continue;
        saveConnectionPlan({ file, existed: true, before: current, after: next });
      } catch { log("agent_config_write_failed"); break; }
      updated.push(file);
    }
  }
  const env = { ...toolEnv, repo: runtime, bun };
  const connected = agentStatus(env).filter(tool => tool.connected).map(tool => tool.id);
  const command = tacitCommand(runtime, env.platform);
  const upgradeMarker = windows && command ? join(dataDirOf(toolEnv.variables, "win32", home), "agent-command-skill-v1") : null;
  for (const tool of SKILL_TOOLS) {
    try {
      const firstUpgrade = tool === "antigravity" && upgradeMarker && !existsSync(upgradeMarker);
      const upgrade = tool === "antigravity" && connected.includes(tool)
        && (windows ? !!firstUpgrade : !!options.antigravitySkill);
      const file = refreshAgentSkill(tool, home, env, upgrade);
      if (file) updated.push(file);
      if (firstUpgrade) publishPrivateFile(upgradeMarker, "1\n");
    } catch { log("agent_skill_refresh_failed"); }
  }
  // Anyone who connected a tool before the command existed gets the short name on this upgrade.
  try {
    const link = { platform: env.platform, env: env.variables };
    if (connected.length) linkCommand(home, command, link);
    else if (windows && command) unlinkCommand(home, link);
  } catch { log("agent_command_link_failed"); }
  return updated;
}
if (import.meta.main) {
  if (process.argv.length !== 4) throw new Error("用法：relocate-install <固定运行目录> <bun>");
  console.log(`已更新 ${relocateInstall(process.argv[2]!, process.argv[3]!).length} 份连接配置。`);
}
