import { receiptTransaction } from "./history-durability.ts";
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { DistillStore } from "./distill/store.ts";
import { excludedDistillRoot, markDistillExclusions } from "./distill/segment-exclusion.ts";
import { HubDB } from "./db.ts";
import type { HistoryChange } from "./devices/history-import.ts";
import { projectionWithdrawal } from "./devices/projection-store.ts";
import { replaceFile, syncDirectory } from "./file-operations.ts";
import { cutLedgerDirectory } from "./incremental-backup.ts";
import { cutRestoreBlocked, withCutRestore, type CutRestore, type RestoreNotice } from "./segment-cut-ledger-mirror.ts";
import { openSecretStore } from "./secrets/index.ts";

type Item = { id: string; status: "applied" | "already" | "missing" };
const idPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;

class ReconcileError extends Error {}

function page(input: string): HistoryChange[] {
  try {
    const value = JSON.parse(input);
    if (Object.keys(value).length === 1 && Array.isArray(value.changes) &&
        value.changes.length >= 1 && value.changes.length <= 200 &&
        value.changes.every((row: HistoryChange) => row != null && Object.keys(row).length === 2 &&
          typeof row.id === "string" && idPattern.test(row.id) && ["deleted", "private", "excluded"].includes(row.kind))) {
      return value.changes;
    }
  } catch { /* Invalid JSON and malformed pages share one error category. */ }
  throw new ReconcileError("invalid_changes");
}

export function reconcileHistory(file: string, key: string, changes: HistoryChange[], options: CutRestore = { liveDir: process.env.RA_DATA_DIR }): { items: Item[] } & RestoreNotice {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new ReconcileError("history_reconcile_missing");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) throw new ReconcileError("snapshot_not_frozen");
  }
  const stat = lstatSync(file, { bigint: true });
  const keyDir = dirname(file);
  const directory = cutLedgerDirectory(keyDir, key) ?? keyDir;
  return withCutRestore({ file, key, directory, keyDir, frozen: true }, options, ready => {
    const result = applyHistory(ready.file, key, changes, ready.recheck);
    if (ready.file !== file) {
      const current = lstatSync(file, { bigint: true });
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeNs !== stat.ctimeNs ||
          current.nlink !== 1n || ["-wal", "-shm", "-journal"].some(s => lstatSync(file+s, {throwIfNoEntry:false}))) {
        throw new ReconcileError("snapshot_not_frozen");
      }
      ready.recheck();
      replaceFile(ready.file, file);
      syncDirectory(keyDir);
    }
    return ready.warning ? { ...result, warning: ready.warning } : result;
  });
}

function applyHistory(file: string, key: string, changes: HistoryChange[], recheck: () => void) {
  let hub: HubDB;
  try { hub = new HubDB(file, key, { fileMustExist: true, frozen: true }); }
  catch (error) {
    if (error instanceof Error && error.message === "snapshot_schema_unsupported") {
      throw new ReconcileError(error.message);
    }
    throw error;
  }
  try {
    const tombstone = hub.db.prepare("SELECT 1 FROM tombstones WHERE id=?");
    const present = hub.db.prepare("SELECT 1 FROM records WHERE id=?");
    // Older preview builds used a copy without provenance. Match only the
    // exact fields that their private-copy operation derived from the correction.
    const legacyCopies = hub.db.prepare<[string], { id: string; corrects: string }>(`
      WITH RECURSIVE targets(id) AS (
        SELECT id FROM records WHERE id=?
        UNION
        SELECT r.id FROM records r JOIN targets t ON r.corrects=t.id WHERE r.source='manual.correction'
      )
      SELECT copy.id,copy.corrects FROM records old JOIN targets ON old.id=targets.id
      JOIN records copy ON copy.corrects=old.corrects AND copy.id!=old.id
      WHERE old.source='manual.correction' AND copy.source='manual.correction'
        AND copy.sensitivity='private' AND copy.source_ref IS NULL AND copy.device=old.device
        AND copy.kind='event' AND copy.capture='{"method":"manual"}' AND copy.t_end IS NULL
        AND copy.context IS NULL AND copy.people IS NULL AND copy.media IS NULL
        AND copy.t_start_ms>old.t_start_ms
        AND copy.title=substr(old.title,1,200) AND copy.body=substr(old.body,1,200000)`);
    const store = new DistillStore(hub);
    let ready = false;
    const prepareWithdrawal = () => {
      if (!ready) { store.prepareFrozenWithdrawal(); ready = true; }
    };
    return receiptTransaction(hub.db, () => {
      const excluded = new Set<string>();
      const items = changes.map(({ id, kind }): Item => {
        if (kind === "deleted") {
          if (present.get(id)) {
            prepareWithdrawal();
            const legacy = legacyCopies.all(id);
            hub.deleteMany([id, ...legacy.map(copy => copy.id)]);
            for (const target of new Set(legacy.map(copy => copy.corrects))) {
              const remaining = hub.effective(target);
              if (remaining && remaining.sensitivity !== "private") hub.withdrawHistoryPrivacy(hub.rootId(target)!, remaining);
            }
            return { id, status: "applied" };
          }
          return { id, status: tombstone.get(id) ? "already" : "missing" };
        }
        const original = hub.rootId(id);
        const current = original ? hub.effective(original) : null;
        if (!current) return { id, status: "missing" };
        if (kind === "excluded") {
          if (original !== id) throw new ReconcileError("invalid_changes");
          if (excluded.has(id) || excludedDistillRoot(hub, id)) return { id, status: "already" };
          excluded.add(id);
          return { id, status: "applied" };
        }
        if (current.sensitivity === "private") return { id, status: "already" };
        prepareWithdrawal();
        hub.withdrawHistoryPrivacy(original!, current);
        return { id, status: "applied" };
      });
      for (const id of excluded) if (!present.get(id)) excluded.delete(id);
      if (excluded.size) {
        prepareWithdrawal();
        projectionWithdrawal(hub.db, () => markDistillExclusions(store, excluded, Date.now()));
      }
      recheck();
      return { items };
    });
  } finally {
    hub.close();
  }
}

async function readInput() {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of Bun.stdin.stream()) {
    bytes += chunk.byteLength;
    if (bytes > 32 * 1024) throw new ReconcileError("invalid_changes");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runHistoryReconcile(
  argv: string[],
  readKey?: (dataDir: string) => string | null,
  input = readInput,
  output = console.log,
) {
  let directory: string | undefined;
  try { directory = parseArgs({ args: argv, options: { "data-dir": { type: "string" } } }).values["data-dir"]; }
  catch { throw new ReconcileError("invalid_arguments"); }
  if (!directory) throw new ReconcileError("history_reconcile_requires_data_dir");
  const changes = page(await input());
  let key: string | null;
  try { key = readKey ? readKey(directory) : openSecretStore({ dataDir: directory }).read("db-key"); }
  catch { throw new ReconcileError("history_reconcile_key_unavailable"); }
  if (!key) throw new ReconcileError("history_reconcile_key_unavailable");
  output(JSON.stringify(reconcileHistory(join(directory, "history.db"), key, changes, {liveDir: process.env.RA_DATA_DIR})));
}

export async function historyReconcileCommand(argv: string[]) {
  try { await runHistoryReconcile(argv); }
  catch (error) {
    process.stderr.write((error instanceof ReconcileError || error instanceof Error && error.message === cutRestoreBlocked ? error.message : "history_reconcile_failed") + "\n");
    process.exitCode = 1;
  }
}
