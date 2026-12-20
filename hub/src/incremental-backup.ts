import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readSync, realpathSync, writeFileSync, writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { backupError, copyPrivate, inspectDatabase, readManifest, readSecretFile, readStdinSecret, resolveBackupDbKey, verifyBackup } from "./backup.ts";
import { loadConfig } from "./config.ts";
import { HubDB, openExistingHistory, openHistoryReadOnly, rekeyHistory } from "./db.ts";
import { copyLockedHistory, hasOpenJournal, removeFile, replaceFile, fullSync, syncDirectory } from "./file-operations.ts";
import { acquireBackupWork, acquireHistoryAccess, finishHistoryRestore, makeBackupWork, reapBackupWork, restoreDirectory } from "./history-access.ts";
import { isValidTimeZone, resolveTimezone } from "./hub-json.ts";
import { readHubBinding } from "./hub-binding.ts";
import { parseHistoryBackupKey, sealHistoryBackupDbKey } from "./keys.ts";
import { mirrorCutLedger, withCutRestore, type CutRestore, type RestoreNotice } from "./segment-cut-ledger-mirror.ts";
import { SECRETS_FILE } from "./secrets/index.ts";

const format = "tacit-incremental";
const blockSize = 256 * 1024;
const storeName = "Tacit Backups";
const day = 86_400_000;
const hashPattern = /^[a-f0-9]{64}$/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const pointPattern = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)(\d{3})-[a-f0-9-]{36}-[ds]$/;
const versionFile = "store.json";
const stateFile = "incremental-backup.json";

type KeyFormat = "database" | "sealed";
type DatabaseSummary = ReturnType<typeof inspectDatabase>;
type BackupPoint = { id: string | null; created_at: string; sealed: boolean };
type Store = { format: typeof format; version: 1; id: string; key_check: string };
type StoredPoint = {
  format: typeof format; version: 1; store: string; id: string; created_at: string;
  size: number; blocks: string[]; sealed: string | null; metadata: string;
};
type Metadata = { database: DatabaseSummary; timezone: string | null; models: string | null };
type SavedPoint = { path: string; created_at: string; records: number; written_bytes: number };
type BackupState = { path: string; store: string; last?: SavedPoint; error?: string };

type AdditionalFailure = "backup_destination_unavailable" | "backup_destination_other_library" | "backup_database_in_use" | "backup_not_configured" | "backup_failed";

const fail = (code: AdditionalFailure) => Object.assign(new Error(code), { code });
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const hmac = (key: string, context: string) => createHmac("sha256", key).update(context).digest();
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const asJson = (data: unknown) => JSON.stringify(data) + "\n";

function readRegular(path: string, limit: number): Buffer {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw backupError("backup_file_missing");
  if (!stat.isFile() || stat.size > limit) throw backupError("backup_bundle_invalid");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > limit || opened.dev !== stat.dev || opened.ino !== stat.ino) {
      throw backupError("backup_file_changed");
    }
    const bytes = Buffer.allocUnsafe(opened.size);
    for (let offset = 0; offset < bytes.length;) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw backupError("backup_file_changed");
      offset += count;
    }
    const after = fstatSync(fd);
    if (opened.size !== after.size || opened.mtimeMs !== after.mtimeMs || opened.ctimeMs !== after.ctimeMs) {
      throw backupError("backup_file_changed");
    }
    return bytes;
  } finally { closeSync(fd); }
}

function readJSON(path: string, limit: number): unknown {
  const bytes = readRegular(path, limit);
  try { return JSON.parse(bytes.toString("utf8")); }
  catch (error) { throw backupError("backup_bundle_invalid", error); }
}

function writeSynced(path: string, data: Buffer | string): void {
  const fd = openSync(path, "wx", 0o600);
  try { writeFileSync(fd, data); fullSync(fd); } finally { closeSync(fd); }
}

function atomicWrite(path: string, data: Buffer | string): void {
  const temp = path + "." + randomUUID() + ".tmp";
  try {
    writeSynced(temp, data);
    replaceFile(temp, path);
  } finally { removeFile(temp, { force: true }); }
}

function detached(source: string, target: string) {
  const nested = (root: string, child: string) => {
    const offset = relative(root, child);
    return !offset || (offset !== ".." && !offset.startsWith(".." + sep) && !isAbsolute(offset));
  };
  if (nested(source, target) || nested(target, source)) throw backupError("backup_target_is_source");
}

function directory(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function requireLocal(dataDir: string) {
  if (!isAbsolute(dataDir) || !directory(dataDir)) throw backupError("backup_source_missing");
  try { readHubBinding(dataDir, true); }
  catch (error) { throw backupError("backup_source_unsafe", error); }
}

function readStore(path: string): Store {
  if (!directory(path) || !directory(join(path, "blocks")) || !directory(join(path, "points"))) {
    throw fail("backup_destination_unavailable");
  }
  const store = readJSON(join(path, versionFile), 4096) as Partial<Store> | null;
  if (store?.format !== format || store.version !== 1 || !uuidPattern.test(store.id ?? "") ||
      !hashPattern.test(store.key_check ?? "")) throw backupError("backup_bundle_invalid");
  return store as Store;
}

function storeKeyMatches(store: Store, key: string): boolean {
  return timingSafeEqual(Buffer.from(store.key_check, "hex"), hmac(key, format + "/store/" + store.id));
}

function readState(dataDir: string): BackupState | null {
  const file = join(dataDir, stateFile);
  if (!exists(file)) return null;
  const state = readJSON(file, 128 * 1024) as BackupState | null;
  if (!state || typeof state.path !== "string" || !isAbsolute(state.path) || !uuidPattern.test(state.store)) {
    throw backupError("backup_bundle_invalid");
  }
  return state;
}

function saveState(dataDir: string, state: BackupState): void {
  atomicWrite(join(dataDir, stateFile), asJson(state));
  syncDirectory(dataDir);
}

export function backupStatus(dataDir: string): BackupState | null {
  requireLocal(dataDir);
  const state = readState(dataDir);
  if (!state) return null;
  try {
    if (readStore(state.path).id !== state.store) throw fail("backup_destination_unavailable");
    return state;
  } catch { return { ...state, error: "backup_destination_unavailable" }; }
}

/** Resolve a configured volume only if it still belongs to this library. */
export function cutLedgerDirectory(dataDir: string, key: string): string | null {
  try {
    const state = readState(dataDir);
    if (!state) return null;
    const store = readStore(state.path);
    return store.id === state.store && storeKeyMatches(store, key) ? state.path : null;
  } catch { return null; }
}

function configureBackup(dataDir: string, parent: string, key: string): BackupState {
  if (!isAbsolute(parent) || !directory(parent)) throw fail("backup_destination_unavailable");
  const location = realpathSync(parent);
  const path = exists(join(location, versionFile)) ? location : join(location, storeName);
  detached(realpathSync(dataDir), path);
  if (!exists(path)) {
    mkdirSync(path, { mode: 0o700 });
    const id = randomUUID();
    try {
      mkdirSync(join(path, "blocks"), { mode: 0o700 });
      mkdirSync(join(path, "points"), { mode: 0o700 });
      atomicWrite(join(path, versionFile), asJson({ format, version: 1, id, key_check: hmac(key, format + "/store/" + id).toString("hex") }));
      syncDirectory(path);
      syncDirectory(location);
    } catch (error) {
      removeFile(path, { recursive: true, force: true });
      throw error;
    }
  }
  const store = readStore(path);
  if (!storeKeyMatches(store, key)) throw fail("backup_destination_other_library");
  const previous = readState(dataDir);
  const next = previous?.path === path && previous.store === store.id ? previous : { path, store: store.id };
  saveState(dataDir, next);
  return next;
}

function pointHeader(point: Omit<StoredPoint, "metadata">): string {
  const { format, version, store, id, created_at, size, blocks, sealed } = point;
  return JSON.stringify([format, version, store, id, created_at, size, blocks, sealed]);
}

function encryptMetadata(metadata: Metadata, point: Omit<StoredPoint, "metadata">, key: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", hmac(key, format + "/point/" + point.store), nonce);
  cipher.setAAD(Buffer.from(pointHeader(point)));
  return Buffer.concat([nonce, cipher.update(JSON.stringify(metadata), "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

function readMetadata(point: StoredPoint, key: string): Metadata {
  try {
    const encrypted = Buffer.from(point.metadata, "base64");
    const cipher = createDecipheriv("aes-256-gcm", hmac(key, format + "/point/" + point.store), encrypted.subarray(0, 12));
    cipher.setAAD(Buffer.from(pointHeader(point)));
    cipher.setAuthTag(encrypted.subarray(-16));
    const data = Buffer.concat([cipher.update(encrypted.subarray(12, -16)), cipher.final()]);
    const content = JSON.parse(data.toString("utf8")) as Metadata;
    if (!content.database || (content.timezone !== null && !isValidTimeZone(content.timezone)) ||
        (content.models !== null && typeof content.models !== "string")) throw backupError("backup_bundle_invalid");
    return content;
  } catch (error) { throw backupError("backup_file_changed", error); }
}

function writeAll(fd: number, bytes: Buffer): void {
  for (let offset = 0; offset < bytes.length;) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset, null);
    if (!written) throw backupError("backup_file_changed");
    offset += written;
  }
}

function stableSnapshot(dataDir: string, target: string, key: string): void {
  const release = acquireHistoryAccess(dataDir);
  try {
    const path = join(dataDir, "history.db");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1) throw backupError("backup_source_unsafe");
    const db = openExistingHistory(path, key, false);
    try {
      db.pragma("busy_timeout=3000");
      if (db.pragma("journal_mode", { simple: true }) === "wal") throw backupError("backup_source_sidecar");
      // Reserve the writer slot only for the local encrypted clone/copy.
      db.transaction(() => {
        db.pragma("user_version");
        if (hasOpenJournal(path)) throw backupError("backup_source_sidecar");
        copyLockedHistory(path, target, constants.COPYFILE_FICLONE);
      }).immediate();
    } finally { db.close(); }
  } finally { release(); }
}

function removeVoiceClips(file: string, key: string) {
  const db = openExistingHistory(file, key, false);
  try {
    db.pragma("secure_delete=ON");
    db.transaction(() => {
      if (db.prepare("SELECT 1 FROM voice_samples LIMIT 1").get()) db.exec("DELETE FROM voice_samples");
      if (db.prepare("SELECT 1 FROM sample_requests LIMIT 1").get()) db.exec("DELETE FROM sample_requests");
    }).immediate();
  } finally { db.close(); }
}

function publishPoint(dataDir: string, path: string, store: Store, key: string, now: Date): SavedPoint {
  const { path: scratch, close } = makeBackupWork(dataDir, "backup");
  try {
    const file = join(scratch, "history.db");
    stableSnapshot(dataDir, file, key);
    removeVoiceClips(file, key);
    const database = inspectDatabase(file, key);
    const modelsPath = join(dataDir, "models.json");
    const models = exists(modelsPath) ? readRegular(modelsPath, 1024 * 1024).toString("utf8") : null;
    const sealed = sealHistoryBackupDbKey(dataDir, scratch, key)
      ? readRegular(join(scratch, SECRETS_FILE), 4096).toString("base64") : null;
    const timezone = resolveTimezone(process.env, dataDir).timezone;
    const created_at = now.toISOString();
    const id = created_at.replace(/\D/g, "") + "-" + randomUUID() + (sealed === null ? "-d" : "-s");
    const point: Omit<StoredPoint, "metadata"> = { format, version: 1, store: store.id, id, created_at, size: 0, blocks: [], sealed };
    const fd = openSync(file, "r");
    let written_bytes = 0;
    try {
      const buffer = Buffer.allocUnsafe(blockSize);
      for (;;) {
        // fill the block even if the filesystem returns a short read
        let length = 0;
        while (length < blockSize) {
          const count = readSync(fd, buffer, length, blockSize - length, null);
          if (!count) break;
          length += count;
        }
        if (!length) break;
        const bytes = buffer.subarray(0, length), hash = digest(bytes);
        const group = join(path, "blocks", hash.slice(0, 2));
        if (!exists(group)) {
          mkdirSync(group, { mode: 0o700 });
          syncDirectory(join(path, "blocks"));
        }
        if (!directory(group)) throw backupError("backup_bundle_invalid");
        const block = join(group, hash);
        if (!exists(block) || digest(readRegular(block, blockSize)) !== hash) {
          atomicWrite(block, bytes);
          syncDirectory(group);
          written_bytes += length;
        }
        point.blocks.push(hash);
        point.size += length;
      }
    } finally { closeSync(fd); }
    if (readStore(path).id !== store.id) throw fail("backup_destination_unavailable");
    const committed = { ...point, metadata: encryptMetadata({ database, timezone, models }, point, key) };
    atomicWrite(join(path, "points", id + ".json"), asJson(committed));
    syncDirectory(join(path, "points"));
    return { path, created_at, records: database.records, written_bytes };
  } finally { close(); }
}

export function saveIncrementalBackup(dataDir: string, parent?: string, scheduled = false, now = new Date()): BackupState | null {
  requireLocal(dataDir);
  reapBackupWork(dataDir);
  // An unconfigured scheduler only needs to reclaim interrupted copies.
  if (scheduled && !exists(join(dataDir, stateFile))) return null;
  const release = acquireBackupWork(dataDir, "backup");
  try {
    const key = parent === undefined ? undefined : readSecretFile(dataDir);
    const state = parent === undefined ? readState(dataDir) : configureBackup(dataDir, parent, key!);
    if (!state) return null;
    try {
      if (!directory(state.path) || !exists(join(state.path, versionFile))) throw fail("backup_destination_unavailable");
      const store = readStore(state.path);
      if (store.id !== state.store) throw fail("backup_destination_unavailable");
      if (scheduled && !state.error && state.last && now.valueOf() - Date.parse(state.last.created_at) < day) return state;
      const dbKey = key ?? readSecretFile(dataDir);
      if (!storeKeyMatches(store, dbKey)) throw fail("backup_destination_other_library");
      state.last = publishPoint(dataDir, state.path, store, dbKey, now);
      // Use the current database, not the earlier snapshot. A cut may have committed during the copy.
      const releaseHistory = acquireHistoryAccess(dataDir);
      try {
        const db = openExistingHistory(join(dataDir, "history.db"), dbKey, false);
        try { mirrorCutLedger(db, cutLedgerDirectory(dataDir, dbKey), dbKey); }
        finally { db.close(); }
      } finally { releaseHistory(); }
      delete state.error;
    } catch (error) {
      const code = (error as { code?: string }).code ?? "";
      state.error = code.startsWith("backup_") ? code : !directory(state.path) || code === "ENOENT" ? "backup_destination_unavailable" : "backup_failed";
    }
    saveState(dataDir, state);
    return state;
  } finally { release(); }
}

function readPoint(path: string, store: Store, id: string): StoredPoint {
  if (!pointPattern.test(id)) throw backupError("backup_bundle_invalid");
  const point = readJSON(join(path, "points", id + ".json"), 128 * 1024 * 1024) as StoredPoint | null;
  if (!point || point.format !== format || point.version !== 1 || point.store !== store.id || point.id !== id ||
      typeof point.created_at !== "string" || point.created_at.replace(/\D/g, "") !== id.slice(0, 17) ||
      !Number.isFinite(Date.parse(point.created_at)) || !Number.isSafeInteger(point.size) || point.size <= 0 ||
      !Array.isArray(point.blocks) || point.blocks.length !== Math.ceil(point.size / blockSize) ||
      !point.blocks.every(hash => typeof hash === "string" && hashPattern.test(hash)) ||
      (id.endsWith("-s") ? typeof point.sealed !== "string" : point.sealed !== null) ||
      typeof point.metadata !== "string") {
    throw backupError("backup_bundle_invalid");
  }
  return point;
}

function backupSource(path: string): string {
  if (!isAbsolute(path) || !directory(path)) throw fail("backup_destination_unavailable");
  const child = join(path, storeName);
  if (!exists(join(path, versionFile)) && !exists(join(path, "manifest.json")) && directory(child)) return child;
  return path;
}

export function listBackupPoints(selection: string): BackupPoint[] {
  const path = backupSource(selection);
  if (!exists(join(path, versionFile))) {
    const manifest = readManifest(path);
    return [{ id: null, created_at: manifest.created_at, sealed: manifest.included.sealed_secrets }];
  }
  readStore(path);
  return readdirSync(join(path, "points")).sort().reverse().flatMap(name => {
    if (!name.endsWith(".json")) return [];
    const id = name.slice(0, -5), stamp = pointPattern.exec(id);
    if (!stamp) return [];
    const [, y, mo, d, h, m, s, ms] = stamp;
    const created_at = `${y}-${mo}-${d}T${h}:${m}:${s}.${ms}Z`;
    return Number.isFinite(Date.parse(created_at)) ? [{ id, created_at, sealed: id.endsWith("-s") }] : [];
  });
}

function reconstruct(path: string, point: StoredPoint, file: string): void {
  const fd = openSync(file, "wx", 0o600);
  try {
    let remaining = point.size;
    for (const hash of point.blocks) {
      const parent = join(path, "blocks", hash.slice(0, 2));
      if (!directory(parent)) throw backupError("backup_file_missing");
      const bytes = readRegular(join(parent, hash), blockSize);
      if (bytes.length !== Math.min(remaining, blockSize) || digest(bytes) !== hash) throw backupError("backup_file_changed");
      writeAll(fd, bytes);
      remaining -= bytes.length;
    }
    fullSync(fd);
  } finally { closeSync(fd); }
}

export function materializePoint(path: string, id: string | undefined, scratch: string, secret: string, keyFormat: KeyFormat): { key: string; metadata: Metadata } {
  const target = join(scratch, "history.db");
  if (id === undefined) {
    const manifest = readManifest(path);
    // Reverify a private copy so a replaceable disk/USB file cannot change after validation.
    const bundle = join(scratch, "bundle");
    mkdirSync(bundle, { mode: 0o700 });
    for (const name of ["manifest.json", "checksums.sha256", ...manifest.files.map(file => file.path)]) {
      copyPrivate(join(path, name), join(bundle, name));
    }
    const verified = verifyBackup(bundle, secret, keyFormat).manifest;
    replaceFile(join(bundle, "history.db"), target);
    const settings = verified.files.some(file => file.path === "settings.json")
      ? readJSON(join(bundle, "settings.json"), 4096) as { timezone?: unknown } : null;
    if (settings?.timezone != null && !isValidTimeZone(settings.timezone)) throw backupError("backup_bundle_invalid");
    return {
      key: resolveBackupDbKey(bundle, secret, keyFormat),
      metadata: {
        database: verified.database,
        timezone: settings?.timezone ?? null,
        models: verified.included.models ? readRegular(join(bundle, "models.json"), 1024 * 1024).toString("utf8") : null,
      },
    };
  }
  const store = readStore(path), point = readPoint(path, store, id);
  if (keyFormat === "sealed" && point.sealed !== null) writeSynced(join(scratch, SECRETS_FILE), Buffer.from(point.sealed, "base64"));
  const key = keyFormat === "database" ? parseHistoryBackupKey(secret, keyFormat) : resolveBackupDbKey(scratch, secret, keyFormat);
  if (!key || !storeKeyMatches(store, key)) throw backupError("backup_key_invalid");
  const metadata = readMetadata(point, key);
  reconstruct(path, point, target);
  if (JSON.stringify(inspectDatabase(target, key)) !== JSON.stringify(metadata.database)) throw backupError("backup_database_invalid");
  return { key, metadata };
}

/** Preserve history and tombstones, while retaining the destination's local identities. */
function prepareDesktopHistory(file: string, key: string, destination: string, destinationKey: string) {
  // Reopen using the normal migration path before publishing into the real data directory.
  const staged = new HubDB(file, key, { fileMustExist: true });
  try {
    const live = exists(destination) ? openHistoryReadOnly(destination, destinationKey) : null;
    try {
      if (live && (live.prepare("SELECT 1 FROM records LIMIT 1").get() || live.prepare("SELECT 1 FROM tombstones LIMIT 1").get() ||
          live.prepare("SELECT 1 FROM devices WHERE local_only=0 LIMIT 1").get())) throw backupError("backup_target_not_empty");
      staged.db.transaction(() => {
        staged.db.exec(`
          DELETE FROM voice_samples; DELETE FROM sample_requests;
          DELETE FROM device_nonces; DELETE FROM device_changes; DELETE FROM devices;
          DELETE FROM relay_receipts; DELETE FROM relay_mailboxes; DELETE FROM relay_spaces;
          DELETE FROM relay_projection_replies;
          DELETE FROM history_import_batches; DELETE FROM history_import_ids;
          DELETE FROM history_import_changes; DELETE FROM history_import_sessions;
        `);
        if (live) {
          const ids = live.prepare<[], { id: string }>("SELECT id FROM issued_device_ids").iterate();
          const insertID = staged.db.prepare("INSERT OR IGNORE INTO issued_device_ids VALUES(?)");
          for (const row of ids) insertID.run(row.id);
          const devices = live.prepare(`SELECT id,name,platform,public_key,paired_at,last_seen,role,
            local_only,bootstrap_agent_id FROM devices`).raw().all() as unknown[][];
          const insertDevice = staged.db.prepare("INSERT INTO devices(id,name,platform,public_key,paired_at,last_seen,role,local_only,bootstrap_agent_id) VALUES(?,?,?,?,?,?,?,?,?)");
          for (const row of devices) insertDevice.run(...row);
        }
      }).immediate();
    } finally { live?.close(); }
  } finally { staged.close(); }
  rekeyHistory(file, key, destinationKey);
  inspectDatabase(file, destinationKey);
  const fd = openSync(file, process.platform === "win32" ? "r+" : "r");
  try { fullSync(fd); } finally { closeSync(fd); }
}

export function restoreDesktopBackup(selection: string, dataDir: string, id: string | undefined, secret: string, keyFormat: KeyFormat,
  options: CutRestore = {}): DatabaseSummary & RestoreNotice {
  requireLocal(dataDir);
  reapBackupWork(dataDir);
  const path = backupSource(selection);
  detached(realpathSync(path), realpathSync(dataDir));
  const releaseWork = acquireBackupWork(dataDir, "restore");
  try { return installDesktopBackup(path, dataDir, id, secret, keyFormat, options); }
  finally { releaseWork(); }
}

function installDesktopBackup(path: string, dataDir: string, id: string | undefined, secret: string, keyFormat: KeyFormat,
  options: CutRestore = {}): DatabaseSummary & RestoreNotice {
  const { path: scratch, close } = makeBackupWork(dataDir, "restore");
  try {
    const { key, metadata } = materializePoint(path, id, scratch, secret, keyFormat);
    const release = acquireHistoryAccess(dataDir, true);
    const pending = join(dataDir, restoreDirectory);
    let staged = false;
    try {
      requireLocal(dataDir);
      finishHistoryRestore(dataDir);
      const destination = join(dataDir, "history.db");
      if (hasOpenJournal(destination) || readdirSync(dataDir).some(name => /^history\.db\.(migration-|restore-)/i.test(name))) {
        throw backupError("backup_target_not_empty");
      }
      const target = lstatSync(destination, { throwIfNoEntry: false, bigint: true });
      if (target && (!target.isFile() || target.nlink !== 1n)) throw backupError("backup_target_not_empty");
      const destinationKey = target ? readSecretFile(dataDir) : loadConfig({ ...process.env, RA_DATA_DIR: dataDir }).dbKey;
      const file = join(scratch, "history.db");
      const context = { liveDir: process.env.RA_DATA_DIR ?? dataDir, ...options };
      // Windows cannot replace a file still open in the deletion verifier. Only
      // the destination is protected by our exclusive history lock, so keep a
      // separate live library's writer reservation through the rename.
      const live = process.platform === "win32" && target && context.liveDir
        ? lstatSync(join(context.liveDir, "history.db"), { throwIfNoEntry: false, bigint: true }) : undefined;
      const closeBeforeRename = live && target && live.dev === target.dev && live.ino === target.ino;
      const publish = () => replaceFile(join(pending, "history.db"), destination);
      const result = withCutRestore({ file, key, keyDir: dataDir, directory: id ? path : dirname(path),
        original: id ? undefined : join(path, "history.db") }, context, ({ recheck, warning, reconciled }) => {
        if (reconciled) metadata.database = inspectDatabase(file, key);
        prepareDesktopHistory(file, key, destination, destinationKey);
        const install = join(scratch, "install");
        mkdirSync(install, { mode: 0o700 });
        const configPath = join(dataDir, "hub.json");
        const config = exists(configPath) ? readJSON(configPath, 1024 * 1024) : {};
        if (!config || typeof config !== "object" || Array.isArray(config)) throw backupError("backup_bundle_invalid");
        const hub = { ...config } as Record<string, unknown>;
        if (metadata.timezone === null) delete hub.timezone;
        else hub.timezone = metadata.timezone;
        writeSynced(join(install, "hub.json"), asJson(hub));
        if (metadata.models !== null) {
          const models = JSON.parse(metadata.models);
          if (!models || typeof models !== "object" || Array.isArray(models)) throw backupError("backup_bundle_invalid");
          writeSynced(join(install, "models.json"), metadata.models);
        }
        replaceFile(file, join(install, "history.db"));
        syncDirectory(install);
        replaceFile(install, pending);
        staged = true;
        syncDirectory(dataDir);
        recheck();
        if (!closeBeforeRename) publish();
        return warning ? { ...metadata.database, warning } : metadata.database;
      });
      if (closeBeforeRename) publish();
      return result;
    } finally {
      try {
        if (staged) {
          syncDirectory(dataDir);
          syncDirectory(pending);
          finishHistoryRestore(dataDir);
        }
      } finally { release(); }
    }
  } finally { close(); }
}

export async function runIncrementalBackupCLI(args: string[]): Promise<void> {
  const action = args[0];
  const { values } = parseArgs({ args: args.slice(1), options: {
    "data-dir": { type: "string" }, output: { type: "string" }, bundle: { type: "string" }, point: { type: "string" },
    format: { type: "string" }, "key-stdin": { type: "boolean" },
  } });
  const dataDir = values["data-dir"], path = values.bundle;
  const keyFormat = values.format ?? "database";
  const invalid = () => backupError("backup_bundle_invalid");
  if (keyFormat !== "database" && keyFormat !== "sealed") throw invalid();
  if (action === "verify" && path && values.point && values["key-stdin"]) {
    const scratch = mkdtempSync(join(tmpdir(), "tacit-verify-"));
    try {
      const { metadata } = materializePoint(backupSource(path), values.point, scratch, await readStdinSecret(), keyFormat);
      console.log(JSON.stringify({ database: metadata.database, key_verified: true }));
    } finally { removeFile(scratch, { recursive: true, force: true }); }
  } else if (action === "points" && path) console.log(asJson(listBackupPoints(path)).trimEnd());
  else if (action === "status" && dataDir) console.log(asJson(backupStatus(dataDir)).trimEnd());
  else if ((action === "save" || action === "scheduled") && dataDir) {
    const state = saveIncrementalBackup(dataDir, action === "save" ? values.output : undefined, action === "scheduled");
    if (!state && action === "save") throw fail("backup_not_configured");
    console.log(asJson(state).trimEnd());
  } else if (action === "restore-local" && dataDir && path && values["key-stdin"]) {
    const database = restoreDesktopBackup(path, dataDir, values.point, await readStdinSecret(), keyFormat);
    console.log(asJson({ database }).trimEnd());
  } else throw invalid();
}
