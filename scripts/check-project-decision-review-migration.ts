import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { openExistingHistory, type HubDB } from "../hub/src/db.ts";
import { migrateDecisionReviewCoverage } from "../hub/src/distill/project-decisions.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import { dataDirOf, legacyDataDirOf } from "../packages/platform/paths.ts";

const usage = "Usage: bun scripts/check-project-decision-review-migration.ts <sqlite-copy> [--key-stdin]";
const [path, option, ...rest] = process.argv.slice(2);
if (!path || path.startsWith("-") || path === ":memory:" || option !== undefined && option !== "--key-stdin" || rest.length) {
  console.error(usage);
  process.exit(2);
}

try {
  const defaults = { ...process.env, RA_DATA_DIR: undefined };
  // Compare against each data directory and, when it exists, its resolved real path.
  const protectedDirs = [dataDirOf(defaults), legacyDataDirOf(defaults), process.env.RA_DATA_DIR]
    .filter((dir): dir is string => !!dir)
    .flatMap(dir => { try { return [dir, realpathSync(dir)]; } catch { return [dir]; } });
  const normalized = (file: string) => process.platform === "linux" ? file : file.toLowerCase();
  function rejectLiveDirectory(file: string) {
    for (const dir of protectedDirs) {
      const target = relative(normalized(resolve(dir)), normalized(file));
      if (!isAbsolute(target) && target !== ".." && !target.startsWith(`..${sep}`)) {
        throw new Error("Pass a database copy outside the live data directories.");
      }
    }
  }

  rejectLiveDirectory(resolve(path));
  const copy = realpathSync(path);
  rejectLiveDirectory(copy);
  const file = statSync(copy);
  if (!file.isFile() || file.nlink !== 1) throw new Error("Pass a regular database copy.");

  const key = option === "--key-stdin" ? (await Bun.stdin.text()).replace(/\r?\n$/, "") : null;
  const db = openExistingHistory(copy, key, false);
  try {
    // The offline migration only uses SQL reads and writes through DistillStore.
    const stats = migrateDecisionReviewCoverage(new DistillStore({ db } as HubDB));
    console.log(`Review table rows: ${stats.reviewRows}`);
    console.log(`Checkpoint rows imported: ${stats.importedRows}`);
    console.log(`Anchors before upgrade: ${stats.anchorsBefore}`);
    console.log(`Anchors after upgrade: ${stats.anchorsAfter}`);
  } finally {
    db.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
