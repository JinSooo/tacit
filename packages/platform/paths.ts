import { homedir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { windowsEnvValue } from "./windows-env.ts";

export const APP_DATA_DIR_NAME = "tacit";
export const LEGACY_DATA_DIR_NAME = "record-anything";
const WINDOWS_DATA_DIR_NAME = "tacit-data";

function namedDataDir(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  if (platform === "win32") return win32.join(windowsEnvValue(env, "LOCALAPPDATA") || win32.join(home, "AppData", "Local"), name);
  return join(home, "Library/Application Support", name);
}

export function dataDirOf(env: NodeJS.ProcessEnv = process.env, platform = process.platform, home = homedir()): string {
  if (env.RA_DATA_DIR !== undefined) return env.RA_DATA_DIR;
  return namedDataDir(platform === "win32" ? WINDOWS_DATA_DIR_NAME : APP_DATA_DIR_NAME, env, platform, home);
}

export function legacyDataDirOf(env: NodeJS.ProcessEnv = process.env, platform = process.platform, home = homedir()): string | null {
  if (env.RA_DATA_DIR !== undefined) return null;
  return namedDataDir(LEGACY_DATA_DIR_NAME, env, platform, home);
}

export function repositoryPath(path: string, platform = process.platform): string {
  return platform === "win32"
    ? win32.resolve(path.replace(/^\/([a-z]:[\\/])/i, "$1")).replace(/^[a-z]:/, drive => drive.toUpperCase())
    : resolve(path);
}

export function workspacePath(value: string, platform = process.platform): string | null {
  try {
    const windows = platform === "win32";
    const local = value.startsWith("file://") ? fileURLToPath(value, { windows }) : value;
    if (!local || !(windows ? win32 : posix).isAbsolute(local)) return null;
    return windows && /^(?:\/?[a-z]:[\\/]|[\\/]{2})/i.test(local) ? repositoryPath(local, platform) : local;
  } catch { return null; }
}

export function repositoryPathKey(path: string, platform = process.platform): string {
  const absolute = repositoryPath(path, platform);
  return platform === "win32" ? absolute.toLowerCase() : absolute;
}

export function windowsPathContains(root: string, path: string): boolean {
  const prefix = repositoryPathKey(root, "win32"), target = repositoryPathKey(path, "win32");
  return target === prefix || target.startsWith(prefix.endsWith(win32.sep) ? prefix : prefix + win32.sep);
}
