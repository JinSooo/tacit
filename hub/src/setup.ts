import type { Lang } from "../../packages/i18n/language.ts";
import { cliText } from "../../packages/i18n/cli.ts";
import { readHubBinding } from "./hub-binding.ts";
// 应用自己完成安装后的准备：数据目录与密钥、AI 工具连接路径、后台服务的启动配置。
// 安装包首次打开、升级后打开，以及源码安装的 install.sh 都走这里；重复运行只改有变化的部分。
import { accessSync, chmodSync, closeSync, constants, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dataDirOf, legacyDataDirOf, resolveLanBinding, resolvePort, writeHubPort } from "./hub-json.ts";
import { initializeCodexConfig } from "./llm/config.ts";
import { findWindowsCommand } from "./llm/windows-command.ts";
import { SHELL_ENV } from "./llm/process.ts";
import { AGENT_TOOLS } from "../../packages/record/agent-tools.ts";
import { agentBinDirectories, SYSTEM_BIN_DIRS } from "./agent-path.ts";
import { removeFile, replaceFile } from "./file-operations.ts";
import { ensureWindowsDevice } from "./windows-device.ts";
import type { OpenSecretStoreOptions } from "./secrets/index.ts";

/** 已撤下的采集来源（2026-11-22）：升级时清掉它们在采集端留下的开关和配置。 */
const REMOVED_SETTINGS = ["git", "shell", "files", "clipboard", "calendar"].map(s => `source.${s}.enabled`).concat("files.directories");
export const JOBS = ["hub", "distill", "collector"] as const;
type Job = typeof JOBS[number];
export const LABEL_PREFIX = "top.jinso.tacit";
export const LEGACY_LABEL_PREFIX = "dev.record-anything";
const BUNDLE_ID = "top.jinso.tacit";
const LEGACY_BUNDLE_ID = "dev.record-anything.collector";
const label = (job: Job) => `${LABEL_PREFIX}.${job}`;
const legacyLabel = (job: Job) => `${LEGACY_LABEL_PREFIX}.${job}`;
// 会话读取器从采集端进程继承这些目录。
const SESSION_PATH_VARS = new Set(["CODEBUDDY_CONFIG_DIR", "COPILOT_HOME", "FACTORY_HOME_OVERRIDE", "GEMINI_CLI_HOME", "QWEN_HOME"]);
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function temporary(path: string) {
  return /^\/(?:private\/)?(?:var\/folders|tmp)\//.test(path) || path.includes("-shims");
}
function executable(path: string) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}
function real(path: string) { try { return realpathSync(path); } catch { return null; } }

/** CLI 所在的稳定目录：优先同名稳定入口（升级只改链接目标，不把 PATH 钉在旧版本目录）；只有临时 shim 时退到真实目录。 */
export function toolDirectory(name: string, candidates: string[]): string | null {
  for (const dir of candidates) {
    if (!dir || temporary(dir)) continue;
    const target = real(join(dir, name));
    if (executable(join(dir, name)) && target && !temporary(target)) return dir;
  }
  for (const dir of candidates) {
    const target = dir ? real(join(dir, name)) : null;
    if (!target || temporary(target) || !executable(target)) continue;
    const entry = join(dirname(target), name);
    if (executable(entry) && real(entry) === target) return dirname(target);
  }
  return null;
}

function toolLocations(home: string, search: string[], system = SYSTEM_BIN_DIRS) {
  const nvm = join(home, ".nvm/versions/node");
  let latestNvm: string | undefined;
  try {
    latestNvm = readdirSync(nvm)
      .filter(version => /^v\d+\.\d+\.\d+$/.test(version) && executable(join(nvm, version, "bin/node")))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
  } catch {}
  // 版本管理器装的 codex、claude 和它们 #!/usr/bin/env node 要找的 node。
  const managers = [".fnm/aliases/default/bin", ".volta/bin", ".asdf/shims"].map(p => join(home, p));
  if (latestNvm) managers.push(join(nvm, latestNvm, "bin"));
  const candidates = [...search, ...agentBinDirectories(home).filter(dir => !SYSTEM_BIN_DIRS.includes(dir)), ...managers, ...system];
  const found = new Map<string, string | null>();
  for (const name of new Set([...AGENT_TOOLS.flatMap(tool => tool.executables ?? []), "codex", "claude", "node"])) {
    found.set(name, toolDirectory(name, candidates));
  }
  return { codex: found.get("codex") ?? null, claude: found.get("claude") ?? null, dirs: [...found.values()].filter((dir): dir is string => dir !== null) };
}

/** 后台服务的 PATH：识别已安装的 AI 工具，整理用的 codex、claude 及它们调用的 node 都要能找到。 */
export function servicePath(bun: string, home: string, search: string[], warn: (message: string) => void = () => {}, lang: Lang = "zh"): string {
  return pathForTools(bun, toolLocations(home, search), warn, lang);
}

function pathForTools(bun: string, tools: ReturnType<typeof toolLocations>, warn: (message: string) => void, lang: Lang): string {
  for (const name of ["codex", "claude"] as const) {
    if (!tools[name]) warn(cliText(`没找到 ${name}；装好并登录后重新打开 Tacit 即可使用。`, `Could not find ${name}. Install it, sign in, and reopen Tacit.`, lang));
  }
  return [...new Set([...tools.dirs, dirname(bun), ...SYSTEM_BIN_DIRS])].join(":");
}

/** 从 Finder 或 launchd 启动时没有终端的环境，读一次用户登录 shell 的 PATH、代理和会话目录（密钥不落进启动配置）。 */
export function loginShellEnv(): Record<string, string> {
  let shell = "/bin/zsh";
  try { shell = userInfo().shell || shell; } catch {}
  const marker = "__TACIT_ENV__";
  const result = spawnSync(shell, ["-ilc", `printf '\\n%s\\n' ${marker}; env; printf '\\n%s\\n' ${marker}`], {
    encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"],
  });
  return parseShellEnv(result.stdout ?? "", marker);
}
export function parseShellEnv(stdout: string, marker = "__TACIT_ENV__"): Record<string, string> {
  const body = stdout.split(`\n${marker}\n`)[1];
  if (body === undefined) return {};
  const out: Record<string, string> = {};
  for (const line of body.split("\n")) {
    const i = line.indexOf("=");
    if (i <= 0) continue;
    const key = line.slice(0, i), value = line.slice(i + 1);
    if ((key === "PATH" || SHELL_ENV.test(key) || SESSION_PATH_VARS.has(key)) && value) out[key] = value;
  }
  return out;
}

export interface ServiceLayout { app: string; runtime: string; bun: string; data: string; path: string; cliEnv?: Record<string, string>; sessionPathEnv?: Record<string, string>; hubEnv?: Record<string, string> }

export function plist(job: Job, l: ServiceLayout): string {
  const cli = join(l.runtime, "hub/src/cli.ts");
  const program = job === "collector" ? [join(l.app, "Contents/MacOS/Tacit"), "--data-dir", l.data]
    : [l.bun, cli, job === "hub" ? "serve" : "distill"];
  const path = job === "collector" ? [dirname(l.bun), ...SYSTEM_BIN_DIRS].join(":") : l.path;
  const body: string[] = [
    `  <key>Label</key><string>${label(job)}</string>`,
    `  <key>ProgramArguments</key><array>${program.map(p => `<string>${xml(p)}</string>`).join("")}</array>`,
  ];
  if (job !== "collector") body.push(`  <key>WorkingDirectory</key><string>${xml(l.runtime)}</string>`);
  const extra = job !== "collector" && l.cliEnv && Object.keys(l.cliEnv).length ? `<key>TACIT_CLI_ENV</key><string>${xml(JSON.stringify(l.cliEnv))}</string>` : "";
  const hubEnv = job === "collector" ? "" : Object.entries(l.hubEnv ?? {})
    .map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join("");
  // 自定义会话目录仅供采集端读取。
  const configPaths = job === "collector" ? Object.entries(l.sessionPathEnv ?? {})
    .map(([key, value]) => `<key>${xml(key)}</key><string>${xml(value)}</string>`).join("") : "";
  body.push(`  <key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(path)}</string>${extra}${configPaths}${hubEnv}</dict>`, `  <key>RunAtLoad</key><true/>`);
  if (job === "hub") body.push(`  <key>KeepAlive</key><true/>`, `  <key>ThrottleInterval</key><integer>10</integer>`, `  <key>ProcessType</key><string>Background</string>`);
  if (job === "distill") body.push(`  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>`, `  <key>ThrottleInterval</key><integer>60</integer>`,
    `  <key>ProcessType</key><string>Background</string>`, `  <key>LowPriorityIO</key><true/>`, `  <key>Nice</key><integer>10</integer>`);
  // 从菜单“退出”是正常退出，不自动拉起；崩溃才拉起。
  if (job === "collector") body.push(`  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>`,
    `  <key>LimitLoadToSessionType</key><string>Aqua</string>`, `  <key>ProcessType</key><string>Interactive</string>`);
  const log = join(l.data, "logs", `${job}.log`);
  if (job !== "collector") body.push(`  <key>StandardOutPath</key><string>${xml(log)}</string>`);
  body.push(`  <key>StandardErrorPath</key><string>${xml(log)}</string>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${body.join("\n")}
</dict></plist>
`;
}

export interface SetupOptions {
  lang?: Lang;
  app: string;
  /** 源码安装：无论记录如何都完整初始化，并启动采集端。 */
  install?: boolean;
  retry?: boolean;
  /** 源码安装的 RA_NO_DISTILL=1：停用整理并记住这个选择。 */
  distill?: boolean;
  home?: string;
  env?: NodeJS.ProcessEnv;
  launchctl?: (args: string[]) => number | { status: number; stderr?: string };
  healthy?: (port: number) => Promise<boolean>;
  probePort?: typeof probePort;
  wait?: (ms: number) => Promise<void>;
  shellEnv?: () => Record<string, string>;
  systemPath?: string[];
  initialize?: () => Promise<void>;
  relocate?: (runtime: string, bun: string, home: string, log: (category: string) => void, options?: { env?: NodeJS.ProcessEnv; antigravitySkill?: boolean }) => string[];
  dropRemovedSettings?: () => void;
  version?: (app: string) => string;
  log?: (message: string) => void;
}
/** `antigravitySkill`：已给连接着的 Antigravity 补装过技能（2026-12-17），以后不再补。 */
interface Stamp { app: string; version: string; distill: boolean; antigravitySkill?: boolean }
/** 只装入写给用户的固定文案，系统异常交给 CLI 按错误码处理。 */
export class SetupError extends Error {
  constructor(readonly reason: "bundle_incomplete" | "database" | "disk_full" | "background_blocked" | "service_unhealthy" | "port_in_use" | "bun_too_old", message: string) {
    super(message);
  }
}

/**
 * Bind briefly to distinguish an occupied port from one the system can allocate.
 * Windows reserves ranges of ports for Hyper-V, WSL and Docker and answers EACCES for them.
 */
export function probePort(port: number, host: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(null);
      else reject(error);
    });
    server.listen(port, host, () => {
      const address = server.address();
      server.close(error => {
        if (error) reject(error);
        else resolve(typeof address === "object" && address !== null ? address.port : null);
      });
    });
  });
}

async function alternatePort(probe: typeof probePort, host: string, first: number, reserved: number): Promise<number | null> {
  // Keep durable fallbacks outside the macOS ephemeral range and give each listener its own range.
  for (let port = first; port < first + 100; port++) {
    if (port === reserved) continue;
    const free = await probe(port, host);
    if (free !== null) return free;
  }
  const free = await probe(0, host);
  return free === reserved ? null : free;
}

function writePrivate(file: string, text: string) {
  writeFileSync(file, text, { mode: 0o600 }); chmodSync(file, 0o600);
}
function readJSON(file: string): any {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}

const portInUse = (lang: Lang) => new SetupError("port_in_use", cliText(
    "后台服务的端口被占用了。请在设置 › 数据与维护 › 后台服务里更换端口。",
    "The background service port is in use. Change it in Settings → Data & Maintenance → Background service.",
    lang,
  ));

async function prepareLocalPorts(data: string, env: NodeJS.ProcessEnv, lang: Lang, probe: typeof probePort, movePort: boolean, binding: ReturnType<typeof resolvePort>): Promise<number> {
  let { port, source } = binding;
  const lan = resolveLanBinding(data, env);
  if (movePort) {
    if (source !== "default") throw portInUse(lang);
    const free = await alternatePort(probe, "127.0.0.1", 47825, lan.port);
    if (free === null) throw portInUse(lang);
    writeHubPort(data, free);
    port = free;
  }
  // 设备监听按需打开；用户固定的设备端口保持原值。
  if (lan.source === "default" && (lan.port === port || await probe(lan.port, "0.0.0.0") === null)) {
    const free = await alternatePort(probe, "0.0.0.0", 47925, port);
    if (free !== null) writeHubPort(data, free, "lan_port");
  }
  return port;
}

export interface WindowsSetupOptions extends Pick<SetupOptions, "lang" | "install" | "home" | "env" | "probePort" | "log"> {
  runtime: string;
  bun: string;
  version: string;
  noDistill?: boolean;
  platform?: NodeJS.Platform;
  bunVersion?: string;
  runDpapi?: OpenSecretStoreOptions["runDpapi"];
  isCliFile?: (file: string) => boolean;
  relocate?: SetupOptions["relocate"];
}

function checkWindowsBun(version: string, lang: Lang) {
  const [, major, minor, patch, suffix] = /^(\d+)\.(\d+)\.(\d+)(.*)$/.exec(version) ?? [];
  const order = Number(major) - 1 || Number(minor) - 4 || Number(patch) - 5;
  if (major && (order > 0 || (order === 0 && !suffix?.startsWith("-")))) return;
  throw new SetupError("bun_too_old", cliText("Windows 版 Tacit 需要 Bun 1.4.5 或更高版本。", "Tacit for Windows requires Bun 1.4.5 or later.", lang));
}

export function parseWindowsSetupArgs(args: string[]): Pick<WindowsSetupOptions, "runtime" | "bun" | "version" | "install" | "noDistill"> {
  const usage = "Usage: bun hub/src/cli.ts setup --windows-runtime <dir> --bun <bun.exe> --version <version> [--install] [--no-distill]";
  const options = new Map<string, string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (options.has(flag)) throw new Error(usage);
    if (flag === "--install" || flag === "--no-distill") { options.set(flag, "true"); continue; }
    const value = args[++i];
    if (!["--windows-runtime", "--bun", "--version"].includes(flag) || !value?.trim() || value.startsWith("--")) throw new Error(usage);
    options.set(flag, value);
  }
  const runtime = options.get("--windows-runtime"), bun = options.get("--bun"), version = options.get("--version");
  if (!runtime || !bun || !version) throw new Error(usage);
  return { runtime, bun, version, install: options.has("--install"), noDistill: options.has("--no-distill") };
}

function writeWindowsSetupFile(file: string, value: object) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    replaceFile(temp, file);
  } finally { removeFile(temp, { force: true }); }
}

export function windowsDistillEnabled(data: string): boolean {
  return readJSON(join(data, "app-setup.json"))?.distill !== false;
}

function outOfSpace(error: unknown): boolean {
  for (let cause = error as { code?: unknown; cause?: unknown } | undefined; cause; cause = cause.cause as typeof cause) {
    if (cause.code === "ENOSPC" || cause.code === "SQLITE_FULL") return true;
  }
  return false;
}

/** Prepare the bundled runtime. Tacit.exe owns when to start and stop it. */
export async function setupWindows(o: WindowsSetupOptions): Promise<{ full: boolean; restarted: false }> {
  const platform = o.platform ?? process.platform, env = o.env ?? process.env, home = o.home ?? homedir();
  const lang = o.lang ?? "zh", log = o.log ?? console.log;
  const t = (zh: string, en: string) => cliText(zh, en, lang);
  if (platform !== "win32") throw new Error("Windows setup requires Windows");
  checkWindowsBun(o.bunVersion ?? Bun.version, lang);
  const runtime = resolve(o.runtime), bun = resolve(o.bun);
  const isFile = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile();
  if (!isFile(bun) || !isFile(join(runtime, "hub", "src", "cli.ts")) ||
      ["plugins", "packages", "node_modules"].some(dir => !statSync(join(runtime, dir), { throwIfNoEntry: false })?.isDirectory())) {
    throw new SetupError("bundle_incomplete", t("Tacit 安装包不完整", "The Tacit installation is incomplete"));
  }
  const data = dataDirOf(env, platform, home), stampFile = join(data, "app-setup.json");
  const legacyData = legacyDataDirOf(env, platform, home);
  if (legacyData && !existsSync(data) && existsSync(legacyData)) {
    try {
      mkdirSync(dirname(data), { recursive: true });
      renameSync(legacyData, data);
    } catch {
      throw new SetupError("database", t(
        "无法迁移旧数据目录。请先退出旧版 Tacit 后再试。",
        "Could not migrate the previous data folder. Quit the earlier version of Tacit and try again.",
      ));
    }
  }
  const collector = join(data, "collector.json"), previousCollector = readJSON(collector);
  const previous = readJSON(stampFile) as Stamp | null;
  const distill = !o.noDistill && (o.install || previous?.distill !== false);
  const full = !!o.install || previous?.app !== runtime || previous?.version !== o.version || previousCollector?.bun !== bun;
  mkdirSync(join(data, "logs"), { recursive: true });
  closeSync(openSync(join(data, "logs", "setup.log"), "a", 0o600));

  // A computer that uses another backend keeps its frozen local library closed until it switches back.
  const remote = readHubBinding(data).remote;
  if (full) {
    if (!remote) {
      const probe = o.probePort ?? probePort;
      const binding = resolvePort(env, data);
      await prepareLocalPorts(data, env, lang, probe, binding.port !== 0 && await probe(binding.port, "127.0.0.1") === null, binding);
      try {
        const [{ loadConfig }, { HubDB }] = await Promise.all([import("./config.ts"), import("./db.ts")]);
        const config = loadConfig({ ...env, RA_DATA_DIR: data }, undefined, { platform, runDpapi: o.runDpapi });
        new HubDB(join(data, "history.db"), config.dbKey).close();
      } catch (error) {
        if (outOfSpace(error)) {
          throw new SetupError("disk_full", t(
            "磁盘空间不够，记录库没有升级，原来的记录都在。腾出空间后 Tacit 会自动继续。",
            "Not enough disk space to upgrade the database. Your records are unchanged. Free up space and Tacit will continue.",
          ));
        }
        const code = (error as { code?: string }).code;
        const message = code === "db_key_missing" || code === "master_key_unreadable"
          ? t("无法读取数据库密钥。请用之前导出的密钥备份恢复。", "The database key could not be read. Restore the key from your backup.")
          : t("无法打开加密数据库。请检查数据库和密钥。", "Could not open the encrypted database. Check the database and its key.");
        throw new SetupError("database", message);
      }
    }
    if (!existsSync(join(data, "models.json")) && !findWindowsCommand("claude", env, o.isCliFile)
      && findWindowsCommand("codex", env, o.isCliFile)) await initializeCodexConfig(data);
    try {
      const relocated = o.relocate
        ? o.relocate(runtime, bun, home, log)
        : (await import("./relocate-install.ts")).relocateInstall(runtime, bun, home, log, { windows: true, env });
      const count = relocated.length;
      log(t(`已更新 ${count} 份 AI 工具连接配置。`, `Updated ${count} AI tool connections.`));
    } catch {
      log(t("AI 工具连接没有迁移，请在 设置 › AI 工具 里重新连接。", "AI tool connections could not be moved. Reconnect them in Settings → AI tools."));
    }
    writeWindowsSetupFile(collector, { ...previousCollector, repo: runtime, bun });
  }
  ensureWindowsDevice(data);
  if (full || previous?.distill !== distill) writeWindowsSetupFile(stampFile, { app: runtime, version: o.version, distill } satisfies Stamp);
  return { full, restarted: false };
}

export async function setup(o: SetupOptions): Promise<{ full: boolean; restarted: boolean }> {
  const home = o.home ?? homedir(), env = o.env ?? process.env, log = o.log ?? (m => console.log(m));
  const lang = o.lang ?? "zh";
  const t = (zh: string, en: string) => cliText(zh, en, lang);
  const runtime = join(o.app, "Contents/Resources/runtime"), bun = join(o.app, "Contents/Helpers/Tacit");
  if (!existsSync(join(runtime, "hub/src/cli.ts")) || !executable(bun)) throw new SetupError("bundle_incomplete", t("Tacit 安装包不完整", "The Tacit installation is incomplete"));
  const data = dataDirOf(env, process.platform, home);
  const legacyData = legacyDataDirOf(env, process.platform, home);
  const runLaunchctl = (args: string[]): { status: number; stderr: string } => {
    if (o.launchctl) {
      const result = o.launchctl(args);
      return typeof result === "number" ? { status: result, stderr: "" } : { status: result.status, stderr: result.stderr ?? "" };
    }
    const result = spawnSync("/bin/launchctl", args, { encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
    return { status: result.status ?? 1, stderr: (result.stderr ?? "").trim() };
  };
  const launchctl = (args: string[]) => runLaunchctl(args).status;
  const domain = `gui/${process.getuid?.() ?? 0}`;
  const wait = o.wait ?? (ms => Bun.sleep(ms));
  const unloadLabel = async (serviceLabel: string) => {
    launchctl(["bootout", `${domain}/${serviceLabel}`]);
    for (let i = 0; i < 40 && launchctl(["print", `${domain}/${serviceLabel}`]) === 0; i++) await wait(250);
  };
  let migratedLegacyData = false;
  if (legacyData && !existsSync(data) && existsSync(legacyData)) {
    for (const job of ["collector", "distill", "hub"] as const) await unloadLabel(legacyLabel(job));
    try {
      mkdirSync(dirname(data), { recursive: true });
      renameSync(legacyData, data);
      migratedLegacyData = true;
    } catch {
      throw new SetupError("database", t(
        "无法迁移旧数据目录。请先退出旧版 Tacit 后再试。",
        "Could not migrate the previous data folder. Quit the earlier version of Tacit and try again.",
      ));
    }
  }
  const { remote } = readHubBinding(data);
  const version = (o.version ?? (app => {
    const r = spawnSync("/usr/bin/plutil", ["-extract", "CFBundleVersion", "raw", "-o", "-", join(app, "Contents/Info.plist")], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : "";
  }))(o.app);

  const stampFile = join(data, "app-setup.json");
  const previous = readJSON(stampFile) as Stamp | null;
  let { antigravitySkill = false } = previous ?? {};
  const distill = (remote ? previous?.distill : o.distill ?? previous?.distill) ?? true;
  // 运行时换过位置（2026-11-24 从 Contents/MacOS/bun 移到 Contents/Helpers/Tacit）也要重新准备，AI 工具连接才会改到新路径；同版本重装时也成立。
  const full = !!o.install || previous?.app !== o.app || previous?.version !== version
    || readJSON(join(data, "collector.json"))?.bun !== bun;

  mkdirSync(join(data, "logs"), { recursive: true });
  chmodSync(data, 0o700);
  const setupLog = openSync(join(data, "logs", "setup.log"), constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try { fchmodSync(setupLog, 0o600); } finally { closeSync(setupLog); }
  // 终端里运行 install.sh 和从 Finder 打开应用得到同一个 PATH：都先看登录 shell 的 PATH。
  const { PATH: shellPath = "", ...shellVars } = (o.shellEnv ?? loginShellEnv)();
  // 终端里的代理和 CODEX_HOME 交给后台调用的 codex、claude，不然终端里能用、Tacit 里连不上。
  const cliEnv = Object.fromEntries(Object.entries(shellVars).filter(([key]) => SHELL_ENV.test(key)));
  if (full) {
    // 前台创建或读取钥匙串里的数据库密钥，并试开一次数据库，失败当场可见。
    if (!remote) {
      // 在数据库初始化前校验端口，配置错误由 setup 按未知失败处理。
      resolvePort(env, data);
      resolveLanBinding(data, env);
      try {
        await (o.initialize ?? (async () => {
          const [{ loadConfig }, { HubDB }] = await Promise.all([import("./config.ts"), import("./db.ts")]);
          const config = loadConfig(env);
          new HubDB(join(config.dataDir, "history.db"), config.dbKey).close();
        }))();
      } catch {
        throw new SetupError("database", t(
          "无法打开加密数据库，请检查钥匙串和数据库密钥。",
          "Could not open the encrypted database. Check the Keychain and your database key.",
        ));
      }
    }
    // 采集端配置只更新运行目录和 bun，保留用户改过的其他项。
    const collector = join(data, "collector.json");
    writePrivate(collector, JSON.stringify({ ...(readJSON(collector) ?? {}), repo: runtime, bun }, null, 2) + "\n");
    const relocate = o.relocate ?? (await import("./relocate-install.ts")).relocateInstall;
    // 连接迁移失败不能挡住后台启动；用户可以在设置里重新连接。
    try {
      // 和后台看到同样的 CODEX_HOME，否则改不到后台当初写进去的那份 Codex 配置。
      const count = relocate(runtime, bun, home, log, { env: { ...env, TACIT_CLI_ENV: JSON.stringify(cliEnv) }, antigravitySkill: !antigravitySkill }).length;
      antigravitySkill = true;
      log(t(`已更新 ${count} 份 AI 工具连接配置。`, `Updated ${count} AI tool ${count === 1 ? "connection" : "connections"}.`));
    }
    catch { log(t("AI 工具连接没有迁移，请在 设置 › AI 里重新连接。", "AI tool connections could not be moved. Reconnect them in Settings → AI.")); }
    (o.dropRemovedSettings ?? (() => {
      for (const id of [BUNDLE_ID, LEGACY_BUNDLE_ID]) {
        for (const key of REMOVED_SETTINGS) spawnSync("/usr/bin/defaults", ["delete", id, key], { stdio: "ignore" });
      }
    }))();
  }

  // 关闭登录启动时定义保存在数据目录；升级沿用这个选择（含从旧标签 dev.record-anything.* 迁移）。
  const manual = join(data, "launch-agents");
  const agents = existsSync(join(manual, `${label("collector")}.plist`))
    || existsSync(join(manual, `${legacyLabel("collector")}.plist`))
    ? manual : join(home, "Library/LaunchAgents");
  mkdirSync(agents, { recursive: true });
  // 清理旧版 dev.record-anything.* 后台任务，避免新旧两套并行运行。
  for (const job of remote ? ["collector"] as const : (["collector", "distill", "hub"] as const)) {
    const old = legacyLabel(job);
    const oldAgent = join(home, "Library/LaunchAgents", `${old}.plist`);
    const oldManual = join(manual, `${old}.plist`);
    if (existsSync(oldAgent) || existsSync(oldManual) || migratedLegacyData) {
      if (launchctl(["print", `${domain}/${old}`]) === 0) await unloadLabel(old);
      rmSync(oldAgent, { force: true });
      rmSync(oldManual, { force: true });
    }
  }
  const search = [...shellPath.split(":").filter(Boolean), ...(env.PATH ?? "").split(":").filter(Boolean)];
  const tools = toolLocations(home, search, o.systemPath);
  const path = pathForTools(bun, tools, log, lang);
  if (full && !remote && !tools.claude && tools.codex && !existsSync(join(data, "models.json"))) {
    await initializeCodexConfig(data);
  }
  const sessionPathEnv: Record<string, string> = {};
  for (const key of SESSION_PATH_VARS) {
    const value = shellVars[key] || env[key];
    if (value) sessionPathEnv[key] = value;
  }
  const hubEnv: Record<string, string> = { RA_DATA_DIR: data };
  for (const key of ["RA_PORT", "RA_LAN_PORT"]) {
    if (env[key] !== undefined) hubEnv[key] = env[key];
  }
  const layout: ServiceLayout = { app: o.app, runtime, bun, data, path, cliEnv, sessionPathEnv, hubEnv };
  const changed = new Set<Job>();
  for (const job of remote ? ["collector"] as const : JOBS) {
    const file = join(agents, `${label(job)}.plist`);
    if (job === "distill" && !distill) {
      if (existsSync(file)) { rmSync(file); changed.add(job); }
      continue;
    }
    const text = plist(job, layout);
    let before: string | null = null;
    try { before = readFileSync(file, "utf8"); } catch {}
    if (before !== text) { writeFileSync(file, text); changed.add(job); }
  }

  const loaded = (job: Job) => launchctl(["print", `${domain}/${label(job)}`]) === 0;
  // bootout 返回时旧任务可能还没退完，紧接着 bootstrap 会失败、任务就此没有加载（2026-11-19 升级实测）。
  const unload = async (job: Job) => unloadLabel(label(job));
  const load = async (job: Job) => {
    let enabled = false;
    for (let i = 0; i < 5; i++) {
      const { status, stderr } = runLaunchctl(["bootstrap", domain, join(agents, `${label(job)}.plist`)]);
      if (status === 0) return;
      const detail = stderr ? ` (${stderr.replace(/\s+/g, " ")})` : "";
      log(t(`后台任务 ${label(job)} 加载返回 launchctl 退出码 ${status}（第 ${i + 1} 次）${detail}`, `launchctl exited with code ${status} while loading ${label(job)} (attempt ${i + 1})${detail}`));
      if (loaded(job)) return;
      if (!enabled) {
        enabled = true;
        // 系统设置（BTM）已允许但 launchd 的 disabled 覆盖表残留禁用时，bootstrap 会反复退 5；清除该覆盖后重试。
        const enableResult = runLaunchctl(["enable", `${domain}/${label(job)}`]);
        if (enableResult.status !== 0) {
          const enableDetail = enableResult.stderr ? ` (${enableResult.stderr.replace(/\s+/g, " ")})` : "";
          log(t(`清除后台任务 ${label(job)} 禁用标记返回 launchctl 退出码 ${enableResult.status}${enableDetail}`, `launchctl enable exited with code ${enableResult.status} for ${label(job)}${enableDetail}`));
        }
      }
      await wait(1000);
    }
    throw new SetupError("background_blocked", t(`后台任务 ${label(job)} 没能加载，请重新打开 Tacit`, `Could not load ${label(job)}. Reopen Tacit.`));
  };
  let restart = !remote && (full || o.retry === true || changed.has("hub") || changed.has("distill"));
  if (restart) for (const job of ["distill", "hub"] as const) await unload(job);
  if (!remote) {
    const startupMarker = join(data, "hub-startup-error.json");
    const needsLoad = restart || !loaded("hub");
    if (needsLoad) rmSync(startupMarker, { force: true });
    let { port, source } = resolvePort(env, data);
    const probe = o.probePort ?? probePort;
    const startHub = async (movePort: boolean) => {
      port = await prepareLocalPorts(data, env, lang, probe, movePort, { port, source });
      await load("hub");
    };
    if (needsLoad) await startHub(port !== 0 && await probe(port, "127.0.0.1") === null);
    const healthy = o.healthy ?? (async (p: number) => {
      for (let i = 0; i < 60; i++) {
        const started = performance.now();
        try {
          const response = await fetch(`http://127.0.0.1:${p}/v1/health`, { signal: AbortSignal.timeout(1000) });
          if (response.ok && (await response.json() as { ok?: boolean }).ok === true) return true;
        } catch {}
        await wait(Math.max(0, 1000 - (performance.now() - started)));
      }
      return false;
    });
    let ready = await healthy(port);
    if (!ready && !needsLoad && source === "default") {
      const code = readJSON(startupMarker)?.code;
      // 只认后台自己写下的“端口被占”：自家后台正监听这个端口、只是启动慢时，探测也会显示被占（第 2 轮审查）。
      if (code === "port_in_use") {
        for (const job of ["distill", "hub"] as const) await unload(job);
        rmSync(startupMarker, { force: true });
        await startHub(await probe(port, "127.0.0.1") === null);
        restart = true;
        ready = await healthy(port);
      }
    }
    if (!ready) {
      const code = readJSON(startupMarker)?.code;
      if (code === "port_in_use") throw portInUse(lang);
      if (["db_key_missing", "db_key_unreadable", "db_open_failed", "db_migration_failed"].includes(code)) {
        throw new SetupError("database", t("无法打开加密数据库。请检查钥匙串和数据库密钥。", "Could not open the encrypted database. Check the Keychain and your database key."));
      }
      throw new SetupError("service_unhealthy", t("后台服务没能启动。请重新准备。", "The background service did not start. Prepare it again."));
    }
  }
  if (!remote && distill && (restart || !loaded("distill"))) await load("distill");
  // 先记下已完成，采集端启动后自己再跑一次时就不会重复初始化。
  if (full || previous?.distill !== distill) writePrivate(stampFile, JSON.stringify({ app: o.app, version, distill, antigravitySkill } satisfies Stamp) + "\n");
  if (o.install) await load("collector");
  return { full, restarted: restart };
}
