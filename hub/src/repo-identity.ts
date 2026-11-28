import { homedir } from "node:os";
import { basename, dirname, resolve, sep, win32 } from "node:path";

export function repositoryPath(path: string, platform = process.platform): string {
  return platform === "win32"
    ? win32.resolve(path).replace(/^[a-z]:/, drive => drive.toUpperCase())
    : resolve(path);
}

export function repositoryPathKey(path: string, platform = process.platform): string {
  const absolute = repositoryPath(path, platform);
  return platform === "win32" ? absolute.toLowerCase() : absolute;
}

export function windowsPathContains(root: string, path: string): boolean {
  const prefix = repositoryPathKey(root, "win32"), target = repositoryPathKey(path, "win32");
  return target === prefix || target.startsWith(prefix.endsWith(win32.sep) ? prefix : prefix + win32.sep);
}

export function repoContainsPath(repo: string, path: string, platform = process.platform, home = homedir()): boolean {
  if (platform === "win32") {
    return repositoryPathKey(repo, platform) !== repositoryPathKey(home, platform) && windowsPathContains(repo, path);
  }
  const root = resolve(repo), absolute = resolve(path);
  return root !== home && (absolute === root || absolute.startsWith(root.endsWith(sep) ? root : root + sep));
}

/** 按路径边界取最长别名，不能把 foo 和 foobar 当成同一仓库。 */
export function projectForPath<T extends { keys: { repos: string[] } }>(path: string, projects: T[], platform = process.platform): T | null {
  const absolute = repositoryPath(path, platform);
  return projects.flatMap(project => project.keys.repos.flatMap(repo => {
    return repoContainsPath(repo, absolute, platform) ? [{ project, length: repositoryPath(repo, platform).length }] : [];
  })).sort((a,b) => b.length - a.length)[0]?.project ?? null;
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

export const repositoryArgs = (cwd: string) => ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"];

export function repositoryRoot(commonDir: string, worktree: string, platform = process.platform): string {
  const common = repositoryPath(commonDir, platform);
  if (platform === "win32") return win32.basename(common).toLowerCase() === ".git"
    ? win32.dirname(common) : repositoryPath(worktree, platform);
  return basename(common) === ".git" ? dirname(common) : resolve(worktree);
}
