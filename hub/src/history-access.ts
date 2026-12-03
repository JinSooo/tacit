import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { replaceFile, removeFile, syncDirectory } from "./file-operations.ts";

export const restoreDirectory = ".history-restore";

/** A SQLite lock follows the process lifetime, including after an unclean exit. */
export function acquireHistoryAccess(directory: string, exclusive = false, name = ".history-access"): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("unsafe history lock");
  // DELETE mode gives shared readers and an exclusive installer on both desktop OSes.
  const db = new Database(path);
  try {
    db.run("PRAGMA busy_timeout=2500");
    db.run(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN");
    db.query("SELECT count(*) FROM sqlite_schema").get(); // Acquire the deferred read lock.
    if (db.query("PRAGMA journal_mode").values()[0]?.[0] !== "delete") throw new Error("unsafe history lock mode");
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") {
      throw Object.assign(new Error("backup_database_in_use"), { code: "backup_database_in_use" });
    }
    throw error;
  }
}

/** Must run under exclusive access. The database rename is the commit point. */
export function finishHistoryRestore(directory: string): void {
  const pending = join(directory, restoreDirectory);
  const state = lstatSync(pending, { throwIfNoEntry: false });
  if (!state) return;
  if (!state.isDirectory()) throw new Error("unsafe history restore directory");
  if (!existsSync(join(pending, "history.db"))) {
    for (const name of ["hub.json", "models.json"]) {
      const file = join(pending, name);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat) continue;
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("unsafe history restore file");
      replaceFile(file, join(directory, name));
    }
    removeFile(join(directory, ".initial-history-choice"), { force: true });
    syncDirectory(directory);
  }
  removeFile(pending, { recursive: true });
  syncDirectory(directory);
}

export function recoverHistoryRestore(directory: string): void {
  if (!lstatSync(join(directory, restoreDirectory), { throwIfNoEntry: false })) return;
  const release = acquireHistoryAccess(directory, true);
  try { finishHistoryRestore(directory); } finally { release(); }
}
