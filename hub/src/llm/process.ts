import { classifyModelError, CLI_COMMAND_TOO_LONG_EN, MODEL_ERROR_LABELS, ModelError } from "./error-category.ts";
import type { BackendContext, Spawn } from "./types.ts";
import { capturedCLIEnv, cliProxyEnv, systemProxyEnv } from "../net/system-proxy.ts";

import { findWindowsCommand, windowsCommand } from "./windows-command.ts";
import { windowsEnvValue, windowsSystemPath } from "../windows-env.ts";
import { decodeWindowsOutput } from "./windows-output.ts";

export function input(ctx: BackendContext): string {
  return JSON.stringify({ system: ctx.req.system, prompt: ctx.req.prompt });
}
/** CLI 后端只继承这些变量。调用方环境里的中转站地址、模型映射（ANTHROPIC_*）和宿主 Agent 会话变量（CLAUDE_CODE_*、CMUX_* 等）
 * 一律不传：提炼必须走 models.json 选定的通道，而且不能因为是谁启动的 distill 而改变（2026-11-08 实测：继承后会走中转站）。
 * 代理和 CODEX_HOME 只决定 CLI 怎么连网、去哪读登录，照常传。 */
export const SHELL_ENV = /^(CODEX_HOME|(?:http|https|all|no)_proxy|(?:HTTP|HTTPS|ALL|NO)_PROXY)$/;
const KEEP_ENV = /^(HOME|USER|LOGNAME|PATH|SHELL|TMPDIR|LANG|LC_[A-Z_]+|TERM|__CF_USER_TEXT_ENCODING)$/;
const WINDOWS_ENV = /^(APPDATA|LOCALAPPDATA|USERPROFILE|USERNAME|HOMEDRIVE|HOMEPATH|SystemRoot|WINDIR|ComSpec|PATHEXT|ProgramFiles(?:\(x86\))?|ProgramW6432|ProgramData|CommonProgramFiles(?:\(x86\))?|CommonProgramW6432|TEMP|TMP)$/i;
/** 显式设置优先于安装时保存的登录 shell 环境，再回落到系统代理。 */
export function cliEnv(source: NodeJS.ProcessEnv = process.env, defaults = systemProxyEnv(), platform = process.platform): NodeJS.ProcessEnv {
  const windows = platform === "win32";
  const captured = capturedCLIEnv(source, windows);
  const kept = Object.fromEntries(Object.entries(source).filter(([key]) => KEEP_ENV.test(key) || platform === "win32" && (WINDOWS_ENV.test(key) || /^path$/i.test(key))));
  const codexHome = windows ? windowsEnvValue(source, "CODEX_HOME") ?? windowsEnvValue(captured, "CODEX_HOME")
    : source.CODEX_HOME ?? captured.CODEX_HOME;
  return { ...kept, ...cliProxyEnv(source, captured, defaults, windows),
    ...(codexHome === undefined ? {} : { CODEX_HOME: codexHome }), CI: "1" };
}
export function startCLI(ctx: BackendContext, command: "claude" | "codex", args: string[], detached = false) {
  const platform = ctx.platform ?? process.platform;
  const source = ctx.env ?? process.env;
  const options = { cwd: ctx.cwd, stdio: "pipe" as const, env: cliEnv(source, undefined, platform) };
  if (platform !== "win32") return ctx.spawn(command, args, detached ? { ...options, detached } : options);
  const file = findWindowsCommand(command, source, ctx.isFile);
  if (!file) throw Object.assign(new Error("CLI executable not found"), { code: "ENOENT" });
  const invocation = windowsCommand(file, args, source, { isFile: ctx.isFile, readShim: ctx.readShim, childEnv: options.env });
  return ctx.spawn(invocation.command, invocation.args,
    { ...options, env: invocation.env ?? options.env, windowsHide: true, windowsVerbatimArguments: invocation.windowsVerbatimArguments });
}

export function stopCLI(ctx: BackendContext, child: ReturnType<Spawn>, processGroup = false) {
  const killChild = () => { try { child.kill("SIGKILL"); } catch { /* Already exited. */ } };
  const platform = ctx.platform ?? process.platform;
  const pid = child.pid;
  if (!pid) { killChild(); return; }
  if (platform === "win32") {
    try {
      const killer = ctx.spawn(windowsSystemPath("taskkill.exe", ctx.env),
        ["/T", "/F", "/PID", String(pid)], { stdio: "pipe", windowsHide: true });
      killer.stdin.on("error", () => {});
      killer.stdin.end();
      killer.stdout.resume();
      killer.stderr.resume();
      killer.once("error", killChild);
      killer.once("close", code => { if (code !== 0) killChild(); });
    } catch { killChild(); }
  } else if (processGroup) {
    try { process.kill(-pid, "SIGKILL"); } catch { killChild(); }
  } else killChild();
}

export function run(ctx: BackendContext, command: "claude" | "codex", args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "", stderr = "", settled = false, failure: ModelError | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stdoutLimit = 8 * 1024 * 1024;
    const stderrLimit = 64 * 1024;
    let stderrTruncated = false;
    const windows = (ctx.platform ?? process.platform) === "win32";
    const stdoutBytes: Buffer[] = [], stderrBytes: Buffer[] = [];
    let stdoutLength = 0, stderrLength = 0;
    observeRequest(ctx, "cli", { input: JSON.parse(input(ctx)), schema: ctx.req.schema });
    // 不继承额外的终端输入通道；认证仍由 CLI 自己处理。
    let child: ReturnType<Spawn>;
    try { child = startCLI(ctx, command, args, true); }
    catch (error) { cannotStart(error); return; }
    function fail(error: ModelError, detail?: string) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (detail) ctx.observer?.failure?.(detail); }
      catch { reject(new ModelError("usage_record_failed")); return; }
      reject(error);
    }
    function cannotStart(error: unknown) {
      if (error instanceof ModelError) {
        const detail = error.code === "cli_command_too_long"
          ? MODEL_ERROR_LABELS.cli_command_too_long + " " + CLI_COMMAND_TOO_LONG_EN
          : "The selected command requires Node.js, but node.exe was not found.";
        fail(error, detail);
        return;
      }
      const code = spawnFailure(error);
      fail(new ModelError(code), code === "cli_missing" ? "The selected command was not found." : "The selected command could not be started.");
    }
    timer = setTimeout(() => { failure = new ModelError("timeout"); stopCLI(ctx, child, true); }, ctx.timeoutMs);
    const overflow = () => { failure = new ModelError("schema_mismatch"); stopCLI(ctx, child, true); };
    if (!windows) { child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8"); }
    child.stdout.on("data", (chunk: string | Buffer) => {
      if (failure) return;
      if (Buffer.isBuffer(chunk)) {
        if (stdoutLength + chunk.length > 3 * stdoutLimit) { overflow(); return; }
        stdoutLength += chunk.length;
        stdoutBytes.push(chunk);
        return;
      }
      stdout += chunk;
      ctx.metrics.outputChars += Array.from(chunk).length;
      if (stdout.length > stdoutLimit) overflow();
    });
    child.stderr.on("data", (chunk: string | Buffer) => {
      if (Buffer.isBuffer(chunk)) {
        const remaining = stderrLimit - stderrLength;
        if (remaining > 0) stderrBytes.push(chunk.subarray(0, remaining));
        stderrLength += Math.min(chunk.length, remaining);
        stderrTruncated ||= chunk.length > remaining;
        return;
      }
      const remaining = stderrLimit - stderr.length;
      stderr += chunk.slice(0, remaining);
      stderrTruncated ||= chunk.length > remaining;
    });
    child.on("error", cannotStart);
    child.stdin.on("error", () => { /* 提前退出时由 close 统一报告。 */ });
    child.on("close", code => {
      if (settled) return;
      if (windows) {
        const decode = ctx.decodeCLIOutput ?? (bytes => decodeWindowsOutput(bytes, ctx.env));
        try {
          stdout = decode(Buffer.concat(stdoutBytes, stdoutLength));
          if (stdout.length > stdoutLimit) {
            stdout = stdout.slice(0, stdoutLimit);
            failure ??= new ModelError("schema_mismatch");
          }
          ctx.metrics.outputChars += Array.from(stdout).length;
          let diagnostics = Buffer.concat(stderrBytes, stderrLength);
          // Discard an incomplete last line before detecting encoding or recording diagnostics.
          if (stderrTruncated) diagnostics = diagnostics.subarray(0, Math.max(0, diagnostics.lastIndexOf(0x0a)));
          stderr = decode(diagnostics);
          stderrTruncated = false;
        } catch {
          fail(new ModelError("cli_failed"), "The command output could not be decoded.");
          return;
        }
      }
      try { ctx.observer?.response(stdout); }
      catch { fail(new ModelError("usage_record_failed")); return; }
      if (failure) {
        fail(failure, failure.code === "timeout" ? "The command was stopped after it exceeded the time limit." : undefined);
        return;
      }
      if (code !== 0) {
        // claude -p 出错时常把原因写在 stdout 的 JSON（result 字段）里，stderr 是空的，例如"额度用完"。
        // 丢弃可能截在凭据中间的不完整末行，保留的内容由快照脱敏后再截短。
        let reason = (stderrTruncated ? stderr.slice(0, Math.max(0, stderr.lastIndexOf("\n"))) : stderr).trim();
        try { const o = JSON.parse(stdout); if (o?.is_error && typeof o.result === "string") reason = o.result; } catch { /* 不是 JSON 就用 stderr */ }
        if (command === "codex") {
          // --json 的错误在 stdout 的 JSONL 事件里，stderr 经常为空。
          // 只提取错误事件；不能把其他事件（含模型正文）当作诊断。
          for (const line of stdout.split("\n")) {
            try {
              const event = JSON.parse(line);
              const message = event.type === "turn.failed" ? event.error?.message : event.type === "error" ? event.message : null;
              if (typeof message === "string" && message.trim()) reason = message;
            } catch { /* 非事件行忽略。 */ }
          }
        }
        fail(new ModelError(classifyModelError(reason, "cli_failed")), reason.trim() || "The command exited without an error message.");
        return;
      }
      settled = true; clearTimeout(timer); resolve(stdout);
    });
    child.stdin.end(input(ctx));
  });
}

/** 命令不在 PATH 里（没装 Claude Code / Codex）单独归类，界面才能直接说“没找到”，而不是笼统的“调用失败”。 */
export function spawnFailure(error: unknown): "cli_missing" | "cli_failed" {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT" ? "cli_missing" : "cli_failed";
}

export function observeRequest(ctx: BackendContext, transport: "api" | "cli", payload: unknown) {
  try { ctx.observer?.request(transport, payload); }
  catch (error) { throw error instanceof ModelError ? error : new ModelError("usage_record_failed"); }
}

/** Preserve the public format-error category while distinguishing a cut-off reply for retry. */
export class TruncatedModelResponse extends ModelError {
  constructor() { super("schema_mismatch"); }
}

export function parseJSON(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new ModelError("invalid_json"); }
}

export function stripLeadingThinking(text: string): string {
  return text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, "");
}

export function parseModelOutput(text: string, plainTextField?: string): unknown {
  if (!plainTextField) return parseJSON(text);

  const unfenced = stripLeadingThinking(text).trim();
  const fence = /^(`{3,}|~{3,})[ \t]*[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n\1$/.exec(unfenced);
  const content = stripLeadingThinking(fence?.[2] ?? unfenced).trim();
  let plain: string;
  try {
    const parsed: unknown = JSON.parse(content);
    if (typeof parsed !== "string") return parsed;
    if (parsed === "") return { [plainTextField]: "" };
    plain = parsed.trim();
  } catch {
    const quotes = /^(?:"([^"]*)"|'([^']*)'|“([^“”]*)”|‘([^‘’]*)’)$/.exec(content);
    plain = (quotes?.slice(1).find(part => part !== undefined) ?? content).trim();
  }
  // 不把残缺的结构化结果或未闭合的包装当成简介。
  // 以 [ 开头时，只有像被截断的 JSON 数组才拒绝；[1]、[2026-11-29]、[ ] 这类方括号标签后接正文的照常采用。
  const truncatedArray = /^\[\s*(?:[{"[]|-?\d|true\b|false\b|null\b)/.test(plain) && !/^\[[^[\]{}"]*\]\s*\S/.test(plain);
  if (!plain || plain.startsWith("{") || truncatedArray || /^(?:`{3}|~{3}|<\/?think>)/.test(plain)) throw new ModelError("invalid_json");
  return { [plainTextField]: plain };
}
export function tokens(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
