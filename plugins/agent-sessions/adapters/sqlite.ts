import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function readOnlyMode(file: string): { immutable: boolean } | null {
  const header = Buffer.alloc(20);
  const fd = fs.openSync(file, "r");
  try { fs.readSync(fd, header, 0, header.length, 0); } finally { fs.closeSync(fd); }
  if (header[18] !== 2 && header[19] !== 2) return { immutable: false };

  const wal = fs.statSync(file + "-wal", { throwIfNoEntry: false });
  if (wal && fs.existsSync(file + "-shm")) return { immutable: false };
  // SQLite can create sidecars even on a read-only connection. Defer live WAL without shared memory.
  if ((wal && wal.size > 0) || fs.existsSync(file + "-shm")) return null;
  return { immutable: true };
}

export function sqliteSchemaChanged(error: unknown): boolean {
  return error instanceof Error && /^no such (?:table|column):/.test(error.message);
}

const snapshotRoot = () => path.join(os.tmpdir(), "tacit-session-sqlite");

export function cleanWindowsSqliteSnapshots(root = snapshotRoot()) {
  let dirs: fs.Dirent[];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); }
  catch { return; }
  for (const dir of dirs) {
    const match = dir.name.match(/^([1-9]\d*)-/);
    if (!dir.isDirectory() || !match) continue;
    try { process.kill(Number(match[1]), 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      try { fs.rmSync(path.join(root, dir.name), { recursive: true, force: true }); }
      catch { /* Another reader may be cleaning the same folder. */ }
    }
  }
}

/**
 * Open a SQLite database read-only without creating WAL sidecars for cold WAL databases.
 * POSIX bun:sqlite is built with SQLITE_USE_URI so file:...?mode=ro(&immutable=1) works in-place.
 * Windows bun:sqlite is built without SQLITE_USE_URI, so live databases use plain paths and cold
 * WAL databases are read from a temporary copy of the main database file.
 */
export function withReadOnlySqlite<T>(
  file: string,
  immutable: boolean,
  read: (db: Database) => T,
  platform = process.platform,
): T {
  let db: Database | undefined;
  let tempDir: string | undefined;
  try {
    if (platform !== "win32") {
      const uri = pathToFileURL(path.resolve(file));
      uri.search = immutable ? "mode=ro&immutable=1" : "mode=ro";
      db = new Database(uri.href, { readonly: true });
    } else if (immutable) {
      const root = snapshotRoot();
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      tempDir = fs.mkdtempSync(path.join(root, `${process.pid}-`));
      const copy = path.join(tempDir, path.basename(file));
      fs.copyFileSync(file, copy);
      db = new Database(copy, { readonly: true });
    } else {
      db = new Database(file, { readonly: true });
    }
    return read(db);
  } finally {
    try { db?.close(); } finally {
      if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}
