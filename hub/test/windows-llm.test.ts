import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { findWindowsCommand, windowsCommand } from "../src/llm/windows-command.ts";
import { cliEnv, run } from "../src/llm/process.ts";
import type { BackendContext } from "../src/llm/types.ts";
import { validateTier } from "../src/llm/config.ts";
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

test("model names allow provider identifiers and reject whitespace and shell punctuation", () => {
  const model = "org/model_v2.1:preview@release+fast-2026";
  expect(validateTier({ provider: "anthropic", model }, "tiers.minute").model).toBe(model);
  for (const bad of ["model&name", "model name", "model\n", 'model"name', "模型"]) {
    expect(() => validateTier({ provider: "anthropic", model: bad }, "tiers.minute")).toThrow("tiers.minute.model");
  }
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
