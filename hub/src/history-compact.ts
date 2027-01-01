// Offline only. Build and validate a smaller encrypted file before a single
// same-volume rename. The shared hub, worker, import and backup locks all win.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, lstatSync, openSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { openExistingHistory, openHistoryReadOnly, operationOutboxKey, type HubDB } from "./db.ts";
import { copyLockedHistory, fullSync, hasOpenJournal, isSafeWindowsChild, replaceFile, syncDirectory } from "./file-operations.ts";
import { acquireBackupWork, acquireHistoryAccess, makeBackupWork, restoreDirectory } from "./history-access.ts";
import { createTraceIndexes, dropTraceIndexes } from "./operation-events.ts";
import { prunePollPage } from "./poll-retention.ts";
import { rebuildRecordFts } from "./record-fts.ts";
import { checkSummarySearch } from "./summary-search.ts";

type SQL = HubDB["db"];

// The CLI prints only categorized errors. Never include a path or a driver message.
const compactError = (code: string) => Object.assign(new Error(code), { code });

// FTS, existing cursors and export use SQLite rowids. VACUUM is allowed
// to renumber implicit rowids. Reject such a copy instead of publishing it.
function recordMap(db: SQL) {
  const digest = createHash("sha256");
  for (const table of ["records", "tombstones"]) {
    digest.update(table);
    for (const row of db.prepare(`SELECT rowid,id FROM ${table} ORDER BY rowid`).raw().iterate()) {
      digest.update(JSON.stringify(row));
      digest.update("\n");
    }
  }
  return digest.digest("hex");
}

// A queued event may change an otherwise successful trace into a retry or
// link it to a record. Let the normal service drain the queue before compacting.
function requireDrained(file: string, key: string) {
  const spool = file + ".operations-pending";
  const stat = lstatSync(spool, { throwIfNoEntry: false });
  if (hasOpenJournal(spool)) throw compactError("history_unavailable");
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw compactError("history_unavailable");
  const db = openHistoryReadOnly(spool, operationOutboxKey(key));
  try {
    if (db.prepare("SELECT 1 FROM pending UNION ALL SELECT 1 FROM loss LIMIT 1").get()) throw compactError("history_operations_pending");
  } finally { db.close(); }
}

function requireIdle(directory: string, file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || hasOpenJournal(file)
    || lstatSync(join(directory, restoreDirectory), { throwIfNoEntry: false })
    || (process.platform === "win32" && !isSafeWindowsChild(directory, file))) {
    throw compactError("history_unavailable");
  }
  return stat;
}

export function compactHistory(directory: string, key: string, now = Date.now()) {
  const file = join(directory, "history.db");
  if (!lstatSync(directory).isDirectory()) throw compactError("history_unavailable");
  const release = acquireHistoryAccess(directory, true, ".history-access", false);
  try {
    const before = requireIdle(directory, file);
    requireDrained(file, key);
    const { bavail, bsize } = statfsSync(directory, { bigint: true });
    if (bavail*bsize < before.size*3n + 128n*1024n*1024n) throw compactError("history_compaction_space");
    const unlock = acquireBackupWork(directory, "backup");
    try {
      const work = makeBackupWork(directory, "backup");
      try {
        const clone = join(work.path, "original.db"), output = join(work.path, "history.db");
        const source = openHistoryReadOnly(file, key);
        try {
          source.transaction(() => {
            if (source.pragma("user_version", { simple: true }) !== 19 ||
                source.pragma("journal_mode", { simple: true }) === "wal") throw compactError("history_version");
            copyLockedHistory(file, clone, constants.COPYFILE_FICLONE);
          })();
        } finally { source.close(); }
        const db = openExistingHistory(clone, key, false);
        let fingerprint: string, polls = 0;
        try {
          db.pragma("secure_delete=ON");
          db.pragma("temp_store=MEMORY");
          if (db.pragma("integrity_check(1)", { simple: true }) !== "ok") throw compactError("history_integrity");
          fingerprint = recordMap(db);
          db.transaction(() => {
            let after;
            do {
              const page = prunePollPage(db,now,after,2048);
              polls += page.count;
              after = page.next;
            } while (after);
            rebuildRecordFts({ db });
            // Omit the old trace indexes from VACUUM. Build their replacements
            // just once on the encrypted output, never on the live library.
            db.exec(dropTraceIndexes);
          }).immediate();
          db.pragma("auto_vacuum=INCREMENTAL");
          db.prepare("VACUUM INTO ?").run(output);
        } finally { db.close(); }
        // Reopen with the same key. A failed rekey, index, integrity or identity
        // check always leaves the original database in place.
        const check = openExistingHistory(output, key, false);
        try {
          check.pragma("temp_store=MEMORY");
          check.transaction(() => check.exec(createTraceIndexes)).immediate();
          if (check.pragma("integrity_check(1)", { simple: true }) !== "ok" ||
              check.pragma("auto_vacuum", { simple: true }) !== 2 ||
              check.pragma("user_version", { simple: true }) !== 19 ||
              recordMap(check) !== fingerprint) throw compactError("history_integrity");
          check.exec("INSERT INTO records_fts(records_fts,rank) VALUES('integrity-check',1)");
          checkSummarySearch(check);
        } finally { check.close(); }
        if (process.platform !== "win32") chmodSync(output, 0o600);
        const fd = openSync(output, process.platform === "win32" ? "r+" : "r");
        try { fullSync(fd); } finally { closeSync(fd); }
        const current = requireIdle(directory,file);
        requireDrained(file, key);
        if (current.ino !== before.ino || current.dev !== before.dev || current.mtimeNs !== before.mtimeNs ||
            current.ctimeNs !== before.ctimeNs || current.size !== before.size || hasOpenJournal(output)) throw compactError("history_changed");
        const bytes = lstatSync(output).size;
        if (bytes >= Number(before.size)) return { before: Number(before.size), after: Number(before.size), polls: 0 };
        replaceFile(output, file);
        syncDirectory(directory);
        return { before: Number(before.size), after: bytes, polls };
      } finally { work.close(); }
    } finally { unlock(); }
  } finally { release(); }
}
