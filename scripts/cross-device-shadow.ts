import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { audioMatchTextParts, matchAudioScenes, type AudioMatchCandidate, type AudioMatchLineRef, type AudioMatchScene, type AudioMatchTurn } from "../hub/src/audio-match.ts";
import { readAudioMatchScenes } from "../hub/src/conversations.ts";
import { openHistoryReadOnly } from "../hub/src/db.ts";
import { KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE, runSystemSecurity } from "../hub/src/secrets/keychain.ts";
import { dataDirOf, legacyDataDirOf } from "../packages/platform/paths.ts";

const usage = [
  "Usage: bun scripts/cross-device-shadow.ts --db <copy> [--days N] [--json <new-file>] [--show-text]",
  "Pass a standalone encrypted Tacit database copy. --days filters the last N days; the default is all dates.",
  "The script uses RA_DB_KEY when set, or reads db-key from the Mac Keychain.",
].join("\n");
const sidecars = ["-wal", "-shm", "-journal"];

// The default, legacy and RA_DATA_DIR data directories, each also by its resolved real path.
const liveRoots = (() => {
  const defaults = { ...process.env, RA_DATA_DIR: undefined };
  const dirs = [dataDirOf(defaults), legacyDataDirOf(defaults), process.env.RA_DATA_DIR].filter((dir): dir is string => !!dir);
  return [...new Set(dirs.flatMap(dir => {
    const absolute = resolve(dir);
    let real: string | undefined;
    try { real = realpathSync(absolute); } catch { real = undefined; }
    return [absolute, real].filter((p): p is string => !!p).map(p => p.toLowerCase());
  }))];
})();

function refuseLivePath(path: string) {
  const candidate = path.toLowerCase();
  if (liveRoots.some(root => candidate === root || candidate.startsWith(root + sep))) {
    throw new Error("--db and --json must be outside the Tacit data directories. Pass an independent database copy.");
  }
}

function inputPath(path: string): string {
  const absolute = resolve(path);
  refuseLivePath(absolute);
  const canonical = realpathSync(absolute);
  refuseLivePath(canonical);
  const stat = statSync(canonical);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("--db must be an independent regular file with no hard links.");
  if (sidecars.some(suffix => existsSync(canonical + suffix))) {
    throw new Error("--db has SQLite sidecar files. Pass a standalone database copy.");
  }
  return canonical;
}

function reportPath(path: string, db: string): string {
  const absolute = resolve(path);
  refuseLivePath(absolute);
  const canonical = join(realpathSync(dirname(absolute)), basename(absolute));
  refuseLivePath(canonical);
  if ([db, ...sidecars.map(suffix => db + suffix)].some(path => path.toLowerCase() === canonical.toLowerCase())) {
    throw new Error("--json must be separate from the database and its sidecar files.");
  }
  return canonical;
}

function readKey(): string {
  if (process.env.RA_DB_KEY) return process.env.RA_DB_KEY;
  for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
    const result = runSystemSecurity(["find-generic-password", "-s", service, "-a", "db-key", "-w"]);
    if (result.status === 0 && result.stdout.trim()) return result.stdout.trim();
  }
  throw new Error("Database key unavailable. Supply the copy's key in RA_DB_KEY or use its Mac Keychain.");
}

type Excerpt = { mac: string; android: string };
function reportExcerpts(scenes: AudioMatchScene[], candidates: AudioMatchCandidate[]): Map<AudioMatchCandidate, Excerpt[]> {
  const text = new Map<string, Map<number, AudioMatchTurn>>();
  for (const scene of scenes) {
    for (const root of scene.roots) {
      text.set(root.versionId, new Map(root.turns.map(turn => [turn.lineIndex, turn])));
    }
  }
  const excerpt = (lines: AudioMatchLineRef[]) => {
    const fragments = lines.map(line => {
      const turn = text.get(line.versionId)?.get(line.lineIndex);
      if (!turn) return "";
      return line.partIndex === undefined ? turn.text : audioMatchTextParts(turn)[line.partIndex] ?? "";
    });
    return Array.from(fragments.join(" ").replace(/[\p{Cc}\p{Cf}]+/gu, " ")).slice(0, 140).join("");
  };
  return new Map(candidates.filter(candidate => candidate.decision === "fold_shorter").map(candidate => {
    const last = candidate.aligned.length - 1;
    return [candidate, [0, Math.floor(last / 2), last].map(i => {
      const anchor = candidate.aligned[i]!;
      return { mac: excerpt(anchor.mac), android: excerpt(anchor.android) };
    })];
  }));
}

const iso = (time: number) => new Date(time).toISOString();
const ratio = (number: number) => number.toFixed(3);

function printCandidate(candidate: AudioMatchCandidate, excerpts?: Excerpt[]) {
  const side = (side: AudioMatchCandidate["mac"]) => `${side.device} ${side.roots.map(root =>
    root.rootId === root.versionId ? root.rootId : `${root.rootId}@${root.versionId}`).join(",")} ${iso(side.startMs)}–${iso(side.endMs)}`;
  const offset = candidate.offsetMs === null ? "unknown" : `${candidate.offsetMs}ms`;
  const residual = candidate.medianResidualMs === null ? "unknown" : `${candidate.medianResidualMs}ms`;
  const scores = `time=${ratio(candidate.timeCoverage)} text(mac/android)=${ratio(candidate.textCoverage.mac)}/${ratio(candidate.textCoverage.android)} similarity=${ratio(candidate.similarity)} anchors=${candidate.anchorCount}`;
  const fold = candidate.fold ? ` | fold_roots=${candidate.fold.rootIds.join(",")} covered_by=${candidate.fold.coveringRootIds.join(",")}` : "";
  console.log(`${candidate.decision} ${candidate.reason} | Mac ${side(candidate.mac)} | Android ${side(candidate.android)} | offset=${offset} residual=${residual} ${scores}${fold}`);
  if (!excerpts) return;
  for (const [i, lines] of excerpts.entries()) {
    console.log(`  ${i + 1} Mac     ${JSON.stringify(lines.mac)}`);
    console.log(`  ${i + 1} Android ${JSON.stringify(lines.android)}`);
  }
}

function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { db: { type: "string" }, days: { type: "string" }, json: { type: "string" }, "show-text": { type: "boolean" }, help: { type: "boolean" } },
  });
  if (values.help) { console.log(usage); return; }
  if (!values.db) throw new Error(usage);
  const path = inputPath(values.db);
  const output = values.json === undefined ? undefined : reportPath(values.json, path);
  if (output && existsSync(output)) throw new Error("--json must name a new file.");
  const days = values.days === undefined ? null : Number(values.days);
  const now = Date.now();
  const from = days === null ? Number.MIN_SAFE_INTEGER : now - days * 86_400_000;
  if (days !== null && (!Number.isSafeInteger(days) || days < 1 || !Number.isSafeInteger(from))) {
    throw new Error("--days must be a positive integer within the date range.");
  }
  const to = days === null ? Number.MAX_SAFE_INTEGER : now;
  const key = readKey();
  // Immutable SQLite URI mode keeps even auxiliary journal files untouched.
  const uri = pathToFileURL(path);
  uri.searchParams.set("immutable", "1");
  const db = openHistoryReadOnly(uri.href, key);
  try {
    db.pragma("query_only=1");
    const scenes = db.transaction(() => readAudioMatchScenes(db, from, to))();
    const candidates = matchAudioScenes(scenes);
    const excerpts = values["show-text"] ? reportExcerpts(scenes, candidates) : undefined;
    const summary = { candidates: candidates.length, fold_shorter: 0, keep_both: 0, undecided: 0 };
    for (const candidate of candidates) summary[candidate.decision]++;
    if (output) {
      writeFileSync(output, JSON.stringify({
        candidates: candidates.map(candidate => ({ ...candidate, excerpts: excerpts?.get(candidate) })),
        summary,
      }, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    }
    for (const candidate of candidates) printCandidate(candidate, excerpts?.get(candidate));
    console.log(`Summary: candidates=${summary.candidates} fold_shorter=${summary.fold_shorter} keep_both=${summary.keep_both} undecided=${summary.undecided}`);
  } finally { db.close(); }
}

try {
  // The native driver uses getenv(), which only sees values inherited by Bun.
  if (process.env.SQLITE_USE_URI !== "1") {
    const child = Bun.spawnSync([process.execPath, import.meta.path, ...process.argv.slice(2)], {
      env: { ...process.env, SQLITE_USE_URI: "1" },
      stdin: "inherit", stdout: "inherit", stderr: "inherit",
    });
    process.exitCode = child.exitCode;
  } else main();
}
catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
