import { win32 } from "node:path";

export function windowsEnvKey(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const normalized = name.toLowerCase();
  return Object.keys(env).find(key => key.toLowerCase() === normalized);
}

export function windowsEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = windowsEnvKey(env, name);
  return key === undefined ? undefined : env[key];
}

/** Use a system binary even when the working directory or PATH contains a same-name executable. */
export function windowsSystemPath(file: string, env = process.env): string {
  const root = windowsEnvValue(env, "SystemRoot") || windowsEnvValue(env, "windir");
  return win32.join(root && /^[a-z]:[\\/]/i.test(root) ? root : "C:\\Windows", "System32", file);
}
