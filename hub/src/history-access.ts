import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isSafeWindowsChild, replaceFile, removeFile, syncDirectory } from "./file-operations.ts";

export const restoreDirectory = ".history-restore";
export const mcpAccessFile = "mcp-access.enc";
const discardedRestorePrefix = restoreDirectory + "-discard-";
const discardedRestorePattern = /^\.history-restore-discard-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const restoreInstallFile = /^(?:history\.db|hub\.json|models\.json)$/;
const ownershipFile = ".tacit-work";
const legacyRestoreGrace = 24 * 60 * 60 * 1000;
const work = {
  backup: { prefix: ".incremental-backup-", lock: ".incremental-backup-access" },
  restore: { prefix: ".restore-work-", lock: ".restore-work-access" },
};
type Work = keyof typeof work;

export const moveFence = ".hub-move.json";
export function requireWritableHistory(directory: string) {
  if (lstatSync(join(directory, moveFence), { throwIfNoEntry: false })) {
    throw Object.assign(new Error("hub_move_locked"), { code: "hub_move_locked" });
  }
}

/** Only the offline handoff may re-enter a fenced library. Check the fence AFTER locking. */
export function acquireMoveAccess(directory: string) {
  return lockHistory(directory, true, ".history-access", false, true);
}

/** A SQLite lock follows the process lifetime, including after an unclean exit. */
export function acquireHistoryAccess(directory: string, exclusive = false, name = ".history-access", wait = true): () => void {
  return lockHistory(directory, exclusive, name, wait, false);
}

function lockHistory(directory: string, exclusive: boolean, name: string, wait: boolean, moving: boolean): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error("unsafe history lock");
  // DELETE mode gives shared readers and an exclusive installer on both desktop OSes.
  const db = new Database(path);
  try {
    db.run(wait ? "PRAGMA busy_timeout=2500" : "PRAGMA busy_timeout=0");
    db.run(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN");
    db.query("SELECT count(*) FROM sqlite_schema").get(); // Acquire the deferred read lock.
    if (db.query("PRAGMA journal_mode").values()[0]?.[0] !== "delete") throw new Error("unsafe history lock mode");
    if (!moving && name === ".history-access") requireWritableHistory(directory);
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") {
      throw Object.assign(new Error("backup_database_in_use"), { code: "backup_database_in_use" });
    }
    throw error;
  }
}

function plainDirectory(parent: string, name: string): boolean {
  const path = join(parent, name);
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true &&
    (process.platform !== "win32" || isSafeWindowsChild(parent, path));
}

function cleanup(operation: () => void): void {
  try { operation(); } catch { /* Busy or inaccessible work can be retried on the next open. */ }
}

function workEntries(directory: string, type: Work): string[] {
  const prefix = work[type].prefix;
  return readdirSync(directory).filter(name => name.startsWith(prefix) &&
    /^(?:owned-)?[a-zA-Z0-9]{6}$/.test(name.slice(prefix.length)));
}

function legacyWork(directory: string, type: Work): boolean {
  // Old backups took the same process lock. Old restores did not lock while copying the
  // bundle, so only reclaim an old restore when all of its artifacts have been idle.
  const cutoff = type === "restore" ? Date.now() - legacyRestoreGrace : Infinity;
  const root = lstatSync(directory);
  if (root.mtimeMs > cutoff || (process.platform !== "win32" && (root.mode & 0o077) !== 0)) return false;
  const files = /^(?:history\.db(?:-(?:journal|wal|shm)|\.migration-v\d+\.bak(?:\.tmp)?)?|secrets\.enc(?:\.[a-f0-9]{12}\.tmp)?|\.history-access)$/;
  const children = readdirSync(directory);
  return children.length > 0 && children.every(name => {
    const path = join(directory, name), stat = lstatSync(path);
    if (stat.mtimeMs > cutoff) return false;
    if (stat.isFile() && stat.nlink === 1) return files.test(name);
    if (type !== "restore" || (name !== "bundle" && name !== "install") || !plainDirectory(directory, name)) return false;
    const allowed = name === "install" ? restoreInstallFile
      : /^(?:history\.db|models\.json|settings\.json|manifest\.json|checksums\.sha256|secrets\.enc)$/;
    return readdirSync(path).every(child => {
      const file = lstatSync(join(path, child));
      return file.isFile() && file.nlink === 1 && file.mtimeMs <= cutoff && allowed.test(child);
    });
  });
}

function removeOwnedWork(directory: string): void {
  if (!plainDirectory(dirname(directory), basename(directory))) return;
  // Keep the ownership file until the database and its sidecars have been removed.
  for (const name of readdirSync(directory)) {
    if (name !== ownershipFile) removeFile(join(directory, name), { recursive: true, force: true });
  }
  removeFile(directory, { recursive: true, force: true });
}

function removeStaleBackupWork(directory: string, type: Work, entries: string[]): void {
  for (const name of entries) cleanup(() => {
    if (!plainDirectory(directory, name)) return;
    const path = join(directory, name);
    const marker = join(path, ownershipFile);
    const owner = lstatSync(marker, { throwIfNoEntry: false });
    if (owner || name.slice(work[type].prefix.length).startsWith("owned-")) {
      if (owner?.isFile() && owner.nlink === 1 && owner.size === 0) removeOwnedWork(path);
      return;
    }
    if (!legacyWork(path, type)) return;
    // The old restore took exclusive history access after materialization.
    const release = type === "restore" ? acquireHistoryAccess(directory, false, ".history-access", false) : undefined;
    try {
      // Retain proof of ownership for retries even if partial removal updates mtime.
      writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
      removeOwnedWork(path);
    } finally { release?.(); }
  });
}

export function reapBackupWork(directory: string): void {
  for (const type of ["backup", "restore"] as const) cleanup(() => {
    const entries = workEntries(directory, type);
    if (!entries.length) return;
    const release = acquireHistoryAccess(directory, true, work[type].lock, false);
    try { removeStaleBackupWork(directory, type, entries); } finally { release(); }
  });
  cleanup(() => {
    for (const name of readdirSync(directory)) {
      if (discardedRestorePattern.test(name)) cleanup(() => {
        if (!plainDirectory(directory, name)) return;
        const path = join(directory, name);
        if (readdirSync(path).every(file => restoreInstallFile.test(file))) removeFile(path, { recursive: true, force: true });
      });
    }
  });
}

export function acquireBackupWork(directory: string, type: Work): () => void {
  // Backups serialize publication. Restores can materialize concurrently and acquire
  // exclusive history access only when ready to install. Cleanup requires an idle workspace.
  const release = acquireHistoryAccess(directory, type === "backup", work[type].lock);
  try {
    if (type === "backup") removeStaleBackupWork(directory, type, workEntries(directory, type));
    return release;
  } catch (error) { release(); throw error; }
}

export function makeBackupWork(directory: string, type: Work): { path: string; close: () => void } {
  const path = mkdtempSync(join(directory, work[type].prefix + "owned-"));
  try { writeFileSync(join(path, ownershipFile), "", { flag: "wx", mode: 0o600 }); }
  catch (error) { cleanup(() => removeFile(path, { recursive: true, force: true })); throw error; }
  return { path, close: () => cleanup(() => removeOwnedWork(path)) };
}

/** Must run under exclusive access. The database rename is the commit point. */
export function finishHistoryRestore(directory: string): void {
  const pending = join(directory, restoreDirectory);
  const state = lstatSync(pending, { throwIfNoEntry: false });
  if (!state) return;
  if (!plainDirectory(directory, restoreDirectory)) throw new Error("unsafe history restore directory");
  if (!lstatSync(join(pending, "history.db"), { throwIfNoEntry: false })) {
    // Restore retains the destination's local identity. Its old HTTP grants
    // must not authorize the newly installed library, including after a crash.
    removeFile(join(directory, mcpAccessFile), { force: true });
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
  // Retire the journal before deleting any of its files. A crash during removal
  // must not make a discarded database look like it was moved into place.
  const discarded = join(directory, discardedRestorePrefix + randomUUID());
  replaceFile(pending, discarded);
  syncDirectory(directory);
  cleanup(() => removeFile(discarded, { recursive: true, force: true }));
}

export function recoverHistoryRestore(directory: string): void {
  reapBackupWork(directory);
  if (!lstatSync(join(directory, restoreDirectory), { throwIfNoEntry: false })) return;
  const release = acquireHistoryAccess(directory, true);
  try { finishHistoryRestore(directory); } finally { release(); }
}
