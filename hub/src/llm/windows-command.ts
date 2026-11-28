import { readFileSync, statSync } from "node:fs";
import { win32 } from "node:path";
import { windowsEnvKey, windowsEnvValue, windowsSystemPath } from "../windows-env.ts";
import { ModelError } from "./error-category.ts";
import { parseWindowsShim } from "./windows-shim.ts";

const fileExists = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile() === true;
const pathDirectories = (env: NodeJS.ProcessEnv) => (windowsEnvValue(env, "PATH") ?? "").split(";")
  .map(dir => dir.trim().replace(/^"(.*)"$/, "$1")).filter(dir => win32.isAbsolute(dir));

export function findWindowsCommand(command: "claude" | "codex", env: NodeJS.ProcessEnv,
  isFile = fileExists): string | null {
  const extensions = (windowsEnvValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";")
    .map(ext => ext.trim()).filter(ext => /^\.(exe|com|cmd|bat)$/i.test(ext));
  for (const dir of pathDirectories(env)) {
    for (const ext of extensions) {
      const file = win32.join(dir, command + ext);
      if (isFile(file)) return file;
    }
  }
  const profile = windowsEnvValue(env, "USERPROFILE"), local = windowsEnvValue(env, "LOCALAPPDATA"), roaming = windowsEnvValue(env, "APPDATA");
  const native = command === "claude"
    ? profile && win32.join(profile, ".local", "bin", "claude.exe")
    : local && win32.join(local, "Programs", "OpenAI", "Codex", "bin", "codex.exe");
  const npm = roaming && win32.join(roaming, "npm", command + ".cmd");
  return [native, npm].find(file => file && win32.isAbsolute(file) && isFile(file)) || null;
}

const escapeShell = (value: string) => value.replace(/[()[\]%!^"\x60<>&|;, *?=\t]/g, "^$&");
const CMD_LIMIT = 8191;

type CommandOptions = {
  isFile?: typeof fileExists;
  readShim?: (file: string) => string;
  childEnv?: NodeJS.ProcessEnv;
};

type Invocation = { command: string; args: string[]; windowsVerbatimArguments?: true; env?: NodeJS.ProcessEnv };

function directShim(file: string, args: string[], env: NodeJS.ProcessEnv, options: CommandOptions): Invocation | undefined {
  const { isFile = fileExists, readShim = file => readFileSync(file, "utf8"), childEnv } = options;
  let source: string;
  try { source = readShim(file); }
  catch { return; }
  const shim = parseWindowsShim(file, source);
  if (!shim) return;
  if ("executable" in shim) {
    if (isFile(shim.executable)) return { command: shim.executable, args };
    return;
  }
  if (shim.nodePath && !childEnv) return; // Callers without env overrides keep the wrapper's environment setup.
  if (!isFile(shim.script)) return;
  const node = shim.node && isFile(shim.node) ? shim.node
    : pathDirectories(env).map(dir => win32.join(dir, "node.exe")).find(isFile);
  if (!node) throw new ModelError("cli_runtime_missing");
  const invocation = { command: node, args: [...(shim.nodeArgs ?? []), shim.script, ...args] };
  if (!shim.nodePath || !childEnv) return invocation;
  const nodePathKey = windowsEnvKey(childEnv, "NODE_PATH") ?? "NODE_PATH";
  const previous = childEnv[nodePathKey];
  const nodePath = shim.appendNodePath && previous ? shim.nodePath + ";" + previous : shim.nodePath;
  return { ...invocation, env: { ...childEnv, [nodePathKey]: nodePath } };
}

export function windowsCommand(file: string, args: string[], env: NodeJS.ProcessEnv, options: CommandOptions = {}): Invocation {
  if (!/\.(cmd|bat)$/i.test(file)) return { command: file, args };
  if ([file, ...args].some(value => /[\0\r\n]/.test(value))) throw new Error("Invalid batch command argument");
  const direct = directShim(file, args, env, options);
  if (direct) return direct;
  // CRT quoting handles embedded quotes and trailing backslashes. cmd consumes one layer of
  // caret escapes, and the batch wrapper consumes another when it forwards %*.
  // The wrapper can be installed anywhere, including outside npm's default directories.
  const escaped = args.map(arg => {
    const quoted = '"' + arg.replace(/\\*(?:"|$)/g, part => part.endsWith('"')
      ? "\\".repeat(2 * part.length - 1) + '"' : part + part) + '"';
    return escapeShell(escapeShell(quoted));
  });
  const command = windowsEnvValue(env, "ComSpec") || windowsSystemPath("cmd.exe", env);
  const commandArgs = ["/d", "/s", "/v:off", "/c", '"' + [escapeShell(file), ...escaped].join(" ") + '"'];
  const executableLength = command.length + (/\s/.test(command) ? 2 : 0);
  if (executableLength + 1 + commandArgs.join(" ").length > CMD_LIMIT) {
    throw new ModelError("cli_command_too_long");
  }
  return { command, args: commandArgs, windowsVerbatimArguments: true };
}
