import { dlopen } from "bun:ffi";
import { readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, posix, resolve, win32 } from "node:path";
import { repositoryPath as absolutePath, windowsPathContains } from "../../packages/platform/paths.ts";

export { windowsPathContains };

/** 配对设备的工作目录属于客户端。盘符相对路径（D:src）没有可用的基准目录。 */
export function clientPathPlatform(path: string): NodeJS.Platform | null {
  if (/^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/]+[^\\/]+)/i.test(path)) return "win32";
  if (posix.isAbsolute(path)) return process.platform === "win32" ? "linux" : process.platform;
  return null;
}

const windowsNames = process.platform === "win32" ? dlopen("kernel32.dll", {
  GetLongPathNameW: { args: ["ptr", "ptr", "u32"], returns: "u32" },
}) : null;
// Win32 长路径最多 32,767 个 UTF-16 码元。同步调用可共用这个含终止符的缓冲区。
const longName = windowsNames ? Buffer.alloc(32_768 * 2) : null;
const fileNamespace = /^\\\\\?\\(?:(UNC)\\|(?=[a-z]:\\))/i;
// 末尾的点、空格和 DOS 设备名在扩展路径中可作为字面文件名，去掉前缀会改变含义。
const verbatimName = /[. ](?:\\|$)|\\(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³])(?:[.\\]|$)/i;

function windowsComparisonPath(absolute: string): string {
  const prefix = fileNamespace.exec(absolute);
  if (!prefix || verbatimName.test(absolute)) return absolute;
  return (prefix[1] ? "\\\\" : "") + absolute.slice(prefix[0].length);
}

export function repositoryPath(path: string, platform = process.platform): string {
  const absolute = absolutePath(path, platform);
  if (platform !== "win32" || !windowsNames || !longName || absolute.includes("\0")) return absolute;
  // 只查询文件路径，设备名和命名管道保留原写法。
  if (/^\\\\[.?]\\/.test(absolute) && !fileNamespace.test(absolute)) return absolute;
  const root = win32.parse(absolute).root;
  // 已删除的工作树和未创建的子目录仍可由最近存在的祖先认出。目录联接保留自身名字。
  for (let prefix = absolute; prefix !== root; prefix = win32.dirname(prefix)) {
    const namespaced = win32.toNamespacedPath(prefix);
    const input = Buffer.from(namespaced + "\0", "utf16le");
    const length = windowsNames.symbols.GetLongPathNameW(input, longName, longName.length / 2);
    if (length > 0 && length < longName.length / 2) {
      const expanded = longName.toString("utf16le", 0, length * 2);
      if (namespaced.toLowerCase() === expanded.toLowerCase()) return absolute;
      const relative = win32.relative(win32.toNamespacedPath(root), expanded);
      return win32.join(root, relative) + absolute.slice(prefix.length);
    }
  }
  return absolute;
}

// macOS shells may report /var and /tmp while a client gets /private/… from
// getcwd(). Only compare known OS aliases, never follow a user's project links.
const systemAliases = process.platform === "darwin" ? ["/var", "/tmp", "/etc"].filter(dir => {
  try { return resolve("/", readlinkSync(dir)) === "/private" + dir; }
  catch { return false; }
}) : [];

export function repositoryPathKey(path: string, platform = process.platform): string {
  const absolute = repositoryPath(path, platform);
  if (platform === "darwin" && absolute.startsWith("/private/")) {
    const alias = absolute.slice("/private".length);
    if (systemAliases.some(dir => alias === dir || alias.startsWith(dir + "/"))) return alias;
  }
  return platform === "win32" ? windowsComparisonPath(absolute).toLowerCase() : absolute;
}

function windowsDepth(absolute: string): number {
  return absolute.split(win32.sep).filter(Boolean).length;
}

export function repoContainsPath(repo: string, path: string, platform = process.platform, home = homedir(), probe = true): boolean {
  if (platform === "win32") {
    const root = windowsComparisonPath(absolutePath(repo, platform));
    const target = windowsComparisonPath(absolutePath(path, platform));
    const volume = win32.parse(root).root.toLowerCase();
    if (volume !== win32.parse(target).root.toLowerCase()) return false;
    const userHome = windowsComparisonPath(absolutePath(home, platform));
    // HTTP clients supply paths from a different computer. Never expand a short
    // name or open a network share on this host to compare those strings.
    if (!probe) return root.toLowerCase() !== userHome.toLowerCase() && windowsPathContains(root, target);
    if (windowsDepth(root) === windowsDepth(userHome) && volume === win32.parse(userHome).root.toLowerCase()
      && repositoryPathKey(repo, platform) === repositoryPathKey(home, platform)) return false;
    return windowsPathContains(root, target) || windowsPathContains(repositoryPathKey(repo, platform), repositoryPathKey(path, platform));
  }
  const root = repositoryPathKey(repo, platform), absolute = repositoryPathKey(path, platform);
  return root !== repositoryPathKey(home, platform) && (absolute === root || absolute.startsWith(root.endsWith("/") ? root : root + "/"));
}

/** 按路径边界取最长别名，不能把 foo 和 foobar 当成同一仓库。 */
export function projectForPath<T extends { keys: { repos: string[] } }>(path: string, projects: T[], platform = process.platform, probe = true): T | null {
  const absolute = absolutePath(path, platform);
  return projects.flatMap(project => project.keys.repos.flatMap(repo => {
    if (!repoContainsPath(repo, absolute, platform, undefined, probe)) return [];
    const root = absolutePath(repo, platform);
    // 长短名的字符数不同，Windows 按目录层数选最具体的仓库。
    const length = platform === "win32" ? windowsDepth(windowsComparisonPath(root)) : repositoryPathKey(root, platform).length;
    const literal = platform === "darwin" && (absolute === root || absolute.startsWith(root + "/"));
    return [{ project, length, literal }];
  })).sort((a,b) => b.length - a.length || Number(b.literal) - Number(a.literal))[0]?.project ?? null;
}

/** Collapse HTTPS, SSH and SCP-style origin URLs without keeping credentials or query strings. */
export function normalizeGitRemote(value: string): string | null {
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):([^\s]+)$/.exec(value);
  const url = URL.parse(value.includes("://") ? value : scp ? `ssh://${scp[1]}/${scp[2]}` : "");
  if (!url || !["http:", "https:", "ssh:", "git:"].includes(url.protocol) || !url.hostname) return null;
  const path = url.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/i, "");
  if (!path || path.length > 512 || /%(?:00|0a|0d)/i.test(path)) return null;
  return `${url.hostname.toLowerCase()}${url.port && !(url.protocol === "ssh:" && url.port === "22") ? ":" + url.port : ""}/${path}`;
}

export const originArgs = (cwd: string) => ["-C", cwd, "config", "--local", "--get", "remote.origin.url"];

export function projectForRemote<T extends { keys: { remotes?: string[] } }>(remote: string | null, projects: T[]): T | null {
  if (!remote) return null;
  const matching = projects.filter(project => project.keys.remotes?.includes(remote));
  return matching.length === 1 ? matching[0]! : null;
}

export function repositoryRoot(commonDir: string, worktree: string, platform = process.platform): string {
  const common = repositoryPath(commonDir, platform);
  if (platform === "win32") return win32.basename(common).toLowerCase() === ".git"
    ? win32.dirname(common) : repositoryPath(worktree, platform);
  return basename(common) === ".git" ? dirname(common) : resolve(worktree);
}
