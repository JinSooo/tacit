import { existsSync, linkSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { copyPrivate, inspectDatabase } from "./backup.ts";
import { replaceFile, syncDirectory } from "./file-operations.ts";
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
    if (source.kind === "frozen") {
      check(lstatSync(source.path).isFile() && !["-wal","-shm","-journal"].some(s=>existsSync(source.path+s)));
      copyPrivate(source.path,file);
    } else materializePoint(source.path,source.kind === "incremental" ? source.point : undefined,scratch,secret,"database");
    return authority.live.db.transaction(() => {
      const recheck = reconcileFile(file,secret,authority,source.kind === "frozen" ? source : undefined);
      inspectDatabase(file,secret);
      const seq = recheck();
      if (source.kind === "frozen" && inPlace && stat) {
        const current = lstatSync(destination,{bigint:true});
        check(current.ino === stat.ino && current.dev === stat.dev && current.ctimeNs === stat.ctimeNs &&
          current.nlink === 1n && !["-wal","-shm","-journal"].some(s=>existsSync(destination+s)),"snapshot_changed");
        replaceFile(file,destination);
        syncDirectory(dirname(destination));
        finishFrozen(authority.live,source.session);
      } else linkSync(file,destination);
      syncDirectory(dirname(destination));
      return seq;
    }).immediate();
  } finally { rmSync(scratch,{recursive:true,force:true}); }
}
