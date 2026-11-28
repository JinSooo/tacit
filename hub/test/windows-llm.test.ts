import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { findWindowsCommand, windowsCommand } from "../src/llm/windows-command.ts";
import { cliEnv, run } from "../src/llm/process.ts";
import type { BackendContext } from "../src/llm/types.ts";
import { decodeWindowsOutput } from "../src/llm/windows-output.ts";
import { claudeCLI } from "../src/llm/claude-cli.ts";
import { codexCLI, resetCodexProbes } from "../src/llm/codex-cli.ts";

const env = {
  Path: 'C:\\Tools;"D:\\Tools and SDK"',
  PATHEXT: ".CMD;.EXE;.BAT",
  USERPROFILE: "C:\\Users\\Fixture",
  APPDATA: "C:\\Users\\Fixture\\AppData\\Roaming",
  LOCALAPPDATA: "C:\\Users\\Fixture\\AppData\\Local",
  SystemRoot: "C:\\Windows",
  ComSpec: "C:\\Windows\\System32\\cmd.exe",
};

test("Windows CLI 查找遵循 PATH 与 PATHEXT 顺序，再找原生安装和 npm", () => {
  const files = new Set([
    "C:\\Tools\\claude.CMD", "C:\\Tools\\claude.EXE", "D:\\Tools and SDK\\codex.EXE",
    env.USERPROFILE + "\\.local\\bin\\claude.exe", env.APPDATA + "\\npm\\claude.cmd",
    env.LOCALAPPDATA + "\\Programs\\OpenAI\\Codex\\bin\\codex.exe",
  ]);
  const isFile = (file: string) => files.has(file);
  expect(findWindowsCommand("claude", env, isFile)).toBe("C:\\Tools\\claude.CMD");
  expect(findWindowsCommand("codex", env, isFile)).toBe("D:\\Tools and SDK\\codex.EXE");
  expect(findWindowsCommand("claude", { ...env, Path: "" }, isFile)).toBe(env.USERPROFILE + "\\.local\\bin\\claude.exe");
  files.delete(env.USERPROFILE + "\\.local\\bin\\claude.exe");
  expect(findWindowsCommand("claude", { ...env, Path: "" }, isFile)).toBe(env.APPDATA + "\\npm\\claude.cmd");
  expect(findWindowsCommand("codex", { ...env, Path: "" }, isFile)).toBe(env.LOCALAPPDATA + "\\Programs\\OpenAI\\Codex\\bin\\codex.exe");
  expect(findWindowsCommand("codex", {}, isFile)).toBeNull();
});

test("Windows 保留 CLI 登录所需环境并转义批处理命令的路径、空串、引号和元字符", () => {
  const args = ["", "a & b", '"%X%!"', "C:\\Tail\\"];
  expect(windowsCommand("C:\\Tools\\codex.exe", args, env)).toEqual({ command: "C:\\Tools\\codex.exe", args });
  expect(windowsCommand("D:\\Tools and SDK\\claude.bat", args, env)).toEqual({
    command: env.ComSpec, windowsVerbatimArguments: true,
    args: ["/d", "/s", "/v:off", "/c", String.raw`"D:\Tools^ and^ SDK\claude.bat ^^^"^^^" ^^^"a^^^ ^^^&^^^ b^^^" ^^^"\^^^"^^^%X^^^%^^^!\^^^"^^^" ^^^"C:\Tail\\^^^""`],
  });
  expect(windowsCommand(env.APPDATA + "\\npm\\claude.cmd", ["&"], env).args[4]).toEndWith(' ^^^"^^^&^^^""');
  expect(() => windowsCommand("C:\\Tools\\claude.cmd", ["bad\nline"], env)).toThrow();
  expect(cliEnv({ ...env, ANTHROPIC_BASE_URL: "https://ignored.example" }, {}, "win32"))
    .toEqual({ ...env, NO_PROXY: "", CI: "1" });
});

function context(spawnFake: BackendContext["spawn"]): BackendContext {
  return {
    cwd: process.cwd(), platform: "win32", env, isFile: file => file === "C:\\Tools\\claude.CMD", spawn: spawnFake,
    req: { tier: "minute", system: "system", prompt: "prompt", schema: {} },
    config: { provider: "claude-cli", model: "fixture" },
    metrics: { outputChars: 0, inputTokens: null, outputTokens: null }, timeoutMs: 1000,
  };
}

test("Windows 批处理通过 cmd 启动且 stdin 读完即关闭，错误类别沿用 CLI 口径", async () => {
  for (const [message, code] of [
    ["'node' is not recognized as an internal or external command", "cli_runtime_missing"],
    ["'node' 不是内部或外部命令，也不是可运行的程序", "cli_runtime_missing"],
    ["Not logged in", "cli_not_logged_in"],
    ["error: unknown option '--safe-mode'", "cli_outdated"],
  ]) {
    const ctx = context((command, args, options) => {
      expect(command).toBe(env.ComSpec);
      expect(args.slice(0, 4)).toEqual(["/d", "/s", "/v:off", "/c"]);
      expect(options.windowsVerbatimArguments).toBe(true);
      expect(args[4]).not.toContain("synthetic history");
      return spawn(process.execPath, ["-e",
        'const input = JSON.parse(await Bun.stdin.text()); if (input.prompt === "synthetic history" && input.system === "system") console.error(' + JSON.stringify(message) + "); process.exit(1);"]);
    });
    ctx.req.prompt = "synthetic history";
    await expect(claudeCLI(ctx)).rejects.toMatchObject({ code });
  }
  const missing = { ...context(() => { throw new Error("unexpected spawn"); }), isFile: () => false };
  await expect(run(missing, "claude", [])).rejects.toMatchObject({ code: "cli_missing" });
});

test("Windows Codex receives History through stdin at its exec entry point", async () => {
  const history = "synthetic History with multiple\nlines";
  let runs = 0;
  const ctx = context((command, args) => {
    expect(command).toBe(env.ComSpec);
    expect(args[4]).not.toContain("synthetic");
    if (!args[4]?.includes("^^^\"exec^^^\"")) {
      return spawn(process.execPath, ["-e", "process.exit(1)"]);
    }
    runs++;
    return spawn(process.execPath, ["-e", `
      const input = JSON.parse(await Bun.stdin.text());
      if (input.prompt === ${JSON.stringify(history)} && input.system === "system") console.error("Not logged in");
      process.exitCode = 1;
    `]);
  });
  ctx.isFile = file => file === "C:\\Tools\\codex.CMD";
  ctx.req.prompt = history;
  resetCodexProbes();
  try {
    await expect(codexCLI(ctx)).rejects.toMatchObject({ code: "cli_not_logged_in" });
    expect(runs).toBe(1);
  } finally { resetCodexProbes(); }
});

test("Windows CLI 超时后用 taskkill 终止整个子进程树", async () => {
  let child: ReturnType<BackendContext["spawn"]>;
  const ctx = context((command, args) => {
    if (command === env.ComSpec) {
      child = spawn(process.execPath, ["-e", "await Bun.sleep(30_000);"]);
      return child;
    }
    expect(command).toBe("C:\\Windows\\System32\\taskkill.exe");
    expect(args).toEqual(["/T", "/F", "/PID", String(child.pid)]);
    child.kill();
    return spawn(process.execPath, ["-e", "process.exit(0)"]);
  });
  await expect(run({ ...ctx, timeoutMs: 30 }, "claude", [])).rejects.toMatchObject({ code: "timeout" });
});

test("Windows CLI decodes real CP936 bytes before recording and classifying errors", async () => {
  const hex = "276e6f64652720b2bbcac7c4dab2bfbbf2cde2b2bfc3fcc1eea3acd2b2b2bbcac7bfc9d4cbd0d0b5c4b3ccd0f2";
  const message = "'node' 不是内部或外部命令，也不是可运行的程序";
  let probes = 0;
  const codePage = (command: string, args: readonly string[]) => {
    probes++;
    expect(command).toBe("C:\\Windows\\System32\\cmd.exe");
    expect(args).toEqual(["/d", "/v:off", "/c", "chcp"]);
    return { status: 0, stdout: "当前代码页: 936\r\n" };
  };
  const decodeCLIOutput = (bytes: Buffer) => decodeWindowsOutput(bytes, env, codePage);
  const failures: string[] = [];
  const ctx = context(() => spawn(process.execPath, ["-e", `process.stderr.write(Buffer.from("${hex}", "hex")); process.exitCode = 1;`]));
  await expect(run({ ...ctx, decodeCLIOutput, observer: {
    request() {}, response() {}, failure(detail) { failures.push(detail); },
  } }, "claude", [])).rejects.toMatchObject({ code: "cli_runtime_missing" });
  expect(failures).toEqual([message]);

  ctx.spawn = () => spawn(process.execPath, ["-e", 'process.stdout.write(Buffer.from("7b22726573756c74223a22d6d0cec4227d", "hex"));']);
  expect(await run({ ...ctx, decodeCLIOutput }, "claude", [])).toBe('{"result":"中文"}');
  expect(decodeWindowsOutput(Buffer.from("UTF-8 中文"), env, codePage)).toBe("UTF-8 中文");
  expect(probes).toBe(2);
});

test.skipIf(process.platform !== "win32")("真实 cmd.exe 在非 npm 目录执行转发 %* 的 shim 并保留 argv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-win-cli-"));
  try {
    const shims = join(dir, "custom shims");
    mkdirSync(shims);
    const file = join(shims, "claude.cmd");
    const script = join(dir, "echo.js");
    writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)));");
    writeFileSync(file, '@echo off\r\nsetlocal\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%FIXTURE_BUN%" "%FIXTURE_SCRIPT%" %*\r\n');
    const args = ["", "空格 中文", '&|<>^%!"', '"%FIXTURE_BUN%!"', "C:\\Tail\\", '{"type":"object"}',
      "-c", 'model_providers.fixture.base_url="https://a.example/x?a=1&b=2"'];
    const childEnv = { ...process.env, APPDATA: dir, FIXTURE_BUN: process.execPath, FIXTURE_SCRIPT: script };
    const invocation = windowsCommand(file, args, childEnv);
    const child = spawn(invocation.command, invocation.args, { env: childEnv, windowsVerbatimArguments: true });
    const out = text(child.stdout), err = text(child.stderr);
    child.stdin.end();
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    expect(await err).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(await out)).toEqual(args);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
// Generated by npm/cmd-shim for a bin with a "#!/usr/bin/env node" shebang.
function npmShim(target: string): string {
  return [
    "@ECHO off",
    "GOTO start",
    ":find_dp0",
    "SET dp0=%~dp0",
    "EXIT /b",
    ":start",
    "SETLOCAL",
    "CALL :find_dp0",
    "",
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ") ELSE (",
    '  SET "_prog=node"',
    ")",
    "",
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"  "%dp0%\\' + target + '" %*',
    "",
  ].join("\r\n");
}

test("Windows npm shim passes the script and unescaped argv directly to adjacent or PATH Node", () => {
  const shim = "C:\\Tools\\claude.cmd";
  const script = "C:\\Tools\\node_modules\\@example\\tool\\cli.js";
  const adjacent = "C:\\Tools\\node.exe";
  const fromPath = "D:\\Tools and SDK\\node.exe";
  const files = new Set([script, adjacent, fromPath]);
  const args = ["--json-schema", JSON.stringify({ description: "合成证据".repeat(2400) }), '"%X% & !"', ""];
  const readShim = (file: string) => {
    expect(file).toBe(shim);
    return npmShim("node_modules\\@example\\tool\\cli.js");
  };
  const options = { isFile: (file: string) => files.has(file), readShim };
  expect(windowsCommand(shim, args, env, options)).toEqual({ command: adjacent, args: [script, ...args] });
  files.delete(adjacent);
  expect(windowsCommand(shim, args, env, options)).toEqual({ command: fromPath, args: [script, ...args] });
  files.delete(fromPath);
  expect(() => windowsCommand(shim, args, env, options)).toThrow("cli_runtime_missing");
});

test("Windows pnpm and Yarn shims preserve their Node selection, flags and dependency paths", () => {
  const file = "C:\\Tools\\.bin\\claude.cmd";
  const localNode = "C:\\Tools\\.bin\\node.exe";
  const explicitNode = "C:\\Runtime\\node.exe";
  const script = "C:\\Tools\\node_modules\\example\\bin\\cli.cjs";
  const target = '"%~dp0\\..\\node_modules\\example\\bin\\cli.cjs"';
  const nodePath = "C:\\Tools\\node_modules";
  const isFile = (path: string) => [localNode, explicitNode, script].includes(path);
  const childEnv = { ...env, Node_Path: "C:\\Extra Modules" };
  const invocation = (source: string) =>
    windowsCommand(file, ["argument"], env, { isFile, readShim: () => source, childEnv });
  const pnpmPrefix = [
    "@SETLOCAL", "@IF NOT DEFINED NODE_PATH (", '  @SET "NODE_PATH=' + nodePath + '"',
    ") ELSE (", '  @SET "NODE_PATH=' + nodePath + ';%NODE_PATH%"', ")",
  ];
  expect(invocation([...pnpmPrefix, '@"' + explicitNode + '"  ' + target + ' %*'].join("\r\n"))).toEqual({
    command: explicitNode, args: [script, "argument"],
    env: { ...childEnv, Node_Path: nodePath + ";C:\\Extra Modules" },
  });
  const conditional = [
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe" --preserve-symlinks ' + target + ' %*',
    ") ELSE (", "  @SET PATHEXT=%PATHEXT:;.JS;=;%",
    "  node --preserve-symlinks " + target + " %*", ")",
  ];
  expect(invocation(["@SETLOCAL", ...conditional].join("\r\n"))).toEqual({
    command: localNode, args: ["--preserve-symlinks", script, "argument"],
  });
  // Yarn Classic uses the older conditional template, with SETLOCAL inside ELSE.
  conditional.splice(3, 0, "  @SETLOCAL");
  expect(invocation(conditional.join("\r\n"))).toEqual({
    command: localNode, args: ["--preserve-symlinks", script, "argument"],
  });
  expect(invocation('@goto #_undefined_# 2>NUL || @title %COMSPEC% & @setlocal & @"' + explicitNode + '" "' + script + '" %*')).toEqual({
    command: explicitNode, args: [script, "argument"],
  });
});

test("Windows Volta batch companion launches the adjacent native shim", () => {
  const file = "C:\\Volta\\claude.cmd", executable = "C:\\Volta\\claude.exe";
  const args = ["s".repeat(10_000)];
  expect(windowsCommand(file, args, env, {
    isFile: candidate => candidate === executable,
    readShim: () => '@echo off\r\n"%~dpn0.exe" %*\r\n',
  })).toEqual({ command: executable, args });
});

test("Windows custom batch wrapper keeps its commands and rejects overlong escaped argv before spawn", async () => {
  const file = "C:\\Tools\\claude.CMD";
  const source = "echo Running custom startup\r\n" + npmShim("node_modules\\example\\cli.js");
  const readShim = () => source;
  const options = { readShim, isFile: () => true };
  const short = windowsCommand(file, ["small"], env, options);
  expect(short.command).toBe(env.ComSpec);
  expect(short.windowsVerbatimArguments).toBe(true);
  const prefixLength = env.ComSpec.length + 1 + short.args.join(" ").length - "small".length;
  const boundary = "s".repeat(8191 - prefixLength);
  expect(windowsCommand(file, [boundary], env, options).command).toBe(env.ComSpec);
  expect(() => windowsCommand(file, [boundary + "s"], env, options)).toThrow("cli_command_too_long");

  const args = ["--json-schema", JSON.stringify({ description: "&".repeat(2200) })];
  expect(args.join(" ").length).toBeLessThan(8191); // Escaping, rather than the source length, pushes this past the limit.
  let launched = false;
  const ctx = context(() => { launched = true; throw new Error("unexpected spawn"); });
  const details: string[] = [];
  await expect(run({ ...ctx, readShim, observer: {
    request() {}, response() {}, failure(detail) { details.push(detail); },
  } }, "claude", args)).rejects.toMatchObject({ code: "cli_command_too_long" });
  expect(launched).toBe(false);
  expect(details).toEqual([expect.stringMatching(/Claude Code 原生安装版.*native Claude Code installer/)]);
});

test.skipIf(process.platform !== "win32")("Windows npm shim round-trips over 9 KB of argv in Node", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-win-npm-"));
  try {
    const shimDir = join(dir, "npm shims"), packageDir = join(shimDir, "node_modules", "example");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(shimDir, "claude.cmd"), npmShim("node_modules\\example\\cli.cjs"));
    writeFileSync(join(packageDir, "cli.cjs"), "console.log(JSON.stringify(process.argv.slice(2)));");
    const path = Object.entries(process.env).find(([key]) => /^path$/i.test(key))?.[1] ?? "";
    const childEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(path|pathext)$/i.test(key))),
      Path: shimDir + ";" + path, PATHEXT: ".CMD;.EXE" };
    const schema = JSON.stringify({ type: "object", properties: Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => ["record-" + i, { const: '引用 "&<>^%!" C:\\Tail\\ ' + "a".repeat(48) }]),
    ) });
    expect(schema.length).toBeGreaterThan(9 * 1024);
    const args = ["--json-schema", schema, "", 'quotes: "%VAR%"', "C:\\Tail\\"];
    const ctx = { ...context(spawn), env: childEnv, isFile: undefined, timeoutMs: 5000 };
    expect(JSON.parse(await run(ctx, "claude", args))).toEqual(args);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
