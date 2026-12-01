import { homedir } from "node:os";
import { join, resolve, win32 } from "node:path";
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
