import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const prefix = "ra-browser-";
const copyName = prefix + process.pid + "-" + randomBytes(12).toString("hex");
let directory: string | undefined;

export function historyCopyDirectory(): string {
  return directory ??= join(realpathSync(tmpdir()), copyName);
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export function cleanHistoryCopies(): void {
  const root = tmpdir();
  for (const entry of readdirSync(root)) {
    const current = /^ra-browser-([1-9]\d{0,9})-[a-f0-9]{24}$/.exec(entry);
    const legacy = /^ra-browser-[a-zA-Z0-9]{6}$/.test(entry);
    if ((!current && !legacy) || (current && processIsAlive(Number(current[1])))) continue;
    const path = join(root, entry);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isDirectory() && (process.getuid === undefined || stat.uid === process.getuid())) {
      rmSync(path, { recursive: true, force: true });
    }
  }
}

export function withHistoryCopy<T>(source: string, read: (destination: string) => T): T {
  const dir = historyCopyDirectory();
  // Windows inherits the current user's TEMP ACL. On POSIX only the owner
  // can open the directory, irrespective of the source files' permissions.
  mkdirSync(dir, { mode: 0o700 });
  try {
    const destination = join(dir, "history.sqlite");
    copyFileSync(source, destination);
    chmodSync(destination, 0o600);
    // A fresh SHM index is rebuilt from the WAL. Copy the rollback journal
    // too, so that SQLite can undo spilled, uncommitted pages in the copy.
    for (const suffix of ["-wal", "-journal"]) {
      try {
        copyFileSync(source + suffix, destination + suffix);
        chmodSync(destination + suffix, 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return read(destination);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
