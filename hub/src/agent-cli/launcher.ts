import { existsSync } from "node:fs";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The installed command, beside the runtime this file runs from. Null in a source checkout or on a server.
 */
export function tacitCommand(runtime = fileURLToPath(new URL("../../../", import.meta.url)), platform = process.platform,
  isFile: (path: string) => boolean = existsSync): string | null {
  const windows = platform === "win32";
  const path = windows && win32.isAbsolute(runtime) && !runtime.startsWith("/") ? win32 : { join };
  const file = path.join(runtime, "..", "bin", windows ? "tacit.exe" : "tacit");
  return isFile(file) ? file : null;
}

export function tacitWindowsApp(command = tacitCommand()): string | null {
  return command && win32.join(win32.dirname(command), "..", "Tacit.exe");
}

export const isWindowsLauncher = (command: string) => /(?:^|[\\/])tacit\.exe$/i.test(command);
export const powershellWord = (value: string) => `'${value.replaceAll("'", "''")}'`;
export const gitBashLauncher = (command: string) => shellWord(command.replaceAll("\\", "/"));

/** One word of a shell command, quoted when a shell would read it differently. */
export const shellWord = (value: string) => /^[\w/.:=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
