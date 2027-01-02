import { existsSync, linkSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { copyPrivate, inspectDatabase } from "./backup.ts";
import { reviewRevocations, type RevocationMirror } from "./backup-revocations.ts";
import { openExistingHistory } from "./db.ts";
import { hasOpenJournal, replaceFile, syncDirectory } from "./file-operations.ts";
import { materializePoint } from "./incremental-backup.ts";
import { finishFrozen, reconcileFile, type Authority, type Snapshot } from "./segment-cut-ledger-mirror.ts";
import { check } from "./segment-cut-range.ts";

export { segmentLedgerHead } from "./segment-cut-ledger-mirror.ts";

/** Standalone snapshot harness. The CLI uses the same reconciliation inside its own publication locks. */
export function restoreSegmentSnapshot(source:Snapshot,destination:string,secret:string,authority:Required<Authority>) {
  const inPlace = source.kind === "frozen" && destination === source.path;
  check(inPlace || !existsSync(destination),"destination_exists");
  const scratch = mkdtempSync(join(dirname(destination),".cut-restore-"));
  const file = join(scratch,"history.db");
  try {
    const stat = inPlace ? lstatSync(source.path,{bigint:true}) : null;
    let mirror: RevocationMirror | undefined;
    if (source.kind === "frozen") {
      check(lstatSync(source.path).isFile() && !hasOpenJournal(source.path));
      copyPrivate(source.path,file);
    } else mirror = materializePoint(source.path,source.kind === "incremental" ? source.point : undefined,scratch,secret,"database").mirror;
    return authority.live.db.transaction(() => {
      // Frozen imports have a separate, session-bound withdrawal cursor.
      let review: ReturnType<typeof reviewRevocations> | undefined;
      if (source.kind !== "frozen") {
        const staged = openExistingHistory(file, secret, false);
        try { review = reviewRevocations(staged, mirror, null, authority.live.db, true); }
        finally { staged.close(); }
      }
      const recheck = reconcileFile(file,secret,authority,source.kind === "frozen" ? source : undefined);
      inspectDatabase(file,secret);
      const seq = recheck();
      review?.recheck();
      if (source.kind === "frozen" && inPlace && stat) {
        const current = lstatSync(destination,{bigint:true});
        check(current.ino === stat.ino && current.dev === stat.dev && current.ctimeNs === stat.ctimeNs &&
          current.nlink === 1n && !hasOpenJournal(destination),"snapshot_changed");
        replaceFile(file,destination);
        syncDirectory(dirname(destination));
        finishFrozen(authority.live,source.session);
      } else linkSync(file,destination);
      syncDirectory(dirname(destination));
      return seq;
    }).immediate();
  } finally { rmSync(scratch,{recursive:true,force:true}); }
}
