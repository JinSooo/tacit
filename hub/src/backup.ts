import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  readSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { openExistingHistory, openHistoryReadOnly } from "./db.ts";
import { hasOpenJournal, replaceFile, removeFile, syncDirectory } from "./file-operations.ts";
import { cutRestoreBlocked, withCutRestore, type CutRestore, type Publication, type RestoreNotice, type RestoreSource } from "./segment-cut-ledger-mirror.ts";
import { cutRecovery, recoveryRevocations } from "./backup-cut-keys.ts";
import { reviewRevocations, restoreWarning, type RevocationMirror, type RevocationSnapshot } from "./backup-revocations.ts";
import { dataDirOf, hubModeOf, isValidTimeZone, resolveTimezone } from "./hub-json.ts";
import { parseHistoryBackupKey, readHistoryBackupDbKey } from "./keys.ts";
import { openSecretStore } from "./secrets/index.ts";
import { SECRETS_FILE } from "./secrets/sealed-file.ts";
import { windowsPathContains } from "../../packages/platform/paths.ts";

export const BACKUP_FORMAT = "tacit-backup" as const;
export const BACKUP_VERSION = 1 as const;

type BackupFileName = "history.db" | "models.json" | typeof SECRETS_FILE | "settings.json";
type SnapshotStat = { isFile(): boolean; nlink: bigint; dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  created_at: string;
  platform: NodeJS.Platform;
  mode: "mac" | "server";
  database: {
    user_version: number;
    records: number;
    first: string | null;
    last: string | null;
  };
  included: {
    history: true;
    models: boolean;
    sealed_secrets: boolean;
    audio: false;
    extensions: false;
  };
  files: Array<{ path: BackupFileName; size: number; sha256: string }>;
}

export type BackupVerification = {
  manifest: BackupManifest;
  key_verified: boolean;
};

type BackupErrorCode =
  | "backup_bundle_exists"
  | "backup_bundle_invalid"
  | "backup_file_missing"
  | "backup_file_changed"
  | "backup_output_invalid"
  | "backup_source_missing"
  | "backup_source_sidecar"
  | "backup_source_unsafe"
  | "backup_key_required"
  | "backup_key_invalid"
  | "backup_database_invalid"
  | "backup_target_not_empty"
  | "backup_target_is_source";

export function backupError(code: BackupErrorCode, cause?: unknown): Error & { code: BackupErrorCode } {
  return Object.assign(new Error(code, cause === undefined ? undefined : { cause }), { code });
}

const fileNames: BackupFileName[] = ["history.db", "models.json", SECRETS_FILE, "settings.json"];
const isBackupFileName = (value: unknown): value is BackupFileName => typeof value === "string" && fileNames.includes(value as BackupFileName);

function regularFile(path: string): boolean {
  try { return lstatSync(path).isFile(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export function fileHash(path: string): { size: number; sha256: string } {
  const fd = openSync(path, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let size = 0;
  try {
    while (true) {
      const read = readSync(fd, buffer, 0, buffer.byteLength, null);
      if (read === 0) break;
      size += read;
      hash.update(buffer.subarray(0, read));
    }
  } finally { closeSync(fd); }
  return { size, sha256: hash.digest("hex") };
}

export function copyPrivate(source: string, target: string, created?: string[]): void {
  copyFileSync(source, target, constants.COPYFILE_EXCL);
  created?.push(target);
  if (process.platform !== "win32") chmodSync(target, 0o600);
}

function copyStablePrivate(source: string, target: string): void {
  const before = lstatSync(source, { bigint: true });
  if (!before.isFile() || before.nlink > 1 || before.isSymbolicLink()) throw backupError("backup_source_unsafe");
  copyPrivate(source, target);
  const after = lstatSync(source, { bigint: true });
  if (after.nlink !== before.nlink || after.dev !== before.dev || after.ino !== before.ino ||
      after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
    throw backupError("backup_file_changed");
  }
}

function safeBundlePath(bundle: string, name: BackupFileName): string {
  const root = resolve(bundle), path = resolve(root, name);
  if (path !== join(root, name) || path.startsWith(root + sep) === false) throw backupError("backup_bundle_invalid");
  return path;
}

export function readManifest(bundle: string): BackupManifest {
  if (!isAbsolute(bundle) || !lstatSync(bundle, { throwIfNoEntry: false })?.isDirectory()) throw backupError("backup_bundle_invalid");
  const manifestPath = join(bundle, "manifest.json");
  if (!regularFile(manifestPath)) throw backupError("backup_file_missing");
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(manifestPath, "utf8")); }
  catch (error) { throw backupError("backup_bundle_invalid", error); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw backupError("backup_bundle_invalid");
  const manifest = raw as Partial<BackupManifest>;
  if (manifest.format !== BACKUP_FORMAT || manifest.version !== BACKUP_VERSION ||
      !Array.isArray(manifest.files) || !manifest.database || !manifest.included ||
      manifest.included.history !== true || manifest.included.audio !== false || manifest.included.extensions !== false) {
    throw backupError("backup_bundle_invalid");
  }
  const names = new Set<string>();
  for (const item of manifest.files) {
    if (!item || typeof item !== "object" || !isBackupFileName(item.path) || names.has(item.path) ||
        !Number.isSafeInteger(item.size) || item.size < 0 || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      throw backupError("backup_bundle_invalid");
    }
    names.add(item.path);
  }
  if (!names.has("history.db")) throw backupError("backup_bundle_invalid");
  return manifest as BackupManifest;
}

export function inspectDatabase(file: string, key: string): BackupManifest["database"] {
  let db;
  try { db = openHistoryReadOnly(file, key); }
  catch (error) { throw backupError("backup_key_invalid", error); }
  try {
    db.pragma("query_only=ON");
    db.pragma("temp_store=MEMORY");
    if (db.pragma("journal_mode", { simple: true }) !== "delete" || db.pragma("integrity_check(1)", { simple: true }) !== "ok") {
      throw backupError("backup_database_invalid");
    }
    const version = db.pragma("user_version", { simple: true }) as unknown;
    if (!Number.isSafeInteger(version)) throw backupError("backup_database_invalid");
    const row = db.prepare<[], { count: number; first: number | null; last: number | null }>(
      "SELECT COUNT(*) count, MIN(t_start_ms) first, MAX(t_start_ms) last FROM records",
    ).get();
    if (!row || !Number.isSafeInteger(row.count) || (row.first !== null && !Number.isSafeInteger(row.first)) ||
        (row.last !== null && !Number.isSafeInteger(row.last))) throw backupError("backup_database_invalid");
    return {
      user_version: version as number,
      records: row.count,
      first: row.first === null ? null : new Date(row.first).toISOString(),
      last: row.last === null ? null : new Date(row.last).toISOString(),
    };
  } finally { db.close(); }
}

function sourceSnapshot(dataDir: string, key: string) {
  const root = resolve(dataDir), file = join(root, "history.db");
  if (!regularFile(file)) throw backupError("backup_source_missing");
  if (hasOpenJournal(file)) throw backupError("backup_source_sidecar");
  const before = lstatSync(file, { bigint: true });
  if (before.nlink > 1 || before.isSymbolicLink()) throw backupError("backup_source_unsafe");
  const database = inspectDatabase(file, key);
  const after = lstatSync(file, { bigint: true });
  if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw backupError("backup_file_changed");
  return { root, file, database, before };
}

function sourceUnchanged(file: string, before: SnapshotStat): boolean {
  if (hasOpenJournal(file)) return false;
  const after = lstatSync(file, { bigint: true });
  return after.isFile() && after.nlink === before.nlink && after.dev === before.dev && after.ino === before.ino &&
    after.size === before.size && after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs;
}

function expectedChecksums(files: Array<{ path: BackupFileName; sha256: string }>): string {
  return files.map(file => `${file.sha256}  ${file.path}`).join("\n") + "\n";
}

export function readSecretFile(dataDir: string): string {
  const key = openSecretStore({ dataDir }).read("db-key");
  if (!key) throw backupError("backup_key_required");
  return key;
}

function tempBundle(output: string): string {
  const root = resolve(output), parent = dirname(root);
  if (!isAbsolute(output) || root === parent || existsSync(root)) throw backupError(existsSync(root) ? "backup_bundle_exists" : "backup_output_invalid");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temp = join(parent, `.${root.split(sep).at(-1)}.${randomUUID()}.tmp`);
  mkdirSync(temp, { mode: 0o700 });
  return temp;
}

export function createBackup(dataDir: string, output: string, key = readSecretFile(dataDir), now = new Date(), scope: "full" | "hub-move" = "full"): BackupManifest {
  const source = sourceSnapshot(dataDir, key);
  const temp = tempBundle(output);
  try {
    copyPrivate(source.file, join(temp, "history.db"));
    if (!sourceUnchanged(source.file, source.before)) throw backupError("backup_file_changed");
    const optional: BackupFileName[] = [];
    for (const name of scope === "full" ? ["models.json", SECRETS_FILE] as const : []) {
      const path = join(source.root, name);
      if (regularFile(path)) { copyStablePrivate(path, join(temp, name)); optional.push(name); }
    }
    const timezone = (() => { try { return resolveTimezone(process.env, source.root).timezone; } catch { return null; } })();
    const settings = JSON.stringify({ mode: hubModeOf(process.env), timezone }, null, 2) + "\n";
    writeFileSync(join(temp, "settings.json"), settings, { mode: 0o600, flag: "wx" });
    optional.push("settings.json");
    const files = (["history.db", ...optional] as BackupFileName[]).map(path => ({ path, ...fileHash(join(temp, path)) }));
    const manifest: BackupManifest = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      created_at: now.toISOString(),
      platform: process.platform,
      mode: hubModeOf(process.env),
      database: source.database,
      included: { history: true, models: optional.includes("models.json"), sealed_secrets: optional.includes(SECRETS_FILE), audio: false, extensions: false },
      files,
    };
    writeFileSync(join(temp, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    writeFileSync(join(temp, "checksums.sha256"), expectedChecksums(files), { mode: 0o600, flag: "wx" });
    if (!sourceUnchanged(source.file, source.before)) throw backupError("backup_file_changed");
    verifyBackupInternal(temp, key, "database", true);
    syncDirectory(temp);
    // The full integrity check can take minutes. Keep a rollback-journal
    // read lock only across the final unchanged check and atomic rename.
    const guard = openHistoryReadOnly(source.file, key);
    try {
      guard.transaction(() => {
        guard.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get();
        if (!sourceUnchanged(source.file, source.before)) throw backupError("backup_file_changed");
        replaceFile(temp, resolve(output));
      })();
    } finally { guard.close(); }
    syncDirectory(dirname(resolve(output)));
    return manifest;
  } catch (error) {
    removeFile(temp, { recursive: true, force: true });
    throw error;
  }
}

export function verifyBackup(bundle: string, key?: string, format: "database" | "sealed" = "database"): BackupVerification {
  return verifyBackupInternal(bundle, key, format, false);
}

function verifyBackupInternal(
  bundle: string,
  key: string | undefined,
  format: "database" | "sealed",
  rawDatabaseKey: boolean,
): BackupVerification {
  const manifest = readManifest(resolve(bundle));
  const root = resolve(bundle);
  const checksumsPath = join(root, "checksums.sha256");
  if (!regularFile(checksumsPath)) throw backupError("backup_file_missing");
  if (readFileSync(checksumsPath, "utf8") !== expectedChecksums(manifest.files)) throw backupError("backup_file_changed");
  const listed = new Set(manifest.files.map(file => file.path));
  for (const file of manifest.files) {
    const path = safeBundlePath(root, file.path);
    if (!regularFile(path)) throw backupError("backup_file_missing");
    const actual = fileHash(path);
    if (actual.size !== file.size || actual.sha256 !== file.sha256) throw backupError("backup_file_changed");
  }
  const extras = readdirSync(root).filter(name => name !== "manifest.json" && name !== "checksums.sha256" && !listed.has(name as BackupFileName));
  if (extras.length) throw backupError("backup_bundle_invalid");
  if (!key) return { manifest, key_verified: false };
  if (format === "sealed" && !manifest.included.sealed_secrets) throw backupError("backup_bundle_invalid");
  const dbKey = rawDatabaseKey && format === "database" ? key : resolveBackupDbKey(root, key, format);
  const database = inspectDatabase(join(root, "history.db"), dbKey);
  if (JSON.stringify(database) !== JSON.stringify(manifest.database)) throw backupError("backup_database_invalid");
  return { manifest, key_verified: true };
}

export function resolveBackupDbKey(root: string, key: string, format: "database" | "sealed"): string {
  const parsed = parseHistoryBackupKey(key, format);
  if (!parsed) throw backupError("backup_key_invalid");
  if (format === "database") return parsed;
  if (!regularFile(join(root, SECRETS_FILE))) throw backupError("backup_bundle_invalid");
  try {
    const dbKey = readHistoryBackupDbKey(root, parsed);
    if (dbKey) return dbKey;
  } catch (error) { throw backupError("backup_key_invalid", error); }
  throw backupError("backup_key_invalid");
}

const holds = (root: string, path: string) => process.platform === "win32"
  ? windowsPathContains(root, path) : path === root || path.startsWith(root + sep);

/** Every desktop publication works on a private copy. Check the original
 * generation before cut reconciliation, hold the live writer reservation
 * through publication and re-read the independent mirror at the commit point. */
export function withBackupRestore<T>(source: RestoreSource & {
  secret: string; mirror?: RevocationMirror;
}, options: CutRestore, publish: (ready: Publication & { snapshot: RevocationSnapshot; quarantined: boolean }) => T): T {
  const { file, key, secret, mirror } = source;
  const anchor = recoveryRevocations(secret, key);
  let review: ReturnType<typeof reviewRevocations>;
  return withCutRestore({ ...source, review(live, sameKey) {
    const sql = openExistingHistory(file, key, false);
    try { review = reviewRevocations(sql, mirror, anchor, live, sameKey); }
    finally { sql.close(); }
  } }, options, ready => publish({ ...ready,
    snapshot: review.snapshot,
    quarantined: review.quarantined,
    warning: restoreWarning(review.verified, review.pending, ready.warning),
    recheck() {
      ready.recheck();
      review.recheck();
    },
  }));
}

export function restoreBackup(bundle: string, target: string, key: string, format: "database" | "sealed" = "database",
  options: CutRestore = { liveDir: process.env.RA_DATA_DIR }): BackupManifest & RestoreNotice {
  const source = resolve(bundle), destination = resolve(target);
  if (holds(source, destination) || holds(destination, source)) throw backupError("backup_target_is_source");
  if (existsSync(destination)) {
    const stat = lstatSync(destination);
    if (!stat.isDirectory() || stat.isSymbolicLink() || readdirSync(destination).length > 0) throw backupError("backup_target_not_empty");
  }
  const verified = verifyBackup(source, key, format);
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  if (!lstatSync(destination).isDirectory()) throw backupError("backup_target_not_empty");
  const pendingName = ".tacit-restore.json", pending = join(destination, pendingName);
  const created: string[] = [];
  let ownsReservation = false;
  try {
    // Reserve even an existing empty directory. Another restore may have finished during verification.
    const fd = openSync(pending, "wx", 0o600);
    ownsReservation = true;
    try {
      if (readdirSync(destination).some(name => name !== pendingName)) throw backupError("backup_target_not_empty");
      writeFileSync(fd, JSON.stringify(verified.manifest, null, 2) + "\n");
    } finally { closeSync(fd); }
    for (const file of verified.manifest.files) {
      if (file.path !== "history.db") copyPrivate(safeBundlePath(source, file.path), join(destination, file.path), created);
    }
    if (verified.manifest.files.some(file => file.path === "settings.json")) {
      const settings = JSON.parse(readFileSync(join(destination, "settings.json"), "utf8"));
      if (isValidTimeZone(settings?.timezone)) {
        const config = join(destination, "hub.json");
        const fd = openSync(config, "wx", 0o600);
        created.push(config);
        try { writeFileSync(fd, JSON.stringify({ timezone: settings.timezone }, null, 2) + "\n"); }
        finally { closeSync(fd); }
      }
    }
    const scratch = mkdtempSync(join(destination, ".cut-restore-"));
    try {
      const original = join(source, "history.db"), file = join(scratch, "history.db");
      copyPrivate(original, file);
      if (fileHash(file).sha256 !== verified.manifest.files.find(f => f.path === "history.db")!.sha256) {
        throw backupError("backup_file_changed");
      }
      const dbKey = resolveBackupDbKey(destination, key, format);
      const recovery = cutRecovery(key, dbKey, file);
      return withBackupRestore({ file, key: dbKey, original, directory: dirname(source), keyDir: destination, secret: key },
        { keys: recovery?.keys, ...options }, ({ recheck, warning, reconciled, quarantined }) => {
          if (recovery === null && !reconciled) throw Object.assign(new Error(cutRestoreBlocked), { code: cutRestoreBlocked });
          if (reconciled || quarantined) {
            verified.manifest.database = inspectDatabase(file, dbKey);
            Object.assign(verified.manifest.files.find(f => f.path === "history.db")!, fileHash(file));
            writeFileSync(pending, JSON.stringify(verified.manifest, null, 2) + "\n");
          }
          copyPrivate(pending, join(destination, "backup-manifest.json"), created);
          const target = join(destination, "history.db");
          recheck();
          linkSync(file, target);
          created.push(target);
          syncDirectory(destination);
          return warning ? { ...verified.manifest, warning } : verified.manifest;
        });
    } finally { removeFile(scratch, { recursive: true, force: true }); }
  } catch (error) {
    for (const path of created) removeFile(path, { force: true });
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw backupError("backup_target_not_empty", error);
    throw error;
  } finally {
    if (ownsReservation) removeFile(pending, { force: true });
  }
}

export async function readStdinSecret(limit = 4096): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buffer);
      size += buffer.length;
      if (size > limit) throw backupError("backup_key_invalid");
    }
    const secret = Buffer.concat(chunks);
    try { return secret.toString("utf8").trim(); }
    finally { secret.fill(0); }
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

function usage(): string {
  return "用法：backup create --data-dir <目录> --output <备份目录> | backup verify --bundle <备份目录> [--data-dir <目录>] [--format database|sealed] [--key-stdin] | backup restore --bundle <备份目录> --data-dir <新目录> [--format database|sealed] --key-stdin"
    + "\nbackup save --data-dir <数据目录> [--output <已有文件夹> [--drive --media include]] | backup pack --data-dir <数据目录> --output <已有文件夹> | backup disconnect-drive --data-dir <数据目录> | backup status --data-dir <数据目录>"
    + "\nbackup points --bundle <备份目录或文件> | backup verify --bundle <备份目录或文件> --point <恢复点> [--format database|sealed] --key-stdin"
    + "\nbackup verify-recovery --data-dir <本机数据目录> [--format database|sealed] (--bundle <备份目录或文件> [--point <恢复点>] --key-stdin | --cloud-stdin --point <恢复点>)"
    + "\nbackup recordings --data-dir <本机数据目录> --point <恢复点> [--format database|sealed] (--bundle <备份目录或文件> --key-stdin | --cloud-stdin)"
    + "\nbackup export-media --data-dir <本机数据目录> --point <恢复点> --output <已有文件夹> [--recording <选择码>] [--format database|sealed] (--bundle <备份目录或文件> --key-stdin | --cloud-stdin)"
    + "\nbackup restore-local --bundle <备份目录或文件> --data-dir <本机数据目录> [--point <恢复点>] [--format database|sealed] --key-stdin";
}

export async function runBackupCLI(argv: string[]): Promise<void> {
  const action = argv[0];
  if (!action || !["create", "verify", "restore"].includes(action)) throw new Error(usage());
  const { values } = parseArgs({ args: argv.slice(1), options: {
    "data-dir": { type: "string" }, output: { type: "string" }, bundle: { type: "string" },
    format: { type: "string" }, "key-stdin": { type: "boolean" },
  } });
  const format = values.format === undefined ? "database" : values.format;
  if (format !== "database" && format !== "sealed") throw backupError("backup_key_invalid");
  if (action === "create") {
    if (!values.output || !values["data-dir"] || values["key-stdin"]) throw new Error(usage());
    console.log(JSON.stringify(createBackup(values["data-dir"], values.output)));
    return;
  }
  if (!values.bundle) throw new Error(usage());
  const key = values["key-stdin"] ? await readStdinSecret() : values["data-dir"] ? readSecretFile(values["data-dir"]) : undefined;
  if (action === "verify") {
    console.log(JSON.stringify(verifyBackup(values.bundle, key, format)));
    return;
  }
  if (!values["data-dir"] || !key) throw new Error(usage());
  console.log(JSON.stringify(restoreBackup(values.bundle, values["data-dir"], key, format, {liveDir: dataDirOf()})));
}
