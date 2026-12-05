import { constants, Database, SQLiteError } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, openSync, statSync, type BigIntStats } from "node:fs";
import { pathToFileURL } from "node:url";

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
  if ((wal && wal.size !== 0n) || statSync(source + "-journal", { throwIfNoEntry: false })) return undefined;
  const signature = (stat: BigIntStats) => `${fileIdentity(stat)}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  return `${signature(file)}:${wal ? signature(wal) : "no-wal"}`;
}

export function withHistoryDatabase<T>(source: string, read: (db: Database, fileId: string) => T): T {
  const fileId = fileIdentity(statSync(source, { bigint: true }));
  const uri = pathToFileURL(source);
  function transact(immutable: boolean) {
    uri.search = immutable ? "mode=ro&immutable=1" : "mode=ro&readonly_shm=1";
    const db = new Database(uri.href, openFlags);
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF");
      return db.transaction(() => read(db, fileId))();
    } finally {
      db.close();
    }
  }

  let result: T;
  try {
    // mode=ro alone can still create or write the WAL index. readonly_shm
    // forces the VFS to open it read-only while retaining SQLite's locks.
    result = transact(false);
  } catch (error) {
    if (!(error instanceof SQLiteError) || (error.errno & 0xff) !== 14) throw error;
    // Distinguish OS access failures (including Safari TCC) from SQLite's
    // generic CANTOPEN. Never leak the OS error's original text to the log.
    closeSync(openSync(source, "r"));
    const shm = source + "-shm";
    if (statSync(shm, { throwIfNoEntry: false })) {
      closeSync(openSync(shm, "r"));
      throw error;
    }
    const before = idleSignature(source);
    if (before === undefined) throw new HistoryDatabaseBusy();
    result = transact(true);
    if (before !== idleSignature(source)) throw new HistoryDatabaseBusy();
  }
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
