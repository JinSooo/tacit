import { dlopen } from "bun:ffi";
import { randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, fsyncSync, linkSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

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

// Bun's fsyncSync on macOS does not flush the drive cache. F_FULLFSYNC takes
// no variadic argument, including on Apple arm64.
const F_FULLFSYNC = 51;
const system = process.platform === "darwin" ? dlopen("/usr/lib/libSystem.B.dylib", {
  fcntl: { args: ["i32", "i32"], returns: "i32" },
}) : null;

export function fullSync(fd: number, platform = process.platform,
  fcntl: ((fd: number, command: number) => number) | undefined = system?.symbols.fcntl, fallback = fsyncSync): void {
  if (platform === "darwin" && fcntl?.(fd, F_FULLFSYNC) === 0) return;
  fallback(fd);
}

export function syncDirectory(path: string, platform = process.platform, fs = { openSync, fsyncSync: fullSync, closeSync }): void {
  if (platform === "win32") return;
  const fd = fs.openSync(path, "r");
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export const replaceFile = (from: string, to: string) => retryFileOperation(() => renameSync(from, to));
export const removeFile = (path: string, options?: Parameters<typeof rmSync>[1]) => retryFileOperation(() => rmSync(path, options));
export const unlinkFile = (path: string) => retryFileOperation(() => unlinkSync(path));

/** Copy before changing any pages, while the caller holds SQLite's writer reservation. */
export function copyLockedHistory(source: string, target: string, flags = 0): void {
  const lockStart = 1024 ** 3;
  const size = process.platform === "win32" ? lstatSync(source).size : 0;
  if (size <= lockStart) {
    copyFileSync(source, target, flags | constants.COPYFILE_EXCL);
    return;
  }

  const input = openSync(source, "r");
  let created = false;
  try {
    const output = openSync(target, "wx", 0o600);
    created = true;
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      for (let offset = 0; offset < size;) {
        if (offset === lockStart) {
          // SQLite reserves these bytes for locks. Windows prevents raw reads across them.
          const length = Math.min(512, size - offset);
          writeFileSync(output, Buffer.alloc(length));
          offset += length;
          continue;
        }
        const end = offset < lockStart ? lockStart : size;
        const count = readSync(input, buffer, 0, Math.min(buffer.length, end - offset), offset);
        if (!count) throw Object.assign(new Error("backup_file_changed"), { code: "backup_file_changed" });
        writeFileSync(output, buffer.subarray(0, count));
        offset += count;
      }
    } finally { closeSync(output); }
  } catch (error) {
    if (created) removeFile(target, { force: true });
    throw error;
  } finally { closeSync(input); }
}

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

/** True while the files SQLite keeps beside a library may still hold changes. An empty journal is a finished commit. */
export const hasOpenJournal = (file: string): boolean => ["-journal", "-wal", "-shm"].some(suffix => {
  const stat = lstatSync(file + suffix, { throwIfNoEntry: false });
  return !!stat && !(suffix === "-journal" && stat.isFile() && stat.size === 0);
});

/** Publish a complete file without overwriting one created by another process. */
export function publishPrivateFile(path: string, contents: Buffer | string): boolean {
  const temp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    try { writeFileSync(fd, contents); fullSync(fd); } finally { closeSync(fd); }
    try { retryFileOperation(() => linkSync(temp, path)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally { removeFile(temp, { force: true }); }
  syncDirectory(dirname(path));
  return true;
}
