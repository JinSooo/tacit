import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { spawn as nodeSpawn } from "node:child_process";
import { mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createLLM, repairToSchema, type LLMRequest, type Spawn, type UsageRow } from "../src/llm/index.ts";
import { loadConfig } from "../src/llm/config.ts";
import { codexCLI, resetCodexProbes } from "../src/llm/codex-cli.ts";
import { classifyModelError } from "../src/llm/error-category.ts";
import presetRequestCases from "../../schema/fixtures/openai-preset-requests.json";
import refusalCases from "../../schema/fixtures/model-content-refusal.json";
import type { BackendContext } from "../src/llm/types.ts";
import { httpComplete } from "../src/llm/http.ts";
import { cliEnv, parseModelOutput } from "../src/llm/process.ts";
import { systemProxyEnv } from "../src/net/system-proxy.ts";
import { BRIEF_SCHEMA, CONVERSATION_SYSTEM_EN, DAY_SCHEMA, DAY_SYSTEM, normalizeDayOutput } from "../src/distill/prompts.ts";

const noSystemProxy = systemProxyEnv({ exceptions: [] });
const dirs: string[] = [];
const originalFetch = globalThis.fetch;
const originalCodexHome = process.env.CODEX_HOME;
const originalPath = process.env.PATH;
// Codex 后端会读用户的 config.toml；测试指向不存在的目录，不受开发机自己的配置影响。
beforeEach(() => { process.env.CODEX_HOME = join(tmpdir(), "llm-test-no-codex-home"); });
afterEach(async () => {
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = originalCodexHome;
  if (process.platform === "win32") {
    if (originalPath === undefined) delete process.env.PATH; else process.env.PATH = originalPath;
  }
  globalThis.fetch = originalFetch; await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });
const schema = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
const request: LLMRequest = { tier: "minute", system: "只返回合成结果", prompt: "把合成词语你好译成英文", schema };
const briefRequest: LLMRequest = { ...request, schema: BRIEF_SCHEMA, plainTextField: "brief" };
const briefSentence = "已完成合成展板的试排。";
const wrappedBrief = `<think>合成思考</think>\n\`\`\`text\n“${briefSentence}”\n\`\`\``;

test("简略版只剥掉单独包住整句的一对引号", () => {
  for (const text of ['"alpha" replaced "beta"', "'alpha' replaced 'beta'",
    "“合成登录检查”已改为“缓存直读”", "‘合成展板’改为‘合成海报’"]) {
    expect(parseModelOutput(text, "brief")).toEqual({ brief: text });
  }
  for (const text of ['"alpha"', "'alpha'", "“alpha”", "‘alpha’"]) {
    expect(parseModelOutput(text, "brief")).toEqual({ brief: "alpha" });
  }
});

test("简略版接受 JSON 空字符串和方括号标签", () => {
  expect(parseModelOutput('""', "brief")).toEqual({ brief: "" });
  for (const tagged of ["[Tacit] 已完成合成展板的试排。", "[1] 已完成合成展板的试排。",
    "[2026-11-29] 已完成合成展板的试排。", "[1, 2] 两版合成展板已定稿。", "[ ] 合成展板待试排。"]) {
    expect(parseModelOutput(tagged, "brief")).toEqual({ brief: tagged });
  }
});

test("简略版拒绝没有正文或以残缺 JSON 开头的回复", () => {
  for (const text of ["", " \n ", '{ "brief":', "[ {", '[ "alpha"', "[ 42", "[true", "[null, 1", "[-1, 2", "[[1"]) {
    expect(() => parseModelOutput(text, "brief")).toThrow("invalid_json");
  }
});

async function directory() { const dir = await realpath(await mkdtemp(join(tmpdir(), "llm-test-"))); dirs.push(dir); return dir; }
async function configure(dir: string, provider: string, extra = {}) {
  const entry = { provider, model: "synthetic-model", ...extra };
  await writeFile(join(dir, "models.json"), JSON.stringify({ tiers: { minute: entry, hour: entry, day: entry } }));
}
async function fixture(provider = "claude-cli", mode = "success") {
  const dir = await directory();
  if (provider !== "claude-cli") await configure(dir, provider);
  const command = provider === "codex-cli" ? "codex" : "claude";
  const log = join(dir, "calls.jsonl"), script = join(dir, command + ".ts");
  // 子进程记录真实 argv、stdin、cwd 和进程时序；全部内容是合成数据。
  await writeFile(script, `
import { appendFileSync, writeFileSync, readFileSync, statSync, existsSync } from "node:fs";
import { dirname } from "node:path";
const args = process.argv.slice(2), mode = process.env.TEST_MODE, log = process.env.TEST_LOG;
if (args[0] === "login") {
  if (mode === "no-login" || (mode.startsWith("expired-") && existsSync(log))) {
    console.error("Not logged in"); process.exit(1);
  }
  console.log(mode === "nocatalog" ? "Logged in using an API key" : "Logged in using ChatGPT"); process.exit(0);
}
if (args[0] === "debug") { console.log(mode === "nocatalog" ? "not json" : JSON.stringify({models:[{slug:"synthetic-model", tool_mode:"code_mode_only", multi_agent_version:"v1", experimental_supported_tools:["clock"], context_window:1000}]})); process.exit(0); }
const stdin = await Bun.stdin.text();
appendFileSync(log, JSON.stringify({event:"start", pid:process.pid, args, stdin, cwd:process.cwd(), mode:statSync(process.cwd()).mode & 0o777, at:Date.now()})+"\\n");
if (mode === "expired-network") { console.error("stream disconnected"); process.exit(1); }
if (mode === "timeout" || mode === "expired-timeout") await new Promise(() => setInterval(() => {}, 1000));
await Bun.sleep(50);
if (mode === "codex-error" || mode === "codex-echo") {
  console.log(JSON.stringify({type:"thread.started", thread_id:"synthetic"}));
  console.log(JSON.stringify({type:"turn.failed", error:{message:mode === "codex-echo" ? JSON.parse(stdin).prompt : "HTTP 429: rate limit exceeded"}}));
  process.exit(1);
}
if (mode === "limit") { console.log(JSON.stringify({type:"result", subtype:"success", is_error:true, result:"You've hit your 5-hour limit · resets 7:20pm"})); process.exit(1); }
if (mode === "exit" || mode === "echo") { console.error(mode === "echo" ? JSON.parse(stdin).prompt : "x".repeat(900)); process.exit(2); }
const data = mode === "schema" ? {text:42} : mode === "legacy-day"
  ? {highlight:{activity:"a1",text:"已完成试排。"},items:[],omissions:[]} : {text:"hello"};
const plain = mode === "brief" || mode === "brief-null" ? ${JSON.stringify(wrappedBrief)} : mode === "brief-long" ? "字".repeat(201) : null;
if (args[0] === "exec") {
  const schemaFile = args[args.indexOf("--output-schema")+1];
  const opt = (k) => { const a = args.find(x => x.startsWith(k + "=")); return a && JSON.parse(a.slice(k.length + 1)); };
  const catalogFile = opt("model_catalog_json");
  appendFileSync(log, JSON.stringify({event:"files", instructions:readFileSync(opt("model_instructions_file"),"utf8"), catalog: catalogFile ? JSON.parse(readFileSync(catalogFile,"utf8")) : null})+"\\n");
  appendFileSync(log, JSON.stringify({event:"schema", file:schemaFile, schema:JSON.parse(readFileSync(schemaFile,"utf8")), mode:statSync(dirname(schemaFile)).mode & 0o777})+"\\n");
  if (args.includes("--image")) console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",text:JSON.stringify(data)}}));
  else writeFileSync(args[args.indexOf("-o")+1], plain ?? (mode === "json" ? "not json" : JSON.stringify(data)));
  console.log(JSON.stringify({type:"turn.completed", usage:{input_tokens:12, output_tokens:3}}));
} else console.log(mode === "json" ? "not json" : JSON.stringify({type:"result", subtype: mode === "envelope" ? "error_during_execution" : "success", is_error:false,
  ...(plain === null ? { structured_output:data } : { result:plain }),
  ...(mode === "brief-null" ? { structured_output:null } : {}), usage:{input_tokens:12, output_tokens:3}}));
appendFileSync(log, JSON.stringify({event:"end", at:Date.now()})+"\\n");
`);
  if (process.platform === "win32") {
    // Windows 在调用 spawn 之前查找命令。占位文件只供查找，下面的 spawn 始终用 Bun 运行夹具。
    await writeFile(join(dir, command + ".exe"), "");
    process.env.PATH = dir + ";" + (process.env.PATH ?? "");
  }
  const rows: UsageRow[] = [];
  const spawn: Spawn = (_command, args, options) => nodeSpawn(process.execPath, [script, ...args], {
    ...options, env: { ...options.env, TEST_MODE: mode, TEST_LOG: log },
  });
  const llm = createLLM({ dataDir: dir, recordUsage: row => { rows.push(row); }, spawn });
  const logs = async () => (await readFile(log, "utf8")).trim().split("\n").map(s => JSON.parse(s));
  return { dir, rows, llm, logs, spawn };
}

test("默认档位；缺档、未知 provider/字段、非法 URL 和 JSON 清楚报错", async () => {
  const dir = await directory();
  expect(await loadConfig(dir)).toEqual({ minute: { provider: "claude-cli", model: "haiku" }, hour: { provider: "claude-cli", model: "sonnet" }, day: { provider: "claude-cli", model: "sonnet" } });
  await writeFile(join(dir, "models.json"), "{");
  await expect(loadConfig(dir)).rejects.toThrow("不是合法 JSON");
  await writeFile(join(dir, "models.json"), '{"tiers":{}}');
  await expect(loadConfig(dir)).rejects.toThrow("tiers.minute");
  for (const [provider, extra, error] of [
    ["unknown", {}, "provider"], ["anthropic", { model: "" }, "model"], ["anthropic", { api_key: "synthetic-key" }, "未知字段"],
    ["anthropic", { base_url: "file:///tmp/x" }, "base_url"], ["anthropic", { base_url: "https://u:p@example.invalid" }, "base_url"], ["claude-cli", { base_url: "https://example.invalid" }, "只适用于 HTTP"],
  ] as const) { await configure(dir, provider, extra); await expect(loadConfig(dir)).rejects.toThrow(error); }
});

test("API 模型名保留服务商的字符，CLI 模型名不能含标点或以选项前缀开头", async () => {
  const dir = await directory();
  const model = "org/model (Preview #2~fast, 中文)";
  for (const provider of ["openai-compatible", "anthropic"] as const) {
    await configure(dir, provider, { model });
    expect((await loadConfig(dir, { mode: "mac" })).minute).toEqual({ provider, model });
    await configure(dir, provider, { model: "bad\nmodel" });
    await expect(loadConfig(dir, { mode: "mac" })).rejects.toThrow("tiers.minute.model");
  }
  for (const provider of ["claude-cli", "codex-cli"]) {
    await configure(dir, provider, { model: "org/model_v2.1:preview@release+fast-2026" });
    expect((await loadConfig(dir, { mode: "mac" })).minute.model).toBe("org/model_v2.1:preview@release+fast-2026");
    for (const bad of [model, "--help", "model&name", "model\n", 'model"name']) {
      await configure(dir, provider, { model: bad });
      await expect(loadConfig(dir, { mode: "mac" })).rejects.toThrow("tiers.minute.model");
    }
  }
});

test.skipIf(process.platform === "win32")("Claude：安全参数、stdin、cwd、权限、结构化输出和 usage", async () => {
  const f = await fixture();
  const result = await f.llm.complete<{ text: string }>(request);
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.data).toEqual({ text: "hello" });
  const [start] = await f.logs();
  for (const flag of ["-p", "--no-session-persistence", "--strict-mcp-config", "--safe-mode"]) expect(start.args).toContain(flag);
  for (const [flag, value] of [["--output-format", "json"], ["--json-schema", JSON.stringify(schema)], ["--tools", ""], ["--setting-sources", ""], ["--model", "haiku"], ["--permission-prompts", "none"]]) expect(start.args[start.args.indexOf(flag) + 1]).toBe(value);
  expect(start.args).not.toContain("--bare");
  expect(start.args.join(" ")).not.toContain(request.prompt);
  expect(start.args.join(" ")).not.toContain(request.system);
  expect(JSON.parse(start.stdin)).toEqual({ system: request.system, prompt: request.prompt });
  expect(start.cwd).toBe(join(f.dir, "distill-work")); expect(start.mode).toBe(0o700);
  expect(f.rows).toHaveLength(1);
  expect(f.rows[0]).toMatchObject({ tier: "minute", provider: "claude-cli", model: "haiku", ok: 1, input_tokens: 12, output_tokens: 3, output_chars: 16, error: null });
  expect(f.rows[0]!.input_chars).toBe(Array.from(request.system + request.prompt).length);
});

test.skipIf(process.platform === "win32")("每日概述向提供方请求新 schema，本地接受旧单编号响应", async () => {
  const f = await fixture("claude-cli", "legacy-day");
  const result = await f.llm.complete({ ...request, tier: "day", task: "day", system: DAY_SYSTEM,
    schema: DAY_SCHEMA, normalizeOutput: normalizeDayOutput });
  expect(result).toMatchObject({ ok: true, data: { highlight: { activities: ["a1"], text: "已完成试排。" }, items: [], omissions: [] } });
  const [start] = await f.logs();
  expect(JSON.parse(start.args[start.args.indexOf("--json-schema") + 1])).toEqual(DAY_SCHEMA);
});

test.skipIf(process.platform === "win32")("Codex：安全参数、临时 schema 与输出、stdin 和 finally 清理", async () => {
  resetCodexProbes();
  const f = await fixture("codex-cli");
  expect((await f.llm.complete(request)).ok).toBe(true);
  const logs = await f.logs(), start = logs[0], schemaLog = logs.find(l => l.event === "schema");
  // 不带 codex 自己的编程 Agent 说明和工具：换成一句说明，模型目录去掉强制的代码执行模式和多 Agent 工具（2026-11-12 实测：每次调用固定开销 1.1 万 token）。
  const files = logs.find(l => l.event === "files");
  expect(files.instructions).toContain("JSON schema");
  expect(files.catalog.models[0]).toEqual({ slug: "synthetic-model", experimental_supported_tools: [], context_window: 1000 });
  for (const flag of ["include_permissions_instructions=false", "include_environment_context=false", "include_collaboration_mode_instructions=false", "features.collaboration_modes=false"]) expect(start.args).toContain(flag);
  // 回归（2026-11-12）：WebSocket 连不上时每次调用先重连约 110 秒；ChatGPT 登录时直接走 HTTPS。
  expect(start.args).toContain('model_provider="ra-https"');
  expect(start.args.find((a: string) => a.startsWith("model_providers.ra-https="))).toContain("supports_websockets=false");
  for (const flag of ["exec", "--ephemeral", "--skip-git-repo-check", "--ignore-user-config", "--ignore-rules", "--json"]) expect(start.args).toContain(flag);
  for (const [flag, value] of [["--sandbox", "read-only"], ["-C", join(f.dir, "distill-work")], ["-m", "synthetic-model"]]) expect(start.args[start.args.indexOf(flag) + 1]).toBe(value);
  expect(start.args).toContain('approval_policy="never"');
  expect(start.args).toContain("features.hooks=false"); expect(start.args).toContain("features.plugins=false");
  expect(start.args).toContain("features.shell_tool=false"); expect(start.args.at(-1)).toBe("-");
  expect(start.args.join(" ")).not.toContain(request.prompt); expect(JSON.parse(start.stdin).prompt).toBe(request.prompt);
  expect(start.cwd).toBe(join(f.dir, "distill-work")); expect(start.mode).toBe(0o700);
  expect(schemaLog.schema).toEqual(schema); expect(schemaLog.mode).toBe(0o700);
  expect(await Bun.file(schemaLog.file).exists()).toBe(false);
  expect(f.rows).toHaveLength(1); expect(f.rows[0]).toMatchObject({ ok: 1, input_tokens: 12, output_tokens: 3 });
});

test.skipIf(process.platform === "win32")("Codex：读不到模型目录、不是 ChatGPT 登录时不覆盖，照常调用", async () => {
  resetCodexProbes();
  const f = await fixture("codex-cli", "nocatalog");
  expect((await f.llm.complete(request)).ok).toBe(true);
  const logs = await f.logs();
  expect(logs.find(l => l.event === "files").catalog).toBeNull();
  expect(logs[0].args.some((a: string) => a.startsWith("model_catalog_json="))).toBe(false);
  // 不是 ChatGPT 登录时不改 provider。
  expect(logs[0].args.some((a: string) => a.startsWith("model_provider"))).toBe(false);
  resetCodexProbes();
});

test.skipIf(process.platform === "win32")("Codex：失败的登录和目录探测 30 秒后重试，成功缓存仍有效，手动测试可立即重试", async () => {
  resetCodexProbes();
  const f = await fixture("codex-cli");
  let offline = true, now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const probes = { debug: 0, login: 0 };
  const spawn: Spawn = (command, args, options) => {
    const kind = args[0];
    if (kind === "debug" || kind === "login") {
      probes[kind]++;
      if (offline) throw new Error("synthetic spawn failure");
    }
    return f.spawn(command, args, options);
  };
  const llm = createLLM({ dataDir: f.dir, recordUsage: () => {}, spawn });
  try {
    expect((await llm.complete(request)).ok).toBe(true);
    expect(probes).toEqual({ debug: 1, login: 1 });
    const [first] = await f.logs();
    expect(first.args).not.toContain('model_provider="ra-https"');

    offline = false;
    now += 29_999;
    expect((await llm.complete(request)).ok).toBe(true);
    expect(probes).toEqual({ debug: 1, login: 1 });

    now++;
    expect((await llm.complete(request)).ok).toBe(true);
    expect(probes).toEqual({ debug: 2, login: 2 });
    const starts = (await f.logs()).filter(log => log.event === "start");
    expect(starts.at(-1).args).toContain('model_provider="ra-https"');
    expect(starts.at(-1).args.some((arg: string) => arg.startsWith("model_catalog_json="))).toBe(true);

    now += 30_000;
    expect((await llm.complete(request)).ok).toBe(true);
    expect(probes).toEqual({ debug: 2, login: 2 });

    resetCodexProbes();
    offline = true;
    expect((await llm.complete(request)).ok).toBe(true);
    expect(probes).toEqual({ debug: 3, login: 3 });
    resetCodexProbes();
    offline = false;
    expect((await llm.complete(request)).ok).toBe(true);
    expect(probes).toEqual({ debug: 4, login: 4 });
  } finally {
    clock.mockRestore();
    resetCodexProbes();
  }
});

test.skipIf(process.platform === "win32")("Codex：明确未登录时不执行模型命令，登录失败只缓存 30 秒", async () => {
  resetCodexProbes();
  const f = await fixture("codex-cli", "no-login"), commands: string[] = [], failure: string[] = [];
  let now = Date.now();
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const context: BackendContext = {
    cwd: f.dir, req: request, config: { provider: "codex-cli", model: "synthetic-model" }, timeoutMs: 250,
    metrics: { inputTokens: null, outputTokens: null, outputChars: 0 },
    spawn: (command, args, options) => { commands.push(args[0]!); return f.spawn(command, args, options); },
    observer: { request: () => {}, response: () => {}, failure: detail => failure.push(detail) },
  };
  try {
    for (const advance of [0, 29_999, 1]) {
      now += advance;
      await expect(codexCLI(context)).rejects.toMatchObject({ code: "cli_not_logged_in" });
    }
    expect(commands).toEqual(["login", "login"]);
    expect(failure).toEqual(Array(3).fill("codex login status: Not logged in"));
    resetCodexProbes();
    await expect(codexCLI(context)).rejects.toMatchObject({ code: "cli_not_logged_in" });
    expect(commands).toEqual(["login", "login", "login"]);
  } finally {
    clock.mockRestore();
    resetCodexProbes();
  }
});

for (const mode of ["expired-network", "expired-timeout"]) {
  test.skipIf(process.platform === "win32")(`Codex：执行时登录失效，${mode} 后重新查到未登录`, async () => {
    resetCodexProbes();
    const f = await fixture("codex-cli", mode);
    try {
      expect(await f.llm.complete({ ...request, timeoutMs: 250 })).toMatchObject({ ok: false, error: "cli_not_logged_in" });
      expect((await f.logs()).filter(entry => entry.event === "start")).toHaveLength(1);
    } finally { resetCodexProbes(); }
  });
}

test.skipIf(process.platform === "win32")("Codex：自定义默认提供商地址也允许未登录执行", async () => {
  resetCodexProbes();
  const f = await fixture("codex-cli", "no-login");
  const home = join(f.dir, "codex-home");
  await Bun.write(join(home, "config.toml"), 'openai_base_url = "https://synthetic.invalid/v1"');
  process.env.CODEX_HOME = home;
  try {
    expect(await f.llm.complete(request)).toMatchObject({ ok: true });
    const [start] = await f.logs();
    expect(start.args).toContain('openai_base_url="https://synthetic.invalid/v1"');
    expect(start.args.join(" ")).not.toContain("ra-https");
  } finally { resetCodexProbes(); }
});

// 回归（2026-11-27）：用户的 codex 走 config.toml 里自己的中转站，终端里正常，Tacit 加了 --ignore-user-config 后调用失败。
test.skipIf(process.platform === "win32")("Codex：沿用用户 config.toml 里选的连接，其余用户配置仍不加载", async () => {
  resetCodexProbes();
  const f = await fixture("codex-cli", "no-login");
  const home = join(f.dir, "codex-home");
  await Bun.write(join(home, "config.toml"), `profile = "work"
model_reasoning_effort = "xhigh"
cli_auth_credentials_store = "keyring"
[profiles.work]
model_provider = "relay"
[model_providers.relay]
name = "Synthetic relay"
base_url = "https://relay.example.invalid/v1"
wire_api = "responses"
env_key = "SYNTHETIC_RELAY_KEY"
http_headers = { "X-Synthetic" = "1", "x y" = "2" }
[mcp_servers.synthetic]
command = "/nonexistent"
`);
  process.env.CODEX_HOME = home;
  expect((await f.llm.complete(request)).ok).toBe(true);
  const [start] = await f.logs();
  expect(start.args).toContain("--ignore-user-config");
  expect(start.args).toContain('model_provider="relay"');
  expect(start.args).toContain('model_providers.relay={name="Synthetic relay",base_url="https://relay.example.invalid/v1",wire_api="responses",env_key="SYNTHETIC_RELAY_KEY",http_headers={X-Synthetic="1","x y"="2"}}');
  expect(start.args).toContain('cli_auth_credentials_store="keyring"');
  // 用户自己的 provider 优先，不再套只走 HTTPS 的 ChatGPT provider；MCP 和推理强度不带过去。
  expect(start.args.join(" ")).not.toContain("ra-https");
  expect(start.args.join(" ")).not.toContain("mcp_servers");
  expect(start.args.join(" ")).not.toContain("xhigh");
  resetCodexProbes();
});

test("CLI 环境：带上安装时记下的代理和 CODEX_HOME，不带中转站变量", () => {
  const env = cliEnv({ HOME: "/h", PATH: "/p", ANTHROPIC_BASE_URL: "https://relay.example.invalid", OPENAI_API_KEY: "synthetic",
    https_proxy: "http://127.0.0.1:1", TACIT_CLI_ENV: JSON.stringify({ https_proxy: "http://127.0.0.1:2", ALL_PROXY: "socks5://127.0.0.1:3", CODEX_HOME: "/c", OPENAI_API_KEY: "x" }) }, noSystemProxy);
  expect(env).toEqual({ HOME: "/h", PATH: "/p", https_proxy: "http://127.0.0.1:1", ALL_PROXY: "socks5://127.0.0.1:3", CODEX_HOME: "/c", NO_PROXY: noSystemProxy.NO_PROXY, CI: "1" });
  expect(cliEnv({ HOME: "/h", TACIT_CLI_ENV: "{" }, noSystemProxy)).toEqual({ HOME: "/h", NO_PROXY: noSystemProxy.NO_PROXY, CI: "1" });
});

test("Claude structured_output 为 null 时允许简介回退", async () => {
  const f = await fixture("claude-cli", "brief-null");
  const result = await f.llm.complete(briefRequest);
  expect(result.ok && result.data).toEqual({ brief: briefSentence });
  const strict = await f.llm.complete(request);
  expect(!strict.ok && strict.error).toBe("schema_mismatch");
});

for (const provider of ["claude-cli", "codex-cli"]) {
  test.skipIf(process.platform === "win32")(`${provider}：简略版接受包装过的纯文本，超长仍校验并重试一次`, async () => {
    const plain = await fixture(provider, "brief");
    const result = await plain.llm.complete(briefRequest);
    expect(result.ok && result.data).toEqual({ brief: briefSentence });
    const strict = await plain.llm.complete(request);
    expect(!strict.ok && strict.error).toBe(provider === "claude-cli" ? "schema_mismatch" : "invalid_json");

    const long = await fixture(provider, "brief-long");
    const rejected = await long.llm.complete(briefRequest);
    expect(!rejected.ok && rejected.error).toBe("schema_mismatch");
    const starts = (await long.logs()).filter(entry => entry.event === "start");
    expect(starts).toHaveLength(2);
    expect(JSON.parse(starts[1].stdin).prompt).toContain("/brief must NOT have more than 200 characters");
  });

  for (const mode of ["json", "schema", "exit"]) test.skipIf(process.platform === "win32")(`${provider}：${mode} 失败也只写一行 usage`, async () => {
    const f = await fixture(provider, mode);
    const result = await f.llm.complete(request);
    expect(result.ok).toBe(false); expect(f.rows).toHaveLength(1); expect(f.rows[0]!.ok).toBe(0);
    if (!result.ok) {
      expect(result.error).not.toContain(request.prompt);
      expect(result.error.length).toBeLessThan(600);
      if (mode === "json") expect(result.error).toBe("invalid_json");
      if (mode === "schema") expect(result.error).toBe("schema_mismatch");
    }
    if (provider === "codex-cli") {
      const start = (await f.logs())[0]; const file = start.args[start.args.indexOf("--output-schema") + 1];
      expect(await Bun.file(file).exists()).toBe(false);
      await expect(stat(dirname(file))).rejects.toThrow();
    }
  });
  test.skipIf(process.platform === "win32")(`${provider}：超时确实杀死进程`, async () => {
    const f = await fixture(provider, "timeout");
    const result = await f.llm.complete({ ...request, timeoutMs: 250 });
    expect(result.ok).toBe(false); if (!result.ok) expect(result.error).toBe("timeout");
    const [start] = await f.logs();
    // 等待操作系统回收子进程，再核验 PID；不是仅检查返回值。
    for (let i = 0; i < 50; i++) {
      try { process.kill(start.pid, 0); } catch { break; }
      await Bun.sleep(10);
    }
    expect(() => process.kill(start.pid, 0)).toThrow(); expect(f.rows).toHaveLength(1);
    if (provider === "codex-cli") await expect(stat(dirname(start.args[start.args.indexOf("--output-schema") + 1]))).rejects.toThrow();
  });
}

test.skipIf(process.platform === "win32")("Claude 不把包含提示词的 stderr 写入错误或 usage（含超过截断长度的输入）", async () => {
  const f = await fixture("claude-cli", "echo");
  for (const prompt of [request.prompt, "synthetic-private-prompt ".repeat(100)]) {
    const result = await f.llm.complete({ ...request, prompt });
    expect(result.ok).toBe(false); expect(JSON.stringify([result, f.rows])).not.toContain(prompt.slice(0, 20));
  }
});

test.skipIf(process.platform === "win32")("Claude 外层失败不能因含 structured_output 而成功", async () => {
  const f = await fixture("claude-cli", "envelope");
  expect((await f.llm.complete(request)).ok).toBe(false); expect(f.rows[0]!.ok).toBe(0);
});

test("整理结果标记实际读取的模型配置，失效配置不能命中旧结果", async () => {
  const { dir, llm } = await fixture("codex-cli");
  const initial = await llm.summaryModelKey();
  expect(initial).toMatch(/^[a-f0-9]{64}$/);
  expect(await llm.complete({ ...request, task: "project" })).toMatchObject({ ok: true, summaryModelKey: initial });
  await configure(dir, "codex-cli", { model: "synthetic-second" });
  const next = await llm.summaryModelKey();
  expect(next).not.toBe(initial);
  expect(await llm.complete({ ...request, task: "thread_brief" })).toMatchObject({ ok: true, summaryModelKey: next });
  await configure(dir, "invalid");
  expect(await llm.summaryModelKey()).toBeNull();
});

test.skipIf(process.platform === "win32")("并发调用跨 createLLM 实例串行，失败之后继续处理", async () => {
  const f = await fixture();
  const other = createLLM({ dataDir: f.dir, spawn: f.spawn, recordUsage: row => { f.rows.push(row); } });
  const results = await Promise.all([f.llm.complete(request), other.complete(request)]);
  expect(results.every(r => r.ok)).toBe(true);
  expect((await f.logs()).map(l => l.event)).toEqual(["start", "end", "start", "end"]);
  expect(f.rows).toHaveLength(2); expect(f.rows[0]!.id).not.toBe(f.rows[1]!.id);
  await configure(f.dir, "invalid"); expect((await f.llm.complete(request)).ok).toBe(false);
  await configure(f.dir, "claude-cli"); expect((await f.llm.complete(request)).ok).toBe(true);
  expect(f.rows).toHaveLength(4);
});

test.skipIf(process.platform === "win32")("配置和 schema 失败也记录用量，错误不带 schema 正文", async () => {
  const f = await fixture();
  expect((await f.llm.complete({ ...request, schema: { type: "synthetic-invalid" } })).ok).toBe(false);
  expect((await f.llm.complete({ ...request, timeoutMs: 300_001 })).ok).toBe(false);
  expect(f.rows).toHaveLength(2); expect((await readdir(f.dir)).includes("calls.jsonl")).toBe(false);
});

test.skipIf(process.platform === "win32")("usage 回调失败明确返回失败，队列仍可继续", async () => {
  const f = await fixture(); let calls = 0;
  const llm = createLLM({ dataDir: f.dir, spawn: f.spawn, recordUsage() { calls++; throw new Error("synthetic"); } });
  const result = await llm.complete(request); expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toBe("usage_record_failed");
  expect(calls).toBe(1); expect((await f.llm.complete(request)).ok).toBe(true);
});

test("HTTP 的 key 读取也受总超时约束，超时后不会发出延迟请求", async () => {
  const dir = await directory(); await configure(dir, "anthropic");
  const rows: UsageRow[] = []; let fetched = false, resolveKey!: (key: string) => void;
  globalThis.fetch = (async () => { fetched = true; return Response.json({}); }) as unknown as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => new Promise(resolve => { resolveKey = resolve; }), recordUsage: row => { rows.push(row); } });
  const result = await llm.complete({ ...request, timeoutMs: 30 });
  expect(result.ok).toBe(false); if (!result.ok) expect(result.error).toBe("timeout");
  resolveKey("synthetic-key"); await Bun.sleep(0);
  expect(fetched).toBe(false); expect(rows).toHaveLength(1);
});

for (const provider of ["anthropic", "openai-compatible"]) {
  test(`${provider}：HTTP 请求格式、注入 key 和 token 用量`, async () => {
    const dir = await directory(); await configure(dir, provider, { base_url: "https://synthetic.invalid/v1/" });
    const rows: UsageRow[] = [], reads: string[] = [];
    globalThis.fetch = (async (url: any, options: any) => {
      expect(String(url)).toBe(`https://synthetic.invalid/v1/${provider === "anthropic" ? "messages" : "chat/completions"}`);
      expect(options.redirect).toBe("error"); expect(options.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(options.body); expect(body.model).toBe("synthetic-model");
      if (provider === "anthropic") {
        expect(options.headers["x-api-key"]).toBe("synthetic-key"); expect(options.headers["anthropic-version"]).toBe("2023-06-01");
        expect(body.system).toBe(request.system); expect(body.messages[0].content).toBe(request.prompt);
        expect(body.tools[0].input_schema).toEqual(schema); expect(body.tool_choice).toEqual({ type: "tool", name: "emit_result" });
        return Response.json({ stop_reason: "tool_use", content: [{ type: "tool_use", name: "emit_result", input: { text: "hello" } }], usage: { input_tokens: 1, cache_read_input_tokens: 2, cache_creation_input_tokens: 1, output_tokens: 2 } });
      }
      expect(options.headers.authorization).toBe("Bearer synthetic-key");
      expect(body.messages[0].role).toBe("system"); expect(body.messages[0].content.startsWith(request.system)).toBe(true);
      expect(body.messages[0].content).toContain(JSON.stringify(schema));
      expect(body.messages[1]).toEqual({ role: "user", content: request.prompt });
      expect(body.response_format).toEqual({ type: "json_schema", json_schema: { name: "result", strict: true, schema } });
      return Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"text":"hello"}' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } });
    }) as typeof fetch;
    const llm = createLLM({ dataDir: dir, readKey: p => { reads.push(p); return "synthetic-key"; }, recordUsage: row => { rows.push(row); } });
    expect((await llm.complete(request)).ok).toBe(true); expect(reads).toEqual([provider]);
    expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ ok: 1, input_tokens: 4, output_tokens: 2, output_chars: 16 });
  });
  test(`${provider}：HTTP 状态、非法 JSON、schema、截断和超时均失败`, async () => {
    const dir = await directory(); await configure(dir, provider);
    const rows: UsageRow[] = [];
    const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: row => { rows.push(row); } });
    for (const mode of ["status", "json", "schema", "truncated", "timeout"]) {
      globalThis.fetch = (async (_url: any, opts: any) => {
        if (mode === "status") return new Response(request.prompt, { status: 401 });
        if (mode === "json") return new Response("bad json");
        if (mode === "timeout") return new Promise((_, reject) => opts.signal.addEventListener("abort", () => reject(new Error("aborted"))));
        return provider === "anthropic" ? Response.json({ stop_reason: mode === "truncated" ? "max_tokens" : "tool_use", content: [{ type: "tool_use", name: "emit_result", input: { text: 42 } }] }) : Response.json({ choices: [{ finish_reason: mode === "truncated" ? "length" : "stop", message: { content: '{"text":42}' } }] });
      }) as typeof fetch;
      const result = await llm.complete({ ...request, timeoutMs: 50 });
      expect(result.ok).toBe(false); if (!result.ok) {
        expect(result.error).not.toContain(request.prompt);
        if (provider === "anthropic" && mode === "truncated") expect(result.error).toBe("schema_mismatch");
      }
    }
    expect(rows).toHaveLength(5); expect(rows.every(r => r.ok === 0)).toBe(true);
  });
}

for (const provider of ["anthropic", "openai-compatible"] as const) {
  test(`${provider}: truncated conversation output gets one explicit shorter-output retry`, async () => {
    const dir = await directory();
    await configure(dir, provider, { base_url: "https://summary.synthetic.invalid/v1" });
    const prompts: string[] = [];
    globalThis.fetch = (async (_url: string, opts: RequestInit) => {
      prompts.push(JSON.parse(String(opts.body)).messages.at(-1).content);
      if (provider === "anthropic") return Response.json({
        stop_reason: prompts.length === 1 ? "max_tokens" : "tool_use",
        content: [{ type: "tool_use", name: "emit_result", input: { text: "trial complete" } }],
      });
      return prompts.length === 1
        ? Response.json({ choices: [{ finish_reason: "length", message: { content: '{"text":' } }] })
        : Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"text":"trial complete"}' } }] });
    }) as typeof fetch;
    const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: () => {} });
    const out = await llm.complete({ ...request, task: "conversation_summary", system: CONVERSATION_SYSTEM_EN });
    expect(out.ok && out.data).toEqual({ text: "trial complete" });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("the output was cut off; make it substantially shorter");
    expect(prompts[1]).toContain("at most one short point");
  });
}

test("English conversation schema retries give a localized format reason", async () => {
  const dir = await directory();
  await configure(dir, "openai-compatible", { base_url: "https://summary.synthetic.invalid/v1" });
  const prompts: string[] = [];
  globalThis.fetch = (async (_url: string, opts: RequestInit) => {
    prompts.push(JSON.parse(String(opts.body)).messages.at(-1).content);
    const content = prompts.length === 1 ? '{"text":42}' : '{"text":"trial complete"}';
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: () => {} });
  const out = await llm.complete({ ...request, task: "conversation_summary", system: CONVERSATION_SYSTEM_EN });
  expect(out.ok && out.data).toEqual({ text: "trial complete" });
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toEndWith("The previous reply did not match the schema: the reply did not match the required format. Return only a matching JSON object.");
});

// 本机模型（Ollama、LM Studio）不需要 key；钥匙串里给中转站的 key 也不能发给本机服务。
test("OpenAI 兼容后端指向本机地址时不读也不发 API key", async () => {
  const dir = await directory(); await configure(dir, "openai-compatible", { base_url: "http://127.0.0.1:11434/v1" });
  const reads: string[] = []; let auth: string | undefined = "unset";
  globalThis.fetch = (async (url: any, options: any) => {
    expect(String(url)).toBe("http://127.0.0.1:11434/v1/chat/completions");
    auth = options.headers.authorization;
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"text":"hello"}' } }] });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: p => { reads.push(p); return "relay-key"; }, recordUsage: () => {} });
  expect((await llm.complete(request)).ok).toBe(true);
  expect(reads).toEqual([]); expect(auth).toBeUndefined();
});

// 回归：CLI 后端曾继承调用方的 ANTHROPIC_BASE_URL 等变量，手动运行时走了中转站（2026-11-08 实测发现）。
test("CLI 后端只继承白名单环境变量", async () => {
  const { cliEnv } = await import("../src/llm/process.ts");
  const env = cliEnv({ HOME: "/h", PATH: "/p", LANG: "zh_CN.UTF-8", ANTHROPIC_BASE_URL: "https://relay.invalid", ANTHROPIC_AUTH_TOKEN: "x", ANTHROPIC_DEFAULT_HAIKU_MODEL: "m", CLAUDE_CODE_SESSION_ID: "s", CLAUDECODE: "1", CMUX_CLAUDE_PID: "1", OPENAI_API_KEY: "k" }, noSystemProxy);
  expect(env).toEqual({ HOME: "/h", PATH: "/p", LANG: "zh_CN.UTF-8", NO_PROXY: noSystemProxy.NO_PROXY, CI: "1" });
});

// 回归：claude -p 把出错原因写在 stdout 的 JSON 里、stderr 为空，曾经只显示"退出失败（1）："（2026-11-08 首次真实运行发现）。
test.skipIf(process.platform === "win32")("Claude 出错原因从 stdout 的 result 取出", async () => {
  const f = await fixture("claude-cli", "limit");
  const r = await f.llm.complete({ tier: "minute", system: "合成", prompt: "合成", schema: { type: "object" } });
  expect(r.ok).toBe(false);
  expect(r.ok ? "" : r.error).toBe("quota");
});

test.each([
  ["Not logged in · Please run /login", "cli_not_logged_in"],
  ["unexpected status 401 Unauthorized: access token expired", "cli_not_logged_in"],
  ["Your access token could not be refreshed. Please log out and sign in again.", "cli_not_logged_in"],
  ["error: unexpected argument '--safe-mode' found\n\nUsage: claude [OPTIONS]", "cli_outdated"],
  ["error: unknown option '--synthetic'\nUsage: codex exec [OPTIONS]", "cli_outdated"],
  ["HTTP 403: The model 'fictional-model' is not supported with this account.", "cli_model_unavailable:403"],
  ["The model `fictional-model` does not exist or you do not have access to it.", "cli_model_unavailable"],
  ["There's an issue with the selected model (fictional-model). It may not exist or you may not have access to it.", "cli_model_unavailable"],
  ["Reconnecting... 2/5: stream disconnected before completion: error sending request", "cli_network"],
  ["proxy connection failed: getaddrinfo ENOTFOUND proxy.synthetic.invalid", "cli_network"],
  ["env: node: No such file or directory", "cli_runtime_missing"],
  ["/bin/sh: node: command not found", "cli_runtime_missing"],
  ["HTTP 401: insufficient_quota; try codex login", "quota:401"],
  ["HTTP 429: too many requests; Reconnecting...", "rate_limited:429"],
  ["HTTP 503: proxy service unavailable", "server_error:503"],
  ["HTTP 403: permission_error", "auth:403"],
])("CLI 错误 %s 归类为 %s", (reason, category) => {
  expect<string>(classifyModelError(reason, "cli_failed")).toBe(category);
});

// 2026-11-25：朋友的 Mac 没装 Claude Code 时，默认模型只报“命令行调用失败”，准备清单说不出缺什么。
test("CLI 命令不存在时归为 cli_missing", async () => {
  const dir = await directory();
  const spawn: Spawn = (_command, args, options) => nodeSpawn(join(dir, "missing-claude"), args, options);
  const llm = createLLM({ dataDir: dir, recordUsage: () => {}, spawn });
  const r = await llm.complete(request);
  expect(r.ok ? "" : r.error).toBe("cli_missing");
});

test.skipIf(process.platform === "win32")("task 在成功和失败用量中保留，未提供时为 NULL", async () => {
  const success = await fixture();
  await success.llm.complete({ ...request, task: "thread_brief" });
  await success.llm.complete(request);
  const failure = await fixture("claude-cli", "schema");
  await failure.llm.complete({ ...request, task: "project_brief" });
  expect(success.rows.map(r => [r.task, r.ok])).toEqual([["thread_brief", 1], [null, 1]]);
  expect(failure.rows.map(r => [r.task, r.ok])).toEqual([["project_brief", 0]]);
});

for (const mode of ["codex-error", "codex-echo"]) test.skipIf(process.platform === "win32")(`Codex JSONL 失败诊断：${mode}`, async () => {
  resetCodexProbes();
  const f = await fixture("codex-cli", mode);
  const result = await f.llm.complete(request);
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error).toBe(mode === "codex-error" ? "rate_limited:429" : "cli_failed");
    expect(result.error).not.toContain(request.prompt);
    expect(f.rows[0]!.error).toBe(result.error);
  }
});

// 2026-11-18：MiniMax 经 Anthropic 兼容接口时不强制 maxLength，当天概述超长导致整次作废。
test("HTTP 后端输出不合 schema 时带上不合格位置重试一次，用量合计", async () => {
  const dir = await directory(); await configure(dir, "anthropic", { base_url: "https://synthetic.invalid/v1" });
  const limited = { type: "object", properties: { text: { type: "string", maxLength: 5 } }, required: ["text"], additionalProperties: false };
  const prompts: string[] = [], rows: UsageRow[] = [];
  globalThis.fetch = (async (_url: any, options: any) => {
    const body = JSON.parse(options.body); prompts.push(body.messages[0].content);
    const text = prompts.length === 1 ? "超过五个字的合成结果" : "合成结果";
    return Response.json({ stop_reason: "tool_use", content: [{ type: "tool_use", name: "emit_result", input: { text } }], usage: { input_tokens: 10, output_tokens: 3 } });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: row => { rows.push(row); } });
  const result = await llm.complete<{ text: string }>({ ...request, schema: limited });
  expect(result.ok && result.data.text).toBe("合成结果");
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("/text must NOT have more than 5 characters");
  expect(prompts[1]).not.toContain("超过五个字");
  expect(rows[0]).toMatchObject({ ok: 1, input_tokens: 20, output_tokens: 6 });
});

// 2026-11-25：当天概述超字数时只说“超长”，模型不知道删多少，重试后照样超，概述三分之二被丢弃。
test("通过 schema 后 recheck 报问题时带上原因重试一次，重试不合 schema 时用第一次的", async () => {
  const dir = await directory(); await configure(dir, "openai-compatible", { base_url: "https://recheck.synthetic.invalid/v1" });
  const schema = { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false };
  const recheck = (value: unknown) => (value as { text: string }).text.length > 4 ? "text 约 9 字，需要删掉至少 5 字" : null;
  // 第二次合格就用第二次；不合 schema、截断出错、仍不合 recheck 都留用第一次，两次用量都记上。
  for (const [second, expected] of [['{"text":"合成"}', "合成"], ['{"wrong":1}', "超过四个字的合成"], ["{", "超过四个字的合成"], ['{"text":"仍然超过四个字"}', "超过四个字的合成"]] as const) {
    const prompts: string[] = [], rows: UsageRow[] = [];
    globalThis.fetch = (async (_url: any, options: any) => {
      prompts.push(JSON.parse(options.body).messages.at(-1).content);
      const content = prompts.length === 1 ? '{"text":"超过四个字的合成"}' : second;
      return Response.json({ choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 4, completion_tokens: 2 } });
    }) as typeof fetch;
    const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: row => { rows.push(row); } });
    const result = await llm.complete<{ text: string }>({ ...request, schema, recheck });
    expect(result.ok && result.data.text).toBe(expected);
    expect(rows[0]).toMatchObject({ ok: 1, input_tokens: 8, output_tokens: 4 });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("上一次输出：text 约 9 字，需要删掉至少 5 字。");
  }
});

// 2026-11-18：设置页填了完整接口地址导致 404；MiniMax 不读 response_format，M3 把 <think> 写进正文。
test("OpenAI 兼容：地址末尾的接口路径去掉，正文开头的 <think> 去掉", async () => {
  const dir = await directory(); await configure(dir, "openai-compatible", { base_url: "https://synthetic.invalid/v1/chat/completions/" });
  const urls: string[] = [];
  globalThis.fetch = (async (url: any) => {
    urls.push(String(url));
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: '<think>先想想合成结果</think>\n{"text":"hello"}' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: () => {} });
  const result = await llm.complete<{ text: string }>(request);
  expect(result.ok && result.data.text).toBe("hello");
  expect(urls).toEqual(["https://synthetic.invalid/v1/chat/completions"]);
});

test("OpenAI 兼容：只有简略版接收纯文本，结构错误和字数限制仍生效", async () => {
  const dir = await directory(); await configure(dir, "openai-compatible", { base_url: "https://brief.synthetic.invalid/v1" });
  let content = briefSentence;
  const prompts: string[] = [];
  globalThis.fetch = (async (_url: unknown, options: RequestInit) => {
    prompts.push(JSON.parse(String(options.body)).messages.at(-1).content);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content, reasoning_content: "合成思考" } }] });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: () => {} });
  for (const reply of [briefSentence, wrappedBrief, JSON.stringify(briefSentence)]) {
    content = reply;
    const result = await llm.complete(briefRequest);
    expect(result.ok && result.data).toEqual({ brief: briefSentence });
  }
  expect(prompts).toHaveLength(3);

  content = briefSentence;
  const strict = await llm.complete(request);
  expect(!strict.ok && strict.error).toBe("invalid_json");
  content = '{"brief":';
  const malformed = await llm.complete(briefRequest);
  expect(!malformed.ok && malformed.error).toBe("invalid_json");
  expect(prompts).toHaveLength(5);

  content = "字".repeat(201);
  const rejected = await llm.complete(briefRequest);
  expect(!rejected.ok && rejected.error).toBe("schema_mismatch");
  expect(prompts).toHaveLength(7);
  expect(prompts[6]).toContain("/brief must NOT have more than 200 characters");
});

test("Anthropic 兼容：仅允许简略版在正常结束时接收文本块", async () => {
  const dir = await directory(); await configure(dir, "anthropic", { base_url: "https://brief.synthetic.invalid/v1" });
  let stopReason = "end_turn";
  globalThis.fetch = (async () => Response.json({
    stop_reason: stopReason,
    content: [{ type: "thinking", thinking: "合成思考" }, { type: "text", text: briefSentence }],
  })) as unknown as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: () => {} });
  const result = await llm.complete(briefRequest);
  expect(result.ok && result.data).toEqual({ brief: briefSentence });
  const strict = await llm.complete(request);
  expect(!strict.ok && strict.error).toBe("schema_mismatch");
  stopReason = "max_tokens";
  const truncated = await llm.complete(briefRequest);
  expect(!truncated.ok && truncated.error).toBe("schema_mismatch");
});

// 2026-11-18：MiniMax 解析不了 response_format 里的 "type":["string","null"]，整次 400。
test("OpenAI 兼容服务拒收 response_format 时重发，只对同一地址的同一个模型记住降级", async () => {
  const base_url = "https://no-format.synthetic.invalid/v1";
  const dir = await directory(); await configure(dir, "openai-compatible", { base_url });
  const sent: boolean[] = [];
  globalThis.fetch = (async (_url: any, options: any) => {
    const body = JSON.parse(options.body); sent.push("response_format" in body);
    if (body.model !== "strict-synthetic" && "response_format" in body) return new Response("invalid params", { status: 400 });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"text":"hello"}' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: () => {} });
  expect((await llm.complete(request)).ok).toBe(true);
  expect((await llm.complete(request)).ok).toBe(true);
  await configure(dir, "openai-compatible", { base_url, model: "strict-synthetic" });
  expect((await llm.complete(request)).ok).toBe(true);
  expect(sent).toEqual([true, false, false, true]);
});

// 2026-11-18：错误信息只带状态码时，MiniMax 的余额不足等错误认不出是额度问题，每轮都会接着调用。
test("HTTP 错误带上服务的错误类别（不带 message），额度和频率限制能被识别", async () => {
  const dir = await directory(); await configure(dir, "openai-compatible", { base_url: "https://errors.synthetic.invalid/v1" });
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: () => {} });
  const replies = [
    () => new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: `回显 ${request.prompt}` } }), { status: 429 }),
    () => Response.json({ base_resp: { status_code: 1008, status_msg: "insufficient balance" } }),
  ];
  const errors: string[] = [];
  for (const reply of replies) {
    globalThis.fetch = (async (_url: any) => reply()) as typeof fetch;
    const result = await llm.complete(request);
    if (!result.ok) errors.push(result.error);
  }
  expect(errors).toEqual(["rate_limited:429", "quota:200"]);
});

// 2026-11-18：MiniMax 在只收已有编号或 null 的位置填 ""、加多余字段、列表超长，整次作废后要重试。
test("HTTP 输出校验前按 schema 修补小偏差，不改文字内容", async () => {
  const assign = { type: "object", additionalProperties: false, required: ["items"], properties: { items: { type: "array", maxItems: 2, items: {
    type: "object", additionalProperties: false, required: ["thread_id", "title"],
    properties: { thread_id: { type: ["string", "null"], enum: [null, "t1"] }, title: { type: "string", maxLength: 4 } } } } } };
  const dir = await directory(); await configure(dir, "openai-compatible", { base_url: "https://repair.synthetic.invalid/v1" });
  let sent = 0;
  globalThis.fetch = (async (_url: any) => {
    sent++;
    const content = JSON.stringify({ items: [{ thread_id: "", title: "合成", is_new: true }, { thread_id: "t1", title: "合成二" }, { thread_id: null, title: "多余" }], note: "多余字段" });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content } }], usage: { prompt_tokens: 4, completion_tokens: 2 } });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: () => {} });
  const result = await llm.complete<any>({ ...request, schema: assign });
  expect(result.ok && result.data).toEqual({ items: [{ thread_id: null, title: "合成" }, { thread_id: "t1", title: "合成二" }] });
  expect(sent).toBe(1);
  expect(repairToSchema({ title: "超过四个字的标题" }, { type: "object", properties: { title: { type: "string", maxLength: 4 } } })).toEqual({ title: "超过四个字的标题" });
});

test("API connection failures identify the selected proxy or direct target without credentials", async () => {
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const address = listener.url.host;
  await listener.stop(true);
  const proxy = `http://synthetic-user:synthetic-pass@${address}`;
  const saved = process.env.https_proxy;
  process.env.https_proxy = proxy;
  try {
    const details: string[] = [];
    const call = (base_url: string) => httpComplete({
      cwd: "", req: request, config: { provider: "openai-compatible", model: "synthetic-model", base_url },
      timeoutMs: 1_000, metrics: { inputTokens: null, outputTokens: null, outputChars: 0 },
      spawn: nodeSpawn, observer: { request: () => {}, response: () => {}, failure: detail => details.push(detail) },
    }, () => "synthetic-key");
    await expect(call("https://model.example.invalid/v1")).rejects.toMatchObject({ code: "network" });
    await expect(call(`http://${address}/v1`)).rejects.toMatchObject({ code: "network" });
    expect(details).toEqual([
      `Could not connect to proxy ${address}.`, `Could not connect to model service at ${address}.`,
    ]);
  } finally {
    if (saved === undefined) delete process.env.https_proxy; else process.env.https_proxy = saved;
  }
});

// 2026-12-05：MiniMax 用 422 “input new_sensitive (1026)” 拦下一段内容，被当成“请检查模型名和地址”。手机端跑同一份样例。
test.each(refusalCases)("内容审核样例：$name", async ({ status, body, refused }) => {
  const dir = await directory(); await configure(dir, "openai-compatible", { base_url: "https://review.synthetic.invalid/v1" });
  globalThis.fetch = (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const result = await createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage: () => {} }).complete(request);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.startsWith("content_refused")).toBe(refused);
});

for (const sample of presetRequestCases) {
  test(`OpenAI 整理参数：${sample.base_url} / ${sample.model}`, async () => {
    const dir = await directory();
    await configure(dir, "openai-compatible", { base_url: sample.base_url, model: sample.model });
    let calls = 0;
    globalThis.fetch = (async (_url: unknown, options: RequestInit) => {
      calls++;
      const { model, messages, ...parameters } = JSON.parse(String(options.body));
      expect(model).toBe(sample.model);
      expect(messages[0].content).toContain(JSON.stringify(schema));
      if (!("response_format" in sample.parameters)) {
        if (sample.omit_response_format) expect(parameters.response_format).toBeUndefined();
        else expect(parameters.response_format?.type).toBe("json_schema");
        delete parameters.response_format;
      }
      expect(parameters).toEqual(sample.parameters);
      return Response.json({ choices: [{ finish_reason: "stop", message: {
        content: '{"text":"synthetic answer"}', reasoning_content: '{"text":"synthetic thinking"}',
      } }] });
    }) as typeof fetch;
    const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage() {} });
    expect(await llm.complete(request)).toMatchObject({ ok: true, data: { text: "synthetic answer" } });
    expect(calls).toBe(1);
  });
}

const bailianBase = "https://example-42.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";
test.each([
  { base_url: "https://api.deepseek.com", model: "deepseek-flash", options: { thinking: { type: "disabled" } } },
  { base_url: bailianBase, model: "qwen-flash", options: { enable_thinking: false } },
  { base_url: bailianBase, model: "qwen-plus", options: { enable_thinking: false } },
])("$model 连接测试和整理首次请求都用 JSON 对象，仍在本地校验结构", async ({ base_url, model, options }) => {
  const dir = await directory();
  await configure(dir, "openai-compatible", { base_url, model });
  const sent: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url, options) => {
    const body = JSON.parse(String(options?.body));
    sent.push(body);
    if (body.response_format?.type !== "json_object") return new Response("invalid params", { status: 400 });
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: sent.length === 2 ? '{"wrong":true}' : '{"text":"ok"}' } }] });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage() {} });
  expect(await llm.complete({ ...request, task: "connection_test" })).toMatchObject({ ok: true });
  expect(sent).toHaveLength(1);
  expect(await llm.complete(request)).toMatchObject({ ok: true, data: { text: "ok" } });
  expect(sent).toHaveLength(3);
  for (const body of sent) {
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(JSON.stringify(body.messages)).toContain("JSON");
  }
  expect(Object.keys(sent[0]).sort()).toEqual(["messages", "model", "response_format"]);
  expect(sent[1]).toMatchObject(options);
});

test("百炼能按 JSON Schema 输出的型号继续收到严格结构", async () => {
  const dir = await directory();
  await configure(dir, "openai-compatible", { base_url: bailianBase, model: "qwen3.7-flash" });
  const formats: unknown[] = [];
  globalThis.fetch = (async (_url, options) => {
    formats.push(JSON.parse(String(options?.body)).response_format);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"text":"ok"}' } }] });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage() {} });
  expect(await llm.complete(request)).toMatchObject({ ok: true });
  expect(formats).toEqual([{ type: "json_schema", json_schema: { name: "result", strict: true, schema } }]);
});

test("OpenAI 连接测试继续用原有请求参数", async () => {
  const dir = await directory();
  await configure(dir, "openai-compatible", { base_url: "https://api.moonshot.cn/v1", model: "kimi-k3.1-pro" });
  globalThis.fetch = (async (_url: unknown, options: RequestInit) => {
    const body = JSON.parse(String(options.body));
    expect(Object.keys(body)).toEqual(["model", "messages", "response_format"]);
    return Response.json({ choices: [{ finish_reason: "stop", message: { content: '{"text":"synthetic answer"}' } }] });
  }) as typeof fetch;
  const llm = createLLM({ dataDir: dir, readKey: () => "synthetic-key", recordUsage() {} });
  expect(await llm.complete({ ...request, task: "connection_test" })).toMatchObject({ ok: true });
});

test("Codex vision pins ChatGPT, ignores relay overrides and keeps the response in memory", async () => {
  resetCodexProbes();
  const f = await fixture("codex-cli");
  await writeFile(join(f.dir, "config.toml"), 'model_provider="relay"\n[model_providers.relay]\nbase_url="https://example.org/v1"');
  const ctx: BackendContext = {
    cwd: f.dir, req: request, config: { provider: "codex-cli", model: "synthetic-model" },
    env: { ...process.env, CODEX_HOME: f.dir }, timeoutMs: 5000, spawn: f.spawn,
    metrics: { inputTokens: null, outputTokens: null, outputChars: 0 },
  };
  try {
    expect(await codexCLI(ctx, "chart.png")).toEqual({ text: "hello" });
    const args = (await f.logs())[0].args as string[];
    expect(args[args.indexOf("--image") + 1]).toBe("chart.png");
    expect(args).toContain("--ephemeral");
    expect(args).toContain("--ignore-user-config");
    expect(args.join(" ")).toContain("https://chatgpt.com/backend-api/codex");
    expect(args.join(" ")).not.toContain("example.org");
    expect(args).not.toContain("-o");
    resetCodexProbes();
    const api = await fixture("codex-cli", "nocatalog");
    await expect(codexCLI({ ...ctx, spawn: api.spawn }, "chart.png")).rejects.toMatchObject({ code: "cli_not_logged_in" });
  } finally { resetCodexProbes(); }
});
