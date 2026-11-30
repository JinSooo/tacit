import { win32 } from "node:path";
import { windowsEnvValue } from "../../packages/platform/windows-env.ts";

export { windowsEnvKey, windowsEnvValue } from "../../packages/platform/windows-env.ts";

/** Use a system binary even when the working directory or PATH contains a same-name executable. */
export function windowsSystemPath(file: string, env = process.env): string {
  const root = windowsEnvValue(env, "SystemRoot") || windowsEnvValue(env, "windir");
  return win32.join(root && /^[a-z]:[\\/]/i.test(root) ? root : "C:\\Windows", "System32", file);
}
