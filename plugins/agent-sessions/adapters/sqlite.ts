import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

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
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ra-sqlite-ro-"));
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
