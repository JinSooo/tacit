import { cliLanguage, cliText } from "../../packages/i18n/cli.ts";
import { sandboxLaunch, windowsSandboxLaunch, type PluginSandbox } from "./plugin-sandbox.ts";
import { logFailure } from "./diagnostics.ts";
import { mkdirSync, writeFileSync, readFileSync, realpathSync, statSync } from "node:fs";
import { replaceFile, removeFile, unlinkFile } from "./file-operations.ts";
import { readWindowsDevice } from "./windows-device.ts";
import { isAbsolute, join, relative, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { HubDB, type IngestResult } from "./db.ts";
import { pluginRecordPolicy } from "./plugin-policy.ts";
import { isPluginAgentSessionRecord } from "./record-sources.ts";
import { jsonLines } from "./jsonl.ts";
import { openSessionCheckpoint, SessionCheckpointError } from "./session-checkpoint.ts";
import type { OpenSecretStoreOptions } from "./secrets/index.ts";
import { parsePluginArgs, validateRecord, type RecordV1 } from "../../packages/record/index.ts";
import { AGENT_SESSION_SOURCES } from "../../packages/record/agent-tools.ts";
import { capturePeriod } from "../../packages/record/capture-pauses.ts";
import { scanStates, sessionPaused, sessionPauses, type SessionScan } from "../../packages/record/session-capture.ts";

/** 中枢返回 503（库忙）时每次重试前等待的毫秒数，合计约 7.75 秒。 */
const BUSY_RETRY_MS = [250, 500, 1000, 2000, 4000];
/** 设备协议单批上限：与 CollectorUpload 及中枢 device ingest 一致。 */
const STDIO_BATCH_LIMIT = 200;
const STDIO_BYTE_LIMIT = 4 * 1024 * 1024;

export interface PluginStdioTransport {
  input: AsyncIterable<Uint8Array | string>;
  write: (line: string) => void | Promise<void>;
}

export interface PluginSummary {
  sessionTools?: SessionScan;
  failure?: string;
  warnings?: string[];
  accepted: number; duplicates: number; rejected: number; exitCode: number;
  filtered: number; stateWritten: boolean; protocolErrors: number; released: number; releaseErrors: number;
}

function validateIngestResult(value: unknown, count: number): IngestResult {
  const result = value as IngestResult | null;
  if (!result || typeof result !== "object"
    || !Number.isSafeInteger(result.accepted) || result.accepted < 0
    || !Number.isSafeInteger(result.duplicates) || result.duplicates < 0
    || !Array.isArray(result.rejected)
    || result.rejected.some(item => !item || !Number.isSafeInteger(item.index) || item.index < 0 || item.index >= count)
    || new Set(result.rejected.map(item => item.index)).size !== result.rejected.length
    || result.accepted + result.duplicates + result.rejected.length !== count) {
    throw new Error("Hub 响应无效");
  }
  return result;
}

export async function runPlugin(options: {
  db?: HubDB; hub?: string; tokenFile?: string; transport?: "stdio"; stdio?: PluginStdioTransport;
  dataDir: string; name: string; command: string[]; device?: string;
  allowedSource?: string; manifestName?: string; sandbox?: PluginSandbox; env?: NodeJS.ProcessEnv; cwd?: string;
  /** Validated [off, on) pairs for the trusted runner only. Never part of the plugin launch. */
  extensionPauses?: readonly (readonly number[])[];
  report?: (summary: PluginSummary) => void; platform?: NodeJS.Platform;
  /** Inject OS secret-store commands in tests. */
  sessionSecrets?: Pick<OpenSecretStoreOptions, "run" | "runDpapi">;
}): Promise<PluginSummary> {
  if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(options.name)) throw new Error("插件名称无效");
  if (!options.command.length) throw new Error("缺少插件命令");
  const windowsHub = !!options.hub && (options.platform ?? process.platform) === "win32";
  const device = windowsHub ? readWindowsDevice(options.dataDir) : options.device ?? "mac";
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(device)) throw new Error("设备名无效");
  const isStdio = options.transport === "stdio";
  if (options.transport !== undefined && !isStdio) throw new Error("不支持的传输方式");
  const modeCount = Number(Boolean(options.hub)) + Number(Boolean(options.db)) + Number(isStdio);
  if (modeCount === 0) throw new Error("缺少数据库或 hub 地址");
  if (modeCount > 1) throw new Error("不能同时指定多种传输方式");
  const token = options.hub ? readFileSync(options.tokenFile ?? join(options.dataDir, "token"), "utf8").trim() : "";
  if (options.hub && !token) throw new Error("本地 token 文件为空");
  const stdioLines = isStdio ? jsonLines(options.stdio?.input ?? process.stdin) : undefined;
  const writeStdio = options.stdio?.write ?? ((line: string) => new Promise<void>((resolve, reject) => {
    process.stdout.write(line, err => err ? reject(err) : resolve());
  }));
  const cancellation = new AbortController();
  const { signal } = cancellation;
  let stdioSeq = 0;
  const ingest = async (records: unknown[]): Promise<IngestResult> => {
    const body = options.hub ? JSON.stringify({ device, records }) : undefined;
    for (let attempt = 0; ; attempt++) {
      // A receipt for an in-flight batch still counts. Never start another attempt after cancellation.
      signal.throwIfAborted();
      if (isStdio) {
        const id = ++stdioSeq;
        await writeStdio(JSON.stringify({ type: "ingest", id, records }) + "\n");
        const next = await stdioLines!.next();
        if (next.done) throw new Error("宿主连接已断开");
        let reply: Record<string, unknown>;
        try { reply = JSON.parse(next.value) as Record<string, unknown>; }
        catch { throw new Error("宿主响应无效"); }
        if (!reply || typeof reply !== "object" || reply.type !== "ingest_result" || reply.id !== id) {
          throw new Error("宿主响应无效");
        }
        if (reply.ok === true) return validateIngestResult(reply.result, records.length);
        if (reply.status !== 503) throw new Error("Hub 接收失败");
      } else if (options.hub) {
        const response = await fetch(new URL("/v1/ingest", options.hub), {
          method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body, signal: AbortSignal.timeout(30_000), redirect: "error",
        });
        if (response.ok) return validateIngestResult(await response.json(), records.length);
        if (response.status !== 503) throw new Error("Hub 接收失败");
        await response.body?.cancel();
      } else return options.db!.ingest(records);
      const wait = BUSY_RETRY_MS[attempt];
      if (wait === undefined) throw new Error("Hub 数据库忙，稍后重试");
      await delay(wait, undefined, { signal });
    }
  };
  const dir = join(options.dataDir, "plugins", options.name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stateFile = join(dir, "state.json");
  const isSession = options.name === "agent-sessions" && !options.sandbox;
  const pauses = isSession ? sessionPauses(options.env) : {};
  let sessionState: ReturnType<typeof openSessionCheckpoint> | undefined;
  let staged: ReturnType<ReturnType<typeof openSessionCheckpoint>["stage"]> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let exited: Promise<number> | undefined;
  let windowsSandbox: ReturnType<typeof windowsSandboxLaunch> | undefined;
  let diagnostic = "";
  const kill = (signal: NodeJS.Signals) => {
    if (!child) return;
    try { if (process.platform !== "win32" && child.pid) process.kill(-child.pid, signal); else child.kill(signal); } catch {}
  };
  let forceStop: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    cancellation.abort(); kill("SIGTERM");
    forceStop ??= setTimeout(() => kill("SIGKILL"), 2000); forceStop.unref();
  };
  process.once("SIGTERM", stop); process.once("SIGINT", stop);
  const summary: PluginSummary = { accepted: 0, duplicates: 0, rejected: 0, exitCode: 1, filtered: 0, stateWritten: false, protocolErrors: 0, released: 0, releaseErrors: 0 };
  const batchLimit = isStdio ? STDIO_BATCH_LIMIT : 500;
  let batch: unknown[] = [];
  let batchBytes = 0;
  let checkpoint: unknown;
  let release: string[] = [];
  let hasCheckpoint = false;
  let storageFailed = false;
  const send = async (records: unknown[]) => {
    try {
      const result = await ingest(records);
      summary.accepted += result.accepted;
      summary.duplicates += result.duplicates;
      summary.rejected += result.rejected.length;
      return result;
    } catch (error) {
      // No receipt: keep the encrypted batch or retry entry for a later run.
      if (signal.aborted) return;
      logFailure("plugin.ingest", error);
      storageFailed = true;
      summary.rejected += records.length;
    }
  };
  const flush = async () => {
    if (!batch.length) return;
    if (!signal.aborted) await send(batch);
    batch = [];
    batchBytes = 0;
  };
  const queue = async (value: unknown) => {
    const record = windowsHub && value && typeof value === "object" && !Array.isArray(value) ? { ...value, device } : value;
    if (isStdio) {
      const size = Buffer.byteLength(JSON.stringify(record));
      // 留出外层 JSON 键和记录数组开销，确保加密前的 body 不超过 4 MiB。
      if (batch.length > 0 && batchBytes + size + 129 > STDIO_BYTE_LIMIT) await flush();
      batchBytes += size + (batch.length ? 1 : 0);
    }
    batch.push(record);
    if (batch.length === batchLimit) await flush();
  };
  const running = () => !signal.aborted && !storageFailed;
  let loggedRejection = false;
  let loggedRestart = false;
  let loggedDiscard = false;
  const sessionDelivery = {
    device, batchLimit, byteLimit: isStdio ? STDIO_BYTE_LIMIT - 128 : undefined, running,
    paused: (source: string) => sessionPaused(pauses, source),
    async send(records: RecordV1[]) {
      const result = await send(records);
      if (result?.rejected.length && !loggedRejection) {
        logFailure("plugin.session_checkpoint_rejected", { code: "session_record_rejected" });
        loggedRejection = true;
      }
      return result;
    },
    onDiscard() {
      if (loggedDiscard) return;
      logFailure("plugin.session_checkpoint_discarded", { code: "session_rejected_discarded" });
      loggedDiscard = true;
    },
  };
  const deliver = () => sessionState!.deliver(sessionDelivery);
  const report = () => { options.report?.(summary); return summary; };
  const sessionOperation = async <T>(op: () => T | Promise<T>): Promise<T> => {
    try { return await op(); }
    catch (error) {
      if (error instanceof SessionCheckpointError) throw error;
      try { sessionState?.quarantine(error); }
      finally { throw new SessionCheckpointError("session_state_storage"); }
    }
  };
  try {
    let priorRejections = 0;
    if (isSession) {
      const since = parsePluginArgs(options.command.slice(1)).since?.getTime();
      sessionState = await sessionOperation(() => openSessionCheckpoint(dir, {
        env: options.env, dataDir: options.dataDir, platform: options.platform, ...options.sessionSecrets,
      }, Number.isFinite(since) ? since : undefined, () => {
        if (!loggedRestart) {
          logFailure("plugin.session_checkpoint_restarted", { code: "session_state_restarted" });
          loggedRestart = true;
        }
      }));
      await sessionOperation(() => sessionState!.retryRejected(sessionDelivery));
      if (running()) summary.stateWritten = await sessionOperation(deliver);
      if (!running()) {
        summary.exitCode = signal.aborted ? 143 : 0;
        summary.failure = signal.aborted ? "interrupted" : "storage";
        return report();
      }
      priorRejections = summary.rejected;
      staged = await sessionOperation(() => sessionState!.stage());
    }
    const sessionInput = sessionState && await sessionOperation(() => sessionState!.input());
    const isolation = options.sandbox && { sandbox: options.sandbox, dataDir: options.dataDir, stateFile, command: options.command };
    windowsSandbox = isolation && process.platform === "win32" ? windowsSandboxLaunch(isolation) : undefined;
    const launch = windowsSandbox ?? (isolation ? sandboxLaunch(isolation) : options);
    const args = launch.command.slice(1);
    if (!windowsSandbox) args.push("--device", device, "--state", sessionState ? "-" : stateFile);
    const processChild = child = spawn(launch.command[0]!, args,
      { stdio: [windowsSandbox || sessionState ? "pipe" : "ignore", "pipe", "pipe"], env: launch.env, cwd: launch.cwd,
        detached: process.platform !== "win32", windowsHide: true });
    processChild.stderr!.setEncoding("utf8");
    processChild.stderr!.on("data", (chunk: string) => { diagnostic = (diagnostic + chunk).slice(0, 8192); });
    const started = new Promise<void>((resolve, reject) => {
      processChild.once("spawn", () => resolve());
      processChild.once("error", reject);
    });
    // Register before consuming stdout, since the child can exit immediately.
    exited = new Promise<number>((resolve, reject) => {
      processChild.once("error", reject);
      processChild.once("close", (code) => resolve(code ?? 1));
    });
    void exited.catch(() => {});
    if (windowsSandbox || sessionState) {
      processChild.stdin!.on("error", () => {}); // Spawn/exit and the sandbox handshake report launch failures.
      processChild.stdin!.end(windowsSandbox ? windowsSandbox.input(device) : sessionInput);
    }
    // Bun 在 ENOENT 时不会结束 stdout；必须先确认启动成功，再等待输出流。
    await started;
    for await (const line of jsonLines(processChild.stdout!)) {
      try {
        if (signal.aborted) continue;
        const message = JSON.parse(line);
        if (!message || typeof message !== "object") throw new Error();
        if (message.type === "record" && Object.hasOwn(message, "record")) {
          if (options.allowedSource) {
            const policy = pluginRecordPolicy(message.record, options.allowedSource);
            if (policy === "invalid") { summary.rejected++; continue; }
            if (policy === "blocked") { summary.filtered++; continue; }
          }
          if (staged) {
            if (!validateRecord(message.record).ok) { summary.rejected++; continue; }
            await sessionOperation(() => staged!.record(message.record as RecordV1, message.receipt));
          } else {
            const record = message.record as RecordV1;
            if ((options.manifestName || options.extensionPauses) && isPluginAgentSessionRecord(record.source, record.context)) {
              if (!validateRecord(record).ok) { summary.rejected++; continue; }
              const start = Date.parse(record.t_start), end = record.t_end == null ? start : Date.parse(record.t_end);
              if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) { summary.rejected++; continue; }
              // Both timestamps can carry text. Keep only turns entirely within one enabled period.
              if (options.extensionPauses?.some(times => {
                const period = capturePeriod(times, start);
                return period % 2 === 1 || period !== capturePeriod(times, end);
              })) { summary.filtered++; continue; }
              // Persist the installed name so a remote Hub can display it without reading the plugin directory.
              if (options.manifestName) {
                record.context = { ...record.context, extra: { ...record.context?.extra, plugin_name: options.manifestName } };
              }
            }
            await queue(record);
          }
        } else if (message.type === "checkpoint" && Object.hasOwn(message, "state")) {
          if (message.release !== undefined && (!Array.isArray(message.release) || !message.release.every((p: unknown) => typeof p === "string"))) throw new Error();
          // Sandboxed plugins cannot write buffers, so they must not use the trusted runner as a deletion proxy.
          if ((options.sandbox || isSession) && message.release?.length) throw new Error();
          release = message.release ?? [];
          checkpoint = message.state; hasCheckpoint = true;
          // 内置会话插件只报告计数，第三方插件或日志内容不能借摘要进入采集端。
          if (isSession) {
            if (message.sessionTools && typeof message.sessionTools === "object") {
              summary.sessionTools = Object.fromEntries(Object.entries(message.sessionTools)
                .filter((entry): entry is [string, SessionScan[string]] => AGENT_SESSION_SOURCES.has(entry[0]) && scanStates.some(s => s === entry[1])));
            }
            const { unrecognized, damaged } = message.sessionWarnings ?? {};
            const warnings: string[] = [];
            if (Number.isSafeInteger(unrecognized) && unrecognized >= 20) {
              warnings.push(cliText(
                `AI 会话格式可能已变化，有 ${unrecognized} 行没有识别`,
                `The AI session format may have changed. Skipped ${unrecognized} unrecognized lines.`,
                cliLanguage(options.env),
              ));
            }
            if (Number.isSafeInteger(damaged) && damaged > 0) warnings.push(`跳过 ${damaged} 行损坏数据`);
            summary.warnings = warnings.length ? warnings : undefined;
          }
        } else throw new Error();
      } catch (error) {
        if (error instanceof SessionCheckpointError) throw error;
        summary.protocolErrors++;
      }
    }
    await flush();
    summary.exitCode = await exited;
    child = undefined;
    if (signal.aborted) summary.exitCode = 143;
    if (summary.exitCode === 0 && running() && summary.rejected === priorRejections && !summary.protocolErrors && hasCheckpoint && staged) {
      const written = await sessionOperation(() => staged!.publish(checkpoint));
      summary.stateWritten = written || await sessionOperation(deliver) || summary.stateWritten;
      if (signal.aborted) summary.exitCode = 143;
      if (running() && summary.stateWritten && !summary.rejected) await sessionOperation(() => sessionState!.completeRun());
    } else if (summary.exitCode === 0 && running() && !summary.rejected && !summary.protocolErrors && hasCheckpoint && !isSession) {
      const tempFile = join(dir, `.state-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
      try {
        writeFileSync(tempFile, JSON.stringify(checkpoint) + "\n", { mode: 0o600, flag: "wx" });
        replaceFile(tempFile, stateFile);
        summary.stateWritten = true;
        for (const file of release) {
          let target: string;
          try { target = realpathSync(file); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") summary.releaseErrors++;
            continue;
          }
          try {
            const root = realpathSync(join(options.dataDir, "buffer"));
            const inside = relative(root, target);
            if (!isAbsolute(file) || !inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) || !statSync(target).isFile()) {
              summary.releaseErrors++; continue;
            }
            unlinkFile(target);
            summary.released++;
          } catch { summary.releaseErrors++; }
        }
      } finally { removeFile(tempFile, { force: true }); }
    }
  } catch (e) {
    kill("SIGKILL");
    await exited?.catch(() => {});
    if (e instanceof SessionCheckpointError) {
      logFailure("plugin.session_checkpoint", e);
      summary.exitCode = 1;
      summary.failure = "storage";
      summary.warnings = [e.code];
      return report();
    }
    throw e;
  } finally {
    process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop);
    if (forceStop) clearTimeout(forceStop);
    if (isStdio && !options.stdio) {
      process.stdin.pause();
      (process.stdin as { unref?: () => void }).unref?.();
    }
    try { staged?.discard(); } finally { sessionState?.close(); }
  }
  const sandboxFailed = windowsSandbox
    ? diagnostic.includes("TACIT_PLUGIN_SANDBOX") || !/TACIT_PLUGIN_READY|^EACCES/m.test(diagnostic)
    : options.sandbox && /sandbox-exec:|sandbox_init/i.test(diagnostic);
  if (summary.exitCode !== 0) summary.failure = sandboxFailed ? "sandbox" : /EACCES|EPERM|permission denied/i.test(diagnostic) ? "permission"
    : /ENOENT|no such file/i.test(diagnostic) ? "missing_file"
    : /ETIMEDOUT|ECONNREFUSED|ENOTFOUND|fetch failed/i.test(diagnostic) ? "network"
    : signal.aborted ? "interrupted" : "process";
  else if (storageFailed) summary.failure = "storage";
  else if (summary.protocolErrors) summary.failure = "protocol";
  else if (summary.rejected) summary.failure = "rejected";
  else if (summary.releaseErrors) summary.failure = "cleanup";
  return report();
}
