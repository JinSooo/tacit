import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The command shipped inside the Mac app, beside the runtime this file runs from. Null in a source checkout, on a
 * server and on Windows, where the app does not ship it.
 */
export function tacitCommand(runtime = fileURLToPath(new URL("../../../", import.meta.url))): string | null {
  const file = join(runtime, "..", "bin", "tacit");
  return existsSync(file) ? file : null;
}

/** One word of a shell command, quoted when a shell would read it differently. */
export const shellWord = (value: string) => /^[\w/.:=-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
