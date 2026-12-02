import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { spawnSync } from "node:child_process";

interface FileInfo { path: string; size: number; mtimeMs: number; directory: boolean }

function brokerError(code: string) {
  return Object.assign(new Error(code), { code });
}

export function windowsPluginBroker() {
  const binary = process.env.RA_WINDOWS_PLUGIN_BROKER;
  if (!binary || !win32.isAbsolute(binary) || !existsSync(binary)) {
    throw Object.assign(brokerError("EACCES"), { name: "SandboxUnavailableError" });
  }
  return binary;
}

export function localPluginPath(path: string) {
  if (path.length > 16_000 || !/^[a-z]:[\\/]/i.test(path) || /[\x00-\x1f]/.test(path)) throw brokerError("EACCES");
  const normalized = win32.normalize(path);
  return normalized.length > 3 ? normalized.replace(/\\+$/, "") : normalized;
}

function call(op: "inspect" | "stat" | "read" | "list", path: string) {
  const result = spawnSync(windowsPluginBroker(), ["--plugin-io", op, localPluginPath(path)], {
    windowsHide: true, timeout: 8_000, maxBuffer: 33 * 1024 * 1024,
  });
  if (result.status === 0) return result.stdout;
  if (result.status === 3) throw brokerError("ENOENT");
  if (result.status === 4) throw brokerError("EACCES");
  throw Object.assign(brokerError("EACCES"), { name: "SandboxUnavailableError" });
}

export const windowsPluginFiles = {
  inspect: (path: string): FileInfo => JSON.parse(call("inspect", path).toString("utf8")),
  stat: (path: string): FileInfo => JSON.parse(call("stat", path).toString("utf8")),
  read: (path: string) => call("read", path),
  list: (path: string): string[] => JSON.parse(call("list", path).toString("utf8")),
};

/** Snapshotting must not follow links either: otherwise outside content could enter the VM as code/data. */
export function copyWindowsPluginSnapshot(source: string, target: string) {
  let count = 0, bytes = 0;
  function visit(from: string, to: string) {
    mkdirSync(to);
    for (const name of windowsPluginFiles.list(from)) {
      if (name === ".git") continue;
      if (++count > 2000) throw new Error("Plugin snapshot exceeds 2,000 entries");
      const input = join(from, name), output = join(to, name);
      const stat = windowsPluginFiles.stat(input);
      if (stat.directory) visit(input, output);
      else {
        if (bytes + stat.size > 25 * 1024 * 1024) throw new Error("Plugin snapshot exceeds 25 MiB");
        const contents = windowsPluginFiles.read(input);
        bytes += contents.length;
        if (bytes > 25 * 1024 * 1024) throw new Error("Plugin snapshot exceeds 25 MiB");
        writeFileSync(output, contents, { flag: "wx" });
      }
    }
  }
  visit(source, target);
}
