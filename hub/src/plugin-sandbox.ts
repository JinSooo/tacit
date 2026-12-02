import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { windowsPluginBroker, windowsPluginFiles } from "./windows-plugin-files.ts";

/** Entries name string configuration fields, never executable code or free-form policy. */
export interface PluginAccess { readFiles?: string[]; readDirectories?: string[] }
export interface SandboxManifest { access?: PluginAccess; config: { key: string; type: string }[] }
export interface PluginSandbox { code: string; manifest: SandboxManifest; values: Record<string, unknown> }
export class SandboxError extends Error { readonly code = "EACCES"; }
export class SandboxUnavailableError extends SandboxError { readonly name = "SandboxUnavailableError"; }
const fail = (message: string): never => { throw new SandboxError(message); };
const inside = (root: string, path: string) => { const r = relative(root, path); return !r || r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r); };
const overlaps = (a: string, b: string) => inside(a, b) || inside(b, a);
const canonical = (path: string) => existsSync(path) ? realpathSync(path) : path;
const quote = (path: string) => JSON.stringify(path);

export function validatePluginAccess(manifest: SandboxManifest): void {
  const a = manifest.access;
  if (a === undefined) return;
  if (!a || typeof a !== "object" || Array.isArray(a) || Object.keys(a).some(k => !["readFiles", "readDirectories"].includes(k))) fail("插件 access 只支持 readFiles 和 readDirectories");
  const seen = new Set<string>();
  for (const kind of ["readFiles", "readDirectories"] as const) {
    const keys = a[kind];
    if (keys === undefined) continue;
    if (!Array.isArray(keys) || keys.length > 20) fail("插件读取范围格式不正确");
    for (const key of keys) {
      if (typeof key !== "string" || seen.has(key) || !manifest.config.some(f => f.key === key && f.type === "string")) fail("插件读取范围必须引用不重复的文本配置项");
      seen.add(key);
    }
  }
}

function protectedRoots(dataDir: string): string[] {
  const home = homedir();
  const common = [dataDir, join(home, ".ssh"), join(home, ".aws"), join(home, ".codex"), join(home, ".claude")];
  if (process.platform === "win32") {
    const roaming = process.env.APPDATA ?? join(home, "AppData/Roaming");
    const local = process.env.LOCALAPPDATA ?? join(home, "AppData/Local");
    return [...common, ...[roaming, local].flatMap(root =>
      ["Credentials", "Vault", "Protect"].map(folder => join(root, "Microsoft", folder)))].map(canonical);
  }
  return [...common, join(home, "Library/Keychains"), "/Library/Keychains"].map(canonical);
}

/** Called both when granting configuration and immediately before executing it. */
export function pluginReadAccess(manifest: SandboxManifest, values: Record<string, unknown>, dataDir: string, approved = false) {
  validatePluginAccess(manifest);
  const protectedPaths = protectedRoots(realpathSync(dataDir));
  const files: string[] = [], directories: string[] = [];
  const resolved: Record<string, string> = {};
  for (const kind of ["readFiles", "readDirectories"] as const) for (const key of manifest.access?.[kind] ?? []) {
    const value = values[key];
    if (value === undefined || value === "") continue;
    if (typeof value !== "string" || !isAbsolute(value) || /[\x00-\x1f]/.test(value)) fail("获准读取的路径必须是完整路径");
    let path: string, isDirectory: boolean;
    try {
      if (process.platform === "win32") {
        // This cannot follow aliases, junctions or remote paths even during approval.
        const info = approved ? windowsPluginFiles.stat(value as string) : windowsPluginFiles.inspect(value as string);
        path = info.path;
        isDirectory = info.directory;
      } else {
        path = realpathSync(value as string);
        const stat = statSync(path);
        if (!stat.isFile() && !stat.isDirectory()) return fail("获准路径与文件或目录类型不符");
        isDirectory = stat.isDirectory();
      }
    } catch (error) {
      if ((error as Error)?.name === "SandboxUnavailableError") throw error;
      return fail(process.platform === "win32"
        ? "无法读取获准路径，请选择可读的本机文件或目录" : "获准读取的文件或目录不存在");
    }
    if (kind === "readFiles" ? isDirectory : !isDirectory) fail("获准路径与文件或目录类型不符");
    if (protectedPaths.some(root => inside(root, path) || kind === "readDirectories" && overlaps(root, path))) fail("不能授权读取 Tacit 数据、钥匙串或凭据目录");
    (kind === "readFiles" ? files : directories).push(path);
    resolved[key] = path;
  }
  return { files, directories, protectedPaths, resolved };
}

export function inspectWindowsPluginPath(path: string, directory: boolean, dataDir: string) {
  const access = { [directory ? "readDirectories" : "readFiles"]: ["chosen"] };
  return pluginReadAccess({ access, config: [{ key: "chosen", type: "string" }] }, { chosen: path }, dataDir).resolved.chosen!;
}

/** Current macOS implementation. Missing/deprecated tooling never silently falls back to unrestricted execution. */
export function sandboxLaunch(options: { sandbox: PluginSandbox; dataDir: string; stateFile: string; command: string[]; env?: NodeJS.ProcessEnv }) {
  if (process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec")) throw new SandboxUnavailableError("当前系统不支持第三方数据源隔离，未执行插件");
  const { sandbox, dataDir, stateFile } = options;
  const code = realpathSync(sandbox.code), runtime = realpathSync(options.command[0]!);
  if (!inside(realpathSync(dataDir), code)) fail("插件代码必须来自安装快照");
  const access = pluginReadAccess(sandbox.manifest, sandbox.values, dataDir);
  if (existsSync(stateFile) && lstatSync(stateFile).isSymbolicLink()) fail("插件游标不能是符号链接");
  const state = existsSync(stateFile) ? realpathSync(stateFile) : join(realpathSync(dirname(stateFile)), "state.json");
  if (!inside(realpathSync(dataDir), state)) fail("插件游标不能指向数据目录外");
  const read = [
    '(literal "/")', // dyld opens the root directory itself; no recursive grant.
    '(subpath "/System/Library")', '(subpath "/System/Volumes/Preboot/Cryptexes/OS")', '(subpath "/usr/lib")',
    '(literal "/dev/urandom")', '(literal "/dev/random")',
    `(literal ${quote(runtime)})`, `(subpath ${quote(code)})`, `(literal ${quote(state)})`,
    ...access.files.map(p => `(literal ${quote(p)})`), ...access.directories.map(p => `(subpath ${quote(p)})`),
  ];
  // Deny beats allow: code and this plugin's read-only checkpoint are the only exceptions inside Tacit data.
  const data = realpathSync(dataDir);
  const profile = `(version 1)\n(deny default)\n(allow process-exec (literal ${quote(runtime)}))\n(allow sysctl-read)\n(allow file-read-metadata)\n(allow file-read* ${read.join(" ")})\n(allow file-write* (literal "/dev/null"))\n(allow dynamic-code-generation)\n(deny file-read* (require-all (subpath ${quote(data)}) (require-not (require-any (subpath ${quote(code)}) (literal ${quote(state)})))))\n${access.protectedPaths.filter(p => p !== data).map(p => `(deny file-read* (subpath ${quote(p)}))`).join("\n")}`;
  return {
    command: ["/usr/bin/sandbox-exec", "-p", profile, runtime, ...options.command.slice(1)],
    env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", TMPDIR: "/var/empty", RA_PLUGIN_CONFIG: JSON.stringify(sandbox.values) },
    cwd: code,
  };
}

export function windowsSandboxLaunch(options: { sandbox: PluginSandbox; dataDir: string; stateFile: string; command: string[] }) {
  const { sandbox, dataDir, stateFile, command } = options;
  const broker = windowsPluginBroker();
  const data = realpathSync(dataDir);
  const state = join(data, relative(dataDir, stateFile));
  if (!inside(data, sandbox.code) || !inside(data, state)) fail("插件代码和游标必须来自安装目录");
  const worker = join(import.meta.dir, "windows-plugin-vm.ts");
  if (!existsSync(worker)) throw new SandboxUnavailableError("无法启动 Windows 第三方数据源隔离");
  const env = Object.fromEntries(["SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]
    .flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  return {
    command: [command[0]!, "--no-install", "--no-env-file", worker],
    cwd: import.meta.dir,
    env: { ...env, RA_WINDOWS_PLUGIN_BROKER: broker },
    input: (device: string) => JSON.stringify({
      sandbox, dataDir: data, stateFile: state,
      entry: command[3],
      argv: [command[0], command[3], ...command.slice(4), "--device", device, "--state", state],
    }),
  };
}
