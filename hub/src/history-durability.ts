import { dirname } from "node:path";
import type { HubDB } from "./db.ts";
import { syncDirectory } from "./file-operations.ts";

type SQL = HubDB["db"];
const pending = new WeakSet<SQL>();
const afterCommit = new WeakMap<SQL, () => void>();

/** File removal must wait for an enclosing device/batch transaction to commit.
 * The callback reads a durable queue, so a rolled-back deletion cannot remove a file. */
export function afterReceipt(sql: SQL, drain: () => void) {
  afterCommit.set(sql, drain);
}

// A DELETE journal can reappear after power loss even when SQLite has fully
// synced the database pages. Flush its removal before giving up another copy.
export function receiptWritten(sql: SQL): void {
  if (process.platform !== "darwin" || sql.memory) return;
  pending.add(sql);
  flushPendingReceipts(sql);
}

export function flushPendingReceipts(sql: SQL): void {
  if (sql.inTransaction) return;
  if (pending.has(sql)) {
    syncDirectory(dirname(sql.name));
    pending.delete(sql);
  }
  const drain = afterCommit.get(sql);
  if (drain) {
    drain();
    afterCommit.delete(sql);
  }
}

/** Use at every enclosing commit, including device dispatch and batch imports.
 * A nested transaction releases only a savepoint. Discard its request on rollback,
 * but keep a failed post-commit sync pending for the next receipt (even a retry). */
export function receiptTransaction<T>(sql: SQL, write: () => T): T {
  const wasPending = pending.has(sql);
  let result: T;
  try { result = sql.transaction(write).immediate(); }
  catch (error) {
    if (!wasPending) pending.delete(sql);
    throw error;
  }
  flushPendingReceipts(sql);
  return result;
}

/** For a self-contained batch whose writes (including deletes) all need a
 * receipt. Keep this counter inside dispatch, away from nonce and log writes. */
export function changedBatch<T>(sql: SQL, write: () => T): T {
  return receiptTransaction(sql, () => {
    const count = sql.prepare<[], { n: number }>("SELECT total_changes() n");
    const before = count.get()!.n;
    const result = write();
    if (count.get()!.n !== before) receiptWritten(sql);
    return result;
  });
}
