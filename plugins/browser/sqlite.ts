import { constants, Database, SQLiteError } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, openSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { pathToFileURL } from "node:url";
import { withWindowsHistoryFiles } from "./windows-sqlite.ts";

const openFlags = constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI;

class HistoryDatabaseBusy extends Error {
  code = "EBUSY";
}

function fileIdentity(stat: BigIntStats): string {
  return createHash("sha256").update(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`).digest("hex");
}

// An idle WAL database may have no SHM file. An immutable read can ignore the
// WAL only if there are no frames or rollback journal and the input stays put.
function idleSignature(source: string): string | undefined {
  const file = statSync(source, { bigint: true });
  const wal = statSync(source + "-wal", { bigint: true, throwIfNoEntry: false });
  const journal = statSync(source + "-journal", { bigint: true, throwIfNoEntry: false });
  if ((wal && wal.size !== 0n) || (journal && journal.size !== 0n)) return undefined;
  const signature = (stat: BigIntStats | undefined) =>
    stat ? `${fileIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` : null;
  return JSON.stringify([signature(file), signature(wal), signature(journal)]);
}

export function withHistoryDatabase<T>(source: string, read: (db: Database, fileId: string) => T): T {
  // Use the same database spelling for the OS handle and SQLite's sidecars.
  if (process.platform === "win32") source = realpathSync(source);
  const fileId = fileIdentity(statSync(source, { bigint: true }));
  const uri = pathToFileURL(source);
  function transact(immutable: boolean) {
    uri.search = immutable ? "mode=ro&immutable=1" : "mode=ro&readonly_shm=1";
    const db = new Database(uri.href, openFlags);
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; PRAGMA journal_size_limit=-1");
      // Persist is per connection. Do not run SQLite's delete-on-close path.
      db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 1);
      return db.transaction(() => read(db, fileId))();
    } finally {
      db.close();
    }
  }

  function idleRead() {
    const before = idleSignature(source);
    if (before === undefined) throw new HistoryDatabaseBusy();
    const result = transact(true);
    if (before !== idleSignature(source)) throw new HistoryDatabaseBusy();
    return result;
  }

  const shm = source + "-shm";
  function lockedRead() {
    try {
      // mode=ro alone can still create or write the WAL index. readonly_shm
      // forces a read-only mapping while retaining SQLite's locks.
      return transact(false);
    } catch (error) {
      if (!(error instanceof SQLiteError) || (error.errno & 0xff) !== 14) throw error;
      // Distinguish OS access failures (including Safari TCC) from SQLite's
      // generic CANTOPEN. Never leak the OS error's original text to the log.
      closeSync(openSync(source, "r"));
      if (statSync(shm, { throwIfNoEntry: false })) closeSync(openSync(shm, "r"));
      return idleRead();
    }
  }

  const result = process.platform === "win32"
    ? withWindowsHistoryFiles(source, () => transact(false), idleRead)
    : lockedRead();
  if (fileIdentity(statSync(source, { bigint: true })) !== fileId) throw new HistoryDatabaseBusy();
  return result;
}

export function historyReadFailure(error: unknown): "missing" | "permission" | "busy" | "database" {
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "";
  if (code === "ENOENT") return "missing";
  if (/^(EACCES|EPERM|SQLITE_PERM|SQLITE_AUTH)$/.test(code)) return "permission";
  if (/^(EBUSY|EAGAIN|EWOULDBLOCK|SQLITE_(BUSY|LOCKED)(?:_\w+)?|SQLITE_READONLY_(CANTLOCK|CANTINIT|ROLLBACK|RECOVERY)|SQLITE_IOERR_(LOCK|SHMLOCK))$/.test(code)) return "busy";
  return "database";
}
