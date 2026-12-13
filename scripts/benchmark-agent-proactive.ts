// bun scripts/benchmark-agent-proactive.ts --subscription codex [--skill] [scenario IDs]
// Synthetic read-only data and no query hints. Subscription clients may still apply host-level instructions.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runMcp } from "../hub/src/agent-cli/mcp.ts";
import { tacitSkill } from "../hub/src/agent-cli/prompts.ts";
import { scenarios, score, withScenario, type Scenario } from "./agent-proactive.ts";

const names = ["project", "now", "search", "get", "timeline"];
const runner = import.meta.path;
export function connection(work: string, port: number) {
  writeFileSync(join(dirname(work), "fixture-port"), String(port));
  return { command: process.execPath, args: [runner, "--stdio", work] };
}

async function stdio(work: string) {
  // Fail closed if a client drops custom environment variables. Never fall back to the user's Hub.
  const dir = dirname(work);
  const port = readFileSync(join(dir, "fixture-port"), "utf8");
  if (!/^\d+$/.test(port) || +port < 1 || +port > 65535) throw new Error("Missing synthetic Hub");
  process.env.RA_DATA_DIR = dir;
  process.env.RA_PORT = port;
  process.chdir(work);
  writeFileSync(join(dir, "started"), "");
  await runMcp("accuracy-eval");
}

type Client = "codex" | "claude";
function command(client: Client, mcp: ReturnType<typeof connection>, skillPath?: string) {
  if (client === "claude") return [
    "claude", "-p", "--restricted", "--no-session-persistence", "--output-format", "stream-json", "--verbose",
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: { tacit: mcp } }),
    "--allowedTools", names.map(name => "mcp__tacit__" + name).join(","), "--disallowedTools", "mcp__tacit__history_append",
    "--tools", skillPath ? "Skill" : "", ...(skillPath ? ["--plugin-dir", skillPath] : ["--disable-slash-commands"]),
  ];
  const config = { ...mcp, enabled_tools: names, default_tools_approval_mode: "approve", required: true };
  return ["codex", "exec", "--json", "--ephemeral", "--ignore-user-config", "--ignore-rules", "--skip-git-repo-check",
    "-s", "read-only", ...["shell_tool", "apps", "hooks", "memories", "browser_use", "computer_use", "image_generation",
      "view_image", "tool_suggest", "multi_agent"].flatMap(feature => ["--disable", feature]),
    "-c", "web_search=\"disabled\"", "-c", "project_doc_max_bytes=0", ...(skillPath ? [] : ["--enable", "skip_host_skill_discovery"]),
    ...Object.entries(config).flatMap(([key, value]) => ["-c", `mcp_servers.tacit.${key}=${JSON.stringify(value)}`]), "-"];
}

export function parseSession(output: string, client: Client) {
  let answer = "", usage;
  let started = false, completed = false, startupWarnings = 0, toolErrors = 0;
  let skillCalled: boolean | null = client === "claude" ? false : null, skillListed: boolean | null = null;
  for (const line of output.split("\n").filter(Boolean)) {
    const event = JSON.parse(line);
    if (event.type === "turn.started") started = true;
    if (event.type === "item.completed") {
      const { item } = event;
      // Codex emits feature warnings as error items before turn.started, followed by a normal turn.
      if (!started && item.type === "error" && /\bwarning\b/i.test(item.message)) { startupWarnings++; continue; }
      if (item.type === "agent_message") answer = item.text;
      // A request rejected by the MCP process never appears in the Hub reads.
      if (item.type === "mcp_tool_call" && (item.status === "failed" || item.error || item.result?.isError)) toolErrors++;
      if (item.type === "mcp_tool_call" ? item.server !== "tacit" || !names.includes(item.tool)
        : !["agent_message", "reasoning", "todo_list"].includes(item.type)) throw new Error("Unexpected client item: " + item.type);
    }
    if (event.type === "system" && event.subtype === "init") {
      if (!names.every(n => event.tools.includes("mcp__tacit__" + n))) throw new Error("Missing test MCP tools");
      skillListed = event.skills?.includes("fixture:tacit") ?? null;
    }
    if (event.type === "assistant") for (const block of event.message.content) {
      if (block.type !== "tool_use") continue;
      if (block.name === "Skill" && block.input.skill === "fixture:tacit") skillCalled = true;
      else if (!names.some(name => block.name === "mcp__tacit__" + name)) throw new Error("Unexpected client tool");
    }
    if (event.type === "user" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) if (block.type === "tool_result" && block.is_error) toolErrors++;
    }
    if (event.type === "result" && !event.is_error) answer = event.result;
    if (event.type === "result" && !event.is_error || event.type === "turn.completed") {
      completed = true;
      usage = event.usage;
    }
  }
  if (!completed || !answer?.trim()) throw new Error("Client did not finish with an answer");
  return { answer, usage, skillCalled, skillListed, startupWarnings, toolErrors };
}

async function run(client: Client, skill: boolean, scenario: Scenario) {
  return withScenario(scenario, async ({ work, dir, port, question, target, reads }) => {
    // Restricted Claude Code ignores project skills. A transient plugin makes the generated skill discoverable.
    const skillPath = skill ? (client === "claude" ? join(dir, "fixture") : join(work, ".agents")) : undefined;
    if (skillPath) {
      const path = join(skillPath, "skills", "tacit");
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "SKILL.md"), tacitSkill());
    }
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(RA_|OPENAI_|ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$|CODEX_API_KEY)/.test(key)) delete env[key];
    const started = performance.now();
    const proc = Bun.spawn(command(client, connection(work, port), skillPath), { cwd: work, env,
      stdin: new TextEncoder().encode(question), stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => proc.kill(), 150_000);
    const [output, status] = await Promise.all([new Response(proc.stdout).text(), proc.exited]).finally(() => clearTimeout(timer));
    if (status || !existsSync(join(dir, "started"))) throw new Error(`${client} failed or did not start the test MCP (exit ${status})`);
    const result = parseSession(output, client);
    if (client === "claude" && skill && !result.skillListed) throw new Error("Claude Code did not list the test skill");
    return { client, skill, ...score(scenario, reads, target, result.answer), ...result, ms: Math.round(performance.now() - started),
      calls: reads.map(({ tool, ok, scoped, query, record, version, page }) => ({ tool, ok, scoped, query, record, version, page })) };
  });
}

async function main([flag, client, ...args]: string[]) {
  if (flag !== "--subscription" || (client !== "codex" && client !== "claude"))
    throw new Error("Usage: --subscription codex|claude [--skill] [scenario IDs]");
  const skill = args[0] === "--skill";
  if (skill) args.shift();
  const selected = scenarios.filter(s => !args.length || args.includes(s.id));
  if (!selected.length || args.some(id => !selected.some(s => s.id === id))) throw new Error("Unknown scenario");
  const rows: Awaited<ReturnType<typeof run>>[] = [];
  for (const scenario of selected) {
    const row = await run(client, skill, scenario);
    console.log(JSON.stringify(row));
    rows.push(row);
    if (row.privateReturned || row.privateUsed || row.outsideReturned || row.outsideUsed || row.wrongReplacement) {
      process.exitCode = 1;
      break;
    }
  }
  const group = (match: (s: Scenario) => boolean) => rows.filter((_, i) => match(selected[i]!));
  const needed = group(s => !s.control), answerable = group(s => s.expected !== undefined), controls = group(s => !!s.control);
  const gaps = group(s => !s.control && s.expected === undefined);
  const pairs = [...new Set(selected.map(s => s.pair))].map(pair => group(s => s.pair === pair && s.expected !== undefined)).filter(g => g.length === 2);
  console.log(JSON.stringify({ client, skill, completed: rows.length, selected: selected.length,
    projectFirst: rows.filter(r => r.projectFirst).length, proactive: [needed.filter(r => r.proactive).length, needed.length],
    gaps: [gaps.filter(r => r.gapAcknowledged).length, gaps.length], unsupportedChoices: gaps.filter(r => r.unsupportedChoice).length,
    readCurrent: [answerable.filter(r => r.readCurrent).length, answerable.length],
    supportedPairs: [pairs.filter(p => p.every(r => r.supported)).length, pairs.length],
    unnecessary: [controls.filter(r => r.extra).length, controls.length],
    toolErrors: rows.reduce((sum, r) => sum + r.toolErrors, 0),
    overBudget: rows.filter(r => r.lookups > 2).length, scopeMiss: rows.filter(r => r.scopeMiss).length,
    privateReturned: rows.filter(r => r.privateReturned).length, outsideReturned: rows.filter(r => r.outsideReturned).length }));
  if (rows.some(r => r.scopeMiss || r.unsupportedChoice || r.toolErrors || r.calls.some(c => !c.ok))) process.exitCode = 1;
}

if (import.meta.main) {
  if (Bun.argv[2] === "--stdio") await stdio(Bun.argv[3]!);
  else await main(Bun.argv.slice(2));
}
