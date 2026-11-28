import { statSync } from "node:fs";
import { win32 } from "node:path";

export function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

export function findWindowsCommand(command: "claude" | "codex", env: NodeJS.ProcessEnv,
  isFile = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile() === true): string | null {
  const extensions = (windowsEnvValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";")
    .map(ext => ext.trim()).filter(ext => /^\.(exe|com|cmd|bat)$/i.test(ext));
  const directories = (windowsEnvValue(env, "PATH") ?? "").split(";")
    .map(dir => dir.trim().replace(/^"(.*)"$/, "$1")).filter(dir => win32.isAbsolute(dir));
  for (const dir of directories) {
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

export function windowsCommand(file: string, args: string[], env: NodeJS.ProcessEnv) {
  if (!/\.(cmd|bat)$/i.test(file)) return { command: file, args };
  if ([file, ...args].some(value => /[\0\r\n]/.test(value))) throw new Error("Invalid batch command argument");
  const roaming = windowsEnvValue(env, "APPDATA");
  const npmShim = /\\node_modules\\\.bin\\/i.test(file)
    || (roaming && win32.dirname(file).toLowerCase() === win32.join(roaming, "npm").toLowerCase());
  // CRT quoting handles embedded quotes and trailing backslashes. cmd consumes one layer of
  // caret escapes, and npm's batch shim consumes another when it forwards %*.
  const escaped = args.map(arg => {
    const quoted = '"' + arg.replace(/\\*(?:"|$)/g, part => part.endsWith('"')
      ? "\\".repeat(2 * part.length - 1) + '"' : part + part) + '"';
    const once = escapeShell(quoted);
    return npmShim ? escapeShell(once) : once;
  });
  return {
    command: windowsEnvValue(env, "ComSpec") || "cmd.exe",
    args: ["/d", "/s", "/v:off", "/c", '"' + [escapeShell(file), ...escaped].join(" ") + '"'],
    windowsVerbatimArguments: true,
  };
}
