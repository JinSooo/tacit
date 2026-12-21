import { constants, Database, SQLiteError } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, openSync, statSync, type BigIntStats, type copyFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { withHistoryCopy } from "./history-copy.ts";

const openFlags = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI;
const idleRetryDelays = [40, 80, 160, 320, 640];

class HistoryDatabaseBusy extends Error {
  code = "EBUSY";
}

function fileIdentity(stat: BigIntStats): string {
  return createHash("sha256").update(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`).digest("hex");
}

function sourceIdentity(source: string): string {
  return fileIdentity(statSync(source, { bigint: true }));
}

// Immutable reads bypass SQLite's locks and ignore pending journal/WAL data.
// Accept a read only if neither has content and the files are still unchanged.
function idleSignature(source: string): string | undefined {
  const file = statSync(source, { bigint: true });
  const wal = statSync(source + "-wal", { bigint: true, throwIfNoEntry: false });
  const journal = statSync(source + "-journal", { bigint: true, throwIfNoEntry: false });
  if ((wal && wal.size !== 0n) || (journal && journal.size !== 0n)) return undefined;
  const signature = (stat: BigIntStats | undefined) =>
    stat ? `${fileIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
  return JSON.stringify([signature(file), signature(wal), signature(journal)]);
}

function transact<T>(file: string, mode: "locked" | "immutable" | "copy", read: (db: Database) => T): T {
  const uri = pathToFileURL(file);
  uri.search = mode === "immutable" ? "mode=ro&immutable=1" : "mode=ro&readonly_shm=1";
  // Only the disposable copy may be opened for SQLite journal recovery.
  const db = mode === "copy" ? new Database(file, constants.SQLITE_OPEN_READWRITE) : new Database(uri.href, openFlags);
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; PRAGMA journal_size_limit=-1");
    if (mode !== "copy") db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1);
    return db.transaction(() => read(db))();
  } finally {
    db.close();
  }
}

function isCantOpen(error: unknown): boolean {
  return error instanceof SQLiteError && (error.errno & 0xff) === 14; // SQLITE_CANTOPEN
}

function canRetryRead(error: unknown): boolean {
  return error instanceof HistoryDatabaseBusy
    || (error instanceof SQLiteError && (isCantOpen(error) || historyReadFailure(error) === "busy"));
}

function canBeTornRead(error: unknown): boolean {
  if (!(error instanceof SQLiteError)) return false;
  const primaryCode = error.errno & 0xff;
  // SQLITE_CORRUPT, SQLITE_NOTADB, SQLITE_IOERR_SHORT_READ.
  return primaryCode === 11 || primaryCode === 26 || error.errno === 522;
}

export function withHistoryDatabase<T>(
  source: string,
  read: (db: Database, fileId: string) => T,
  platform = process.platform,
  copyFile?: typeof copyFileSync,
): T {
  const copyRead = () => {
    const fileId = sourceIdentity(source);
    return withHistoryCopy(source, destination => {
      if (sourceIdentity(source) !== fileId) throw new HistoryDatabaseBusy();
      return transact(destination, "copy", db => read(db, fileId));
    }, copyFile);
  };

  // On Windows even mode=ro can create -wal and -shm beside an idle WAL database.
  // Skip that open entirely. Read stable files in place and recover live journals only on a copy.
  if (platform !== "win32") {
    try {
      const fileId = sourceIdentity(source);
      // readonly_shm retains SQLite locks with a read-only WAL index mapping.
      const result = transact(source, "locked", db => read(db, fileId));
      if (sourceIdentity(source) !== fileId) throw new HistoryDatabaseBusy();
      return result;
    } catch (error) {
      if (!canRetryRead(error)) throw error;
      // SQLite's CANTOPEN may hide OS read failures such as Safari TCC denial.
      if (isCantOpen(error)) closeSync(openSync(source, "r"));
    }
  }

  const retryDeadline = performance.now() + 1500;
  for (let attempt = 0; ; attempt++) {
    let before: string | undefined;
    try {
      const fileId = sourceIdentity(source);
      before = idleSignature(source);
      if (before === undefined) {
        if (platform === "win32") break;
        throw new HistoryDatabaseBusy();
      }
      const result = transact(source, "immutable", db => read(db, fileId));
      if (before !== idleSignature(source) || sourceIdentity(source) !== fileId) throw new HistoryDatabaseBusy();
      return result;
    } catch (error) {
      if (!canRetryRead(error) && !(before !== undefined && canBeTornRead(error) && idleSignature(source) !== before)) throw error;
      const delay = idleRetryDelays[attempt];
      if (delay === undefined || performance.now() + delay > retryDeadline) break;
      Bun.sleepSync(delay);
    }
  }
  return copyRead();
}

export function historyReadFailure(error: unknown): "missing" | "permission" | "busy" | "database" {
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
  if (code === "ENOENT") return "missing";
  if (/^(EACCES|EPERM|SQLITE_PERM|SQLITE_AUTH)$/.test(code)) return "permission";
  if (/^(EBUSY|EAGAIN|EWOULDBLOCK|SQLITE_(BUSY|LOCKED)(?:_\w+)?|SQLITE_READONLY_(CANTLOCK|CANTINIT|ROLLBACK|RECOVERY)|SQLITE_IOERR_(LOCK|SHMLOCK))$/.test(code)) return "busy";
  return "database";
}
