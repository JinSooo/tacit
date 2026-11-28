import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const delay = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/** Windows readers and scanners may briefly deny replacement or deletion after we close our own handles. */
export function retryFileOperation<T>(operation: () => T, platform = process.platform, wait = delay): T {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (platform !== "win32" || attempt >= 4 || (code !== "EBUSY" && code !== "EPERM")) throw error;
      wait(15 * (attempt + 1));
    }
  }
}

export function syncDirectory(path: string, platform = process.platform, fs = { openSync, fsyncSync, closeSync }): void {
  if (platform === "win32") return;
  const fd = fs.openSync(path, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export const replaceFile = (from: string, to: string) => retryFileOperation(() => renameSync(from, to));
export const removeFile = (path: string, options?: Parameters<typeof rmSync>[1]) => retryFileOperation(() => rmSync(path, options));
export const unlinkFile = (path: string) => retryFileOperation(() => unlinkSync(path));

/**
 * Verify on Windows that `child` is a direct, non-symlink/non-reparse-point child of `parent`
 * (used where Unix relies on O_NOFOLLOW and POSIX permission bits).
 */
export function isSafeWindowsChild(parent: string, child: string): boolean {
  try {
    const parentStat = lstatSync(parent);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) return false;
    const childStat = lstatSync(child);
    if (childStat.isSymbolicLink()) return false;
    const expected = join(realpathSync.native(parent), basename(child));
    return realpathSync.native(child).toLowerCase() === expected.toLowerCase();
  } catch {
    return false;
  }
}

/** Publish a complete file without overwriting one created by another process. */
export function publishPrivateFile(path: string, contents: Buffer | string): boolean {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, contents); fsyncSync(fd); } finally { closeSync(fd); }
    try { retryFileOperation(() => linkSync(temp, path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    return true;
  } finally { removeFile(temp, { force: true }); }
}
