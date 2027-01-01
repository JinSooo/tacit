import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readSync, realpathSync, statfsSync, writeFileSync, writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { backupError, copyPrivate, inspectDatabase, readManifest, readSecretFile, readStdinSecret, resolveBackupDbKey, verifyBackup } from "./backup.ts";
import { loadConfig } from "./config.ts";
import { HubDB, openExistingHistory, openHistoryReadOnly, rekeyHistory } from "./db.ts";
import { copyLockedHistory, hasOpenJournal, isSafeWindowsChild, removeFile, replaceFile, fullSync, syncDirectory, unlinkFile } from "./file-operations.ts";
import { acquireBackupWork, acquireHistoryAccess, finishHistoryRestore, makeBackupWork, reapBackupWork, restoreDirectory } from "./history-access.ts";
import { isValidTimeZone, resolveTimezone } from "./hub-json.ts";
import { readHubBinding } from "./hub-binding.ts";
import { parseHistoryBackupKey, sealHistoryBackupDbKey } from "./keys.ts";
import { acknowledgeCutMirror, committedCuts, cutMirrorFile, encodeCutMirror, mirrorCutLedger, readCutMirror, withCutRestore, type CutRestore, type RestoreNotice } from "./segment-cut-ledger-mirror.ts";
import { cutRecovery } from "./backup-cut-keys.ts";
import { seal, unseal, unsealBytes } from "./backup-envelope.ts";
import { CloudStorage, cloudError, cloudTarget, ledgerObject, type CloudTarget, type PendingDelete } from "./backup-cloud.ts";
import { BackupInventory, changedPlan, monthlyUploads, retentionCount, spaceWarning, storageReference, unsafeCleanup,
  type BlockRef, type UploadMonth } from "./backup-space.ts";
import { archiveOriginals, estimateOriginals, matchesOriginal, newOriginals, originalsError, recoverOriginal, validateOriginals,
  type Originals, type MediaScope, type MediaCounts, type MediaObject, type OriginalSource } from "./backup-originals.ts";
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
type Metadata = { media?: Originals; database: DatabaseSummary; timezone: string | null; models: string | null; tags?: (string | null)[] };
type SavedPoint = { media?: MediaCounts; path: string; created_at: string; records: number; written_bytes: number };
type Selection = { media_scope?: MediaScope; include_media?: boolean };
type CloudProfile = CloudTarget & Selection & { uploads?: UploadMonth };
function selected(profile?: Selection | null): MediaScope {
  if (profile?.media_scope === "audio" || profile?.media_scope === "frames") return profile.media_scope;
  return profile?.include_media === true ? "include" : "exclude";
}
function selection(scope: MediaScope): Selection {
  return { include_media: scope === "include", media_scope: scope === "audio" || scope === "frames" ? scope : undefined };
}
type BackupState = Selection & { path: string; store: string; cloud?: string; pointId?: string; cutSeq?: number; last?: SavedPoint; error?: string };

type AdditionalFailure = "backup_destination_unavailable" | "backup_destination_other_library" | "backup_database_in_use" | "backup_not_configured" | "backup_selection_changed" | "backup_failed";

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
  return validateStore(readJSON(join(path, versionFile), 4096));
}

function validateStore(value: unknown) {
  const store = value as Partial<Store> | null;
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
  if (!state || typeof state.path !== "string" || !uuidPattern.test(state.store) ||
      (state.cloud === undefined ? !isAbsolute(state.path) : typeof state.cloud !== "string" || !state.cloud || isAbsolute(state.path))) {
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
  if (!state || state.cloud) return state;
  try {
    if (readStore(state.path).id !== state.store) throw fail("backup_destination_unavailable");
    return state;
  } catch { return { ...state, error: "backup_destination_unavailable" }; }
}

/** Resolve a configured volume only if it still belongs to this library. */
export function cutLedgerDirectory(dataDir: string, key: string): string | null {
  try {
    const state = readState(dataDir);
    if (!state || state.cloud) return null;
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
  return previous?.path === path && previous.store === store.id ? previous : { path, store: store.id };
}

function pointHeader(point: Omit<StoredPoint, "metadata">): string {
  const { format, version, store, id, created_at, size, blocks, sealed } = point;
  return JSON.stringify([format, version, store, id, created_at, size, blocks, sealed]);
}

function encryptMetadata(metadata: Metadata, point: Omit<StoredPoint, "metadata">, key: string): string {
  return seal(metadata, key, "point/" + point.store, pointHeader(point));
}

function readMetadata(point: StoredPoint, key: string): Metadata {
  try {
    const content = unseal(point.metadata, key, "point/" + point.store, pointHeader(point)) as Metadata;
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

function prepareSnapshot(dataDir: string, scratch: string, store: Store, key: string, now: Date) {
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
  const metadata: Metadata = { database, timezone, models };
  return { file, point, metadata };
}

function* blocks(file: string, point: Pick<StoredPoint, "size" | "blocks">) {
  const fd = openSync(file, "r");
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
      point.blocks.push(hash);
      point.size += length;
      yield { bytes, hash };
    }
  } finally { closeSync(fd); }
}

function publishPoint(dataDir: string, path: string, store: Store, key: string, now: Date,
  include: MediaScope, source?: OriginalSource): SavedPoint {
  const { path: scratch, close } = makeBackupWork(dataDir, "backup");
  try {
    const { file, point, metadata } = prepareSnapshot(dataDir, scratch, store, key, now);
    let written_bytes = 0;
    const save = (hash: string, bytes: Buffer, media?: MediaObject) => {
      const group = join(path, "blocks", hash.slice(0, 2));
      if (!exists(group)) {
        mkdirSync(group, { mode: 0o700 });
        syncDirectory(join(path, "blocks"));
      }
      if (!directory(group)) throw backupError("backup_bundle_invalid");
      const block = join(group, hash);
      const current = exists(block) ? readRegular(block, media?.size ?? blockSize) : null;
      if (!current || !(media ? matchesOriginal(media, current, key, store.id) : digest(current) === hash)) {
        atomicWrite(block, bytes);
        syncDirectory(group);
        written_bytes += bytes.length;
      }
    };
    for (const { bytes, hash } of blocks(file, point)) save(hash, bytes);
    if (include !== "exclude") {
      metadata.media = newOriginals();
      for (const { item, bytes } of archiveOriginals(dataDir, file, key, store.id, metadata.media, include, source)) {
        save(item.hash, bytes, item);
      }
      const db = openHistoryReadOnly(file, key);
      try {
        if (JSON.stringify(committedCuts(db)) !== JSON.stringify(liveCuts(dataDir, key))) throw backupError("backup_file_changed");
      } finally { db.close(); }
    }
    if (readStore(path).id !== store.id) throw fail("backup_destination_unavailable");
    const committed = { ...point, metadata: encryptMetadata(metadata, point, key) };
    atomicWrite(join(path, "points", point.id + ".json"), asJson(committed));
    syncDirectory(join(path, "points"));
    return { path, created_at: point.created_at, records: metadata.database.records, written_bytes,
      ...(metadata.media ? { media: metadata.media.counts } : {}) };
  } finally { close(); }
}

export function saveIncrementalBackup(dataDir: string, parent?: string, scheduled = false, now = new Date(),
  includeMedia?: MediaScope, source?: OriginalSource): BackupState | null {
  requireLocal(dataDir);
  reapBackupWork(dataDir);
  // An unconfigured scheduler only needs to reclaim interrupted copies.
  if (scheduled && !exists(join(dataDir, stateFile))) return null;
  const release = acquireBackupWork(dataDir, "backup");
  try {
    const key = parent === undefined ? undefined : readSecretFile(dataDir);
    const state = parent === undefined ? readState(dataDir) : configureBackup(dataDir, parent, key!);
    if (!state) return null;
    if (parent === undefined && includeMedia === "include") checkDesktopSelection(state);
    if (state.cloud) throw fail("backup_destination_unavailable");
    if (includeMedia !== undefined) Object.assign(state, selection(includeMedia));
    // A retry after an interrupted snapshot must see the destination and media selection together.
    if (parent !== undefined || includeMedia !== undefined) saveState(dataDir, state);
    try {
      if (!directory(state.path) || !exists(join(state.path, versionFile))) throw fail("backup_destination_unavailable");
      const store = readStore(state.path);
      if (store.id !== state.store) throw fail("backup_destination_unavailable");
      if (scheduled && !state.error && state.last && now.valueOf() - Date.parse(state.last.created_at) < day) return state;
      const dbKey = key ?? readSecretFile(dataDir);
      if (!storeKeyMatches(store, dbKey)) throw fail("backup_destination_other_library");
      state.last = publishPoint(dataDir, state.path, store, dbKey, now, selected(state), source);
      // Use the current database, not the earlier snapshot. A cut may have committed during the copy.
      const releaseHistory = acquireHistoryAccess(dataDir);
      try {
        const db = openExistingHistory(join(dataDir, "history.db"), dbKey, false);
        try {
          const seq = mirrorCutLedger(db, cutLedgerDirectory(dataDir, dbKey), dbKey);
          if (seq) state.cutSeq = seq;
        }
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
  return validatePoint(readJSON(join(path, "points", id + ".json"), 128 * 1024 * 1024), store, id);
}

function validatePoint(value: unknown, store: Store, id: string): StoredPoint {
  const point = value as StoredPoint | null;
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
  return pointNames(readdirSync(join(path, "points")));
}

function pointNames(names: string[]): BackupPoint[] {
  return names.sort().reverse().flatMap(name => {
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
  const { key, metadata } = unlockPoint(scratch, point, store, secret, keyFormat);
  reconstruct(path, point, target);
  if (JSON.stringify(inspectDatabase(target, key)) !== JSON.stringify(metadata.database)) throw backupError("backup_database_invalid");
  return { key, metadata };
}

function unlockPoint(scratch: string, point: StoredPoint, store: Store, secret: string, keyFormat: KeyFormat) {
  if (keyFormat === "sealed" && point.sealed !== null) writeSynced(join(scratch, SECRETS_FILE), Buffer.from(point.sealed, "base64"));
  const key = keyFormat === "database" ? parseHistoryBackupKey(secret, keyFormat) : resolveBackupDbKey(scratch, secret, keyFormat);
  if (!key || !storeKeyMatches(store, key)) throw backupError("backup_key_invalid");
  const metadata = readMetadata(point, key);
  return { key, metadata };
}

/** Preserve history and tombstones, while retaining the destination's local identities. */
function prepareDesktopHistory(file: string, key: string, destination: string | undefined, destinationKey: string) {
  // Reopen using the normal migration path before publishing into the real data directory.
  const staged = new HubDB(file, key, { fileMustExist: true });
  try {
    const live = destination && exists(destination) ? openHistoryReadOnly(destination, destinationKey) : null;
    try {
      if (live && (live.prepare("SELECT 1 FROM records LIMIT 1").get() || live.prepare("SELECT 1 FROM tombstones LIMIT 1").get() ||
          live.prepare("SELECT 1 FROM devices WHERE local_only=0 LIMIT 1").get())) throw backupError("backup_target_not_empty");
      staged.db.transaction(() => {
        const cuts = committedCuts(staged.db);
        if (cuts) staged.db.prepare("INSERT OR REPLACE INTO distill_state(k,v) VALUES('cut_ledger_hub',json_quote(?))").run(cuts.hub);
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

function validateModels(models: string) {
  let parsed: unknown;
  try { parsed = JSON.parse(models); }
  catch { throw backupError("backup_bundle_invalid"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw backupError("backup_bundle_invalid");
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
    return installPreparedHistory(dataDir, scratch, path, id, key, metadata, options, secret);
  } finally { close(); }
}

function installPreparedHistory(dataDir: string, scratch: string, path: string, id: string | undefined,
  key: string, metadata: Metadata, options: CutRestore, secret: string) {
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
    const recovery = cutRecovery(secret, key, file);
    const context = { liveDir: process.env.RA_DATA_DIR ?? dataDir, keys: recovery?.keys, ...options };
    // Windows cannot replace a file still open in the deletion verifier. Only
    // the destination is protected by our exclusive history lock, so keep a
    // separate live library's writer reservation through the rename.
    const live = process.platform === "win32" && target && context.liveDir
      ? lstatSync(join(context.liveDir, "history.db"), { throwIfNoEntry: false, bigint: true }) : undefined;
    const closeBeforeRename = live && target && live.dev === target.dev && live.ino === target.ino;
    const publish = () => replaceFile(join(pending, "history.db"), destination);
    const result = withCutRestore({ file, key, keyDir: dataDir, directory: id ? path : dirname(path),
      original: id ? undefined : join(path, "history.db") }, context, ({ recheck, warning, reconciled }) => {
      // The key export proves a later deletion. Only a live ledger that has
      // already replayed the cuts can make this pre-cut database safe to install.
      if (recovery === null && !reconciled) throw originalsError("backup_cut_unverified");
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
        validateModels(metadata.models);
        writeSynced(join(install, "models.json"), metadata.models);
      }
      replaceFile(file, join(install, "history.db"));
      syncDirectory(install);
      replaceFile(install, pending);
      staged = true;
      syncDirectory(dataDir);
      recheck();
      recovery?.install(dataDir);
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
}


const cloudBatch = 6;

function jsonBytes(data: Buffer | null): unknown {
  try { return JSON.parse(data!.toString("utf8")); }
  catch { throw backupError("backup_bundle_invalid"); }
}

// A display label can describe several buckets or folders on the same host.
// Bind desktop confirmation to the sealed destination, without exposing it.
function selectionId(state: BackupState) {
  return digest(Buffer.from(asJson([state.path, state.store, state.cloud, selected(state)])));
}

// Called under the backup lock, before any write or upload. Normal CLI calls
// do not set the desktop-only environment variable and keep their existing API.
function checkDesktopSelection(state: BackupState) {
  const expected = process.env.RA_BACKUP_SELECTION;
  if (expected !== undefined && expected !== selectionId(state)) throw fail("backup_selection_changed");
}

function publicStatus(state: BackupState | null) {
  if (!state) return null;
  const { path, last, error, cloud, store, cutSeq, include_media } = state;
  const confirmation = process.env.RA_BACKUP_SELECTION && selected(state) !== "include"
    ? { selection_id: selectionId(state) } : {};
  return { path, last, error, ...confirmation, ...(state.media_scope ? { media_scope: state.media_scope } : {}), ...(include_media ? { include_media: true } : {}), ...(cloud ? { cloud: true } : { store }), ...(cutSeq ? { requires_cut_key: true } : {}) };
}

function cloudFailure(error: unknown) {
  const code = (error as { code?: string })?.code ?? "";
  if (/^backup_[a-z_]+$/.test(code)) return code;
  if (["stale_head", "invalid_mirror", "incomplete_ledger"].includes(code)) return "backup_cut_unverified";
  return code === "ENOSPC" ? "backup_failed" : "backup_cloud_network";
}

// Never put retry state in the cloud, or tie it to a replaceable account
// credential. Only the writer holding the backup lock advances these receipts.
function cloudReceipt(dataDir: string, key: string, purpose: string, ...identity: string[]) {
  const binding = hmac(key, asJson([purpose, ...identity])).toString("hex");
  const path = join(dataDir, ".backup-" + purpose + "-" + binding);
  const limit = 128 * 1024 * 1024;
  const value = exists(path) ? unseal(readRegular(path, limit).toString("utf8"), key, purpose, binding) : undefined;
  const save = (value?: unknown) => {
    if (value === undefined) unlinkFile(path);
    else {
      const data = seal(value, key, purpose, binding);
      if (data.length > limit) throw unsafeCleanup();
      atomicWrite(path, data);
    }
    syncDirectory(dataDir);
  };
  return { value, save };
}

// This library has one writer. If a mutable object has no usable precondition,
// a disconnected PUT can still land after restart. Never send a second such
// write until we observe the exact bytes of the first one.
function pendingCloudWrite(dataDir: string, key: string, object: string[], current: Buffer | null) {
  const receipt = cloudReceipt(dataDir, key, "cloud-write", ...object);
  if (receipt.value !== undefined) {
    if (!current || receipt.value !== digest(current)) throw backupError("backup_file_changed");
    receipt.save();
  }
  return (bytes: Buffer, conditional: boolean) => {
    if (conditional) return;
    receipt.save(digest(bytes));
    return () => receipt.save();
  };
}

// A timed-out manifest PUT can become visible after the next successful
// backup. Until it's in the authenticated inventory, protect its references
// from cleanup without preventing unrelated backups or cleanups.
function pendingPoints(dataDir: string, key: string, store: Store) {
  const receipt = cloudReceipt(dataDir, key, "point-refs", store.id);
  const pending = receipt.value === undefined ? [] : receipt.value;
  if (!Array.isArray(pending) || !pending.every(p => typeof p?.id === "string" && pointPattern.test(p.id) &&
    Array.isArray(p.blocks) && p.blocks.every((h: unknown) => typeof h === "string" && hashPattern.test(h)))) throw unsafeCleanup();
  return {
    start(point: StoredPoint, metadata: Metadata) {
      const blocks = [...point.blocks, ...(metadata.media?.files.map(f => f.hash) ?? [])];
      receipt.save([...pending, { id: point.id, blocks }]);
      return () => receipt.save(pending.length ? pending : undefined);
    },
    check(inventory: BackupInventory) {
      if (!pending.length) return;
      const ids = new Set(inventory.points.map(p => p.id));
      const unseen = pending.filter(p => !ids.has(p.id));
      if (unseen.length !== pending.length) receipt.save(unseen.length ? unseen : undefined);
      if (unseen.some(p => p.blocks.some((hash: string) => inventory.expired.has(hash)))) throw unsafeCleanup();
    },
  };
}

// The cleanup receipt authorizes a whole plan, including blocks we may never
// reach. Keep its in-flight DELETEs separately so advancing the cursor doesn't
// rewrite a large receipt, and changing credentials cannot bypass a pending delete.
function trackBlockDeletes(remote: CloudStorage, dataDir: string, key: string, store: Store, target: CloudTarget) {
  const receipt = cloudReceipt(dataDir, key, "block-deletes", store.id);
  const pending = new Map<string, PendingDelete>();
  if (receipt.value !== undefined) {
    const saved = receipt.value;
    if (!Array.isArray(saved)) throw unsafeCleanup();
    for (const pair of saved) {
      if (!Array.isArray(pair) || pair.length !== 2) throw unsafeCleanup();
      const [hash, entry] = pair;
      if (typeof hash !== "string" || !hashPattern.test(hash) || pending.has(hash) || !Array.isArray(entry?.earlier) ||
          !entry.earlier.every((tag: unknown) => typeof tag === "string") ||
          (entry.legacy !== undefined && (entry.legacy !== true || entry.tag !== null)) ||
          (entry.version !== undefined && typeof entry.version !== "string") ||
          (entry.tag !== undefined && entry.tag !== null && typeof entry.tag !== "string")) throw unsafeCleanup();
      pending.set(hash, entry);
    }
  }
  const persist = () => receipt.save(pending.size ? [...pending] : undefined);
  // Older plans did not identify individual requests. An absent block may
  // have been removed by a second attempt while the first is still in flight.
  const { path, binding } = cleanupReceipt(dataDir, key, store.id, target);
  const legacy = readCleanup(path, key, binding);
  if (legacy?.some(pair => pair.length === 2)) {
    for (const [hash, , tracked] of legacy) {
      if (!tracked) pending.set(hash, { legacy: true, tag: null, earlier: [] });
    }
    // Mark the plan migrated only after all possible DELETEs are durable.
    if (pending.size) persist();
    writeCleanup(path, key, binding, legacy);
  }
  // Old bindings included the login. After a credential change the same
  // folder can be reachable through another binding. Other authenticated
  // plans can veto reuse of an exact hash, never authorize removal here.
  const aliases = new Set<string>();
  for (const name of readdirSync(dataDir)) {
    const other = /^\.backup-cleanup-([a-f0-9]{64})$/.exec(name)?.[1];
    if (!other || other === binding) continue;
    for (const [hash, , tracked] of readCleanup(join(dataDir, name), key, other) ?? []) {
      if (!tracked) aliases.add(hash);
    }
  }
  remote.trackDeletes(pending, persist, aliases);
}

async function remoteStore(remote: CloudStorage, create?: { dataDir: string; key: string; target: CloudTarget }): Promise<Store> {
  const raw = await remote.get(versionFile, 4096, !!create);
  const guard = create && pendingCloudWrite(create.dataDir, create.key,
    [versionFile, create.target.provider, create.target.endpoint, create.target.bucket ?? ""], raw);
  if (raw) return validateStore(jsonBytes(raw));
  const id = randomUUID();
  const store: Store = { format, version: 1, id, key_check: hmac(create!.key, format + "/store/" + id).toString("hex") };
  await remote.put(versionFile, Buffer.from(asJson(store)), true, guard);
  return store;
}

// Keep deletion evidence outside the dated points. A missing or damaged watermark must
// never silently turn an old cloud snapshot into a pre-deletion history.
const ledgerLimit = 96 * 1024 * 1024;
async function fetchLedger(remote: CloudStorage, scratch: string, store: Store, key: string) {
  return decodeLedger((await remote.get(ledgerObject, ledgerLimit))!, scratch, store, key);
}

function decodeLedger(raw: Buffer, scratch: string, store: Store, key: string) {
  const mirror = unseal(raw.toString("utf8"), key, "cloud-ledger", store.id);
  if (mirror === null) return null;
  if (typeof mirror !== "string") throw backupError("backup_bundle_invalid");
  writeSynced(join(scratch, cutMirrorFile), mirror);
  return readCutMirror(scratch, key);
}

function liveCuts(dataDir: string, key: string) {
  const release = acquireHistoryAccess(dataDir);
  try {
    const db = openHistoryReadOnly(join(dataDir, "history.db"), key);
    try { return committedCuts(db); } finally { db.close(); }
  } finally { release(); }
}

async function publishLedger(remote: CloudStorage, store: Store, dataDir: string, key: string, scratch: string,
  expected?: { head: ReturnType<typeof committedCuts>; fingerprint: string }) {
  // Use the validator of the authenticated GET, never a separate HEAD. At
  // the end of the upload recheck even if there were no further local cuts.
  const raw = await remote.read(ledgerObject, ledgerLimit, !expected);
  const guard = pendingCloudWrite(dataDir, key, [ledgerObject, store.id], raw?.bytes ?? null);
  if (expected && (!raw || digest(raw.bytes) !== expected.fingerprint)) throw backupError("backup_file_changed");
  if (!raw && (await remote.points()).length) throw backupError("backup_file_missing");
  const prior = expected ? expected.head : raw && decodeLedger(raw.bytes, scratch, store, key);
  const head = liveCuts(dataDir, key);
  if (prior && !head) throw backupError("backup_file_changed");
  if (raw && asJson(head) === asJson(prior)) {
    return { head, fingerprint: expected?.fingerprint ?? digest(raw.bytes) };
  }
  const mirror = head ? encodeCutMirror(head, key, prior) : null;
  const bytes = Buffer.from(seal(mirror, key, "cloud-ledger", store.id));
  await remote.put(ledgerObject, bytes, raw ? raw.tag ?? false : true, guard, raw);
  return { head, fingerprint: digest(bytes) };
}

function acknowledgeCloudCuts(dataDir: string, key: string, seq: number) {
  const release = acquireHistoryAccess(dataDir);
  try {
    const db = openExistingHistory(join(dataDir, "history.db"), key, false);
    try { acknowledgeCutMirror(db, seq); } finally { db.close(); }
  } finally { release(); }
}

async function verifiedBlockTags(remote: CloudStorage, store: Store, key: string, id?: string) {
  const tags = new Map<string, string>();
  if (!id || !pointPattern.test(id)) return tags;
  const raw = await remote.get("points/" + id + ".json", 128 * 1024 * 1024, true);
  if (!raw) return tags;
  try {
    const point = validatePoint(jsonBytes(raw), store, id);
    const metadata = readMetadata(point, key);
    for (const item of metadata.media?.files ?? []) {
      if (item.tag && hashPattern.test(item.hash)) tags.set(item.hash, item.tag);
    }
    metadata.tags?.forEach((tag, i) => {
      if (typeof tag === "string" && point.blocks[i]) tags.set(point.blocks[i]!, tag);
    });
  } catch {
    // A damaged older point cannot vouch for any block. Verify the bytes again.
    tags.clear();
  }
  return tags;
}

// Use one local snapshot, never a second full-size permanent copy. No network call
// runs inside a SQLite transaction. The manifest is published last.
async function publishCloud(dataDir: string, scratch: string, remote: CloudStorage, store: Store, target: CloudTarget,
  key: string, path: string, now: Date, include: MediaScope, previousId?: string, source?: OriginalSource) {
  // Revoke stale points before uploading any blocks, even when storage is almost full.
  let watermark = await publishLedger(remote, store, dataDir, key, scratch);
  trackBlockDeletes(remote, dataDir, key, store, target);
  const tags = await verifiedBlockTags(remote, store, key, previousId);
  const { file, point, metadata } = prepareSnapshot(dataDir, scratch, store, key, now);
  const db = openHistoryReadOnly(file, key);
  let snapshotCuts;
  try { snapshotCuts = committedCuts(db); } finally { db.close(); }
  const recheck = async () => {
    const current = await remoteStore(remote);
    if (current.id !== store.id || !storeKeyMatches(current, key)) throw fail("backup_destination_other_library");
    watermark = await publishLedger(remote, store, dataDir, key, scratch, watermark);
    if (asJson(watermark.head) !== asJson(snapshotCuts)) throw backupError("backup_file_changed");
  };
  let written_bytes = 0;
  const batch = new Map<string, { bytes: Buffer; media?: MediaObject }>();
  let buffered = 0;
  const flush = async () => {
    const results = await Promise.allSettled(Array.from(batch, async ([hash, { bytes, media }]) => {
      const { tag, written } = await remote.saveBlock(hash, bytes, tags.get(hash),
        media ? old => matchesOriginal(media, old, key, store.id) : undefined);
      if (tag && media) media.tag = tag;
      written_bytes += written;
      if (tag) tags.set(hash, tag);
      else tags.delete(hash);
    }));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    batch.clear();
    buffered = 0;
  };
  try {
    for (const { hash, bytes } of blocks(file, point)) {
      batch.set(hash, { bytes: Buffer.from(bytes) }); // The generator reuses its buffer.
      if (batch.size === cloudBatch) await flush();
    }
    await flush();
    if (include !== "exclude") {
      metadata.media = newOriginals();
      for (const { item, bytes } of archiveOriginals(dataDir, file, key, store.id, metadata.media, include, source)) {
        if (buffered && buffered + bytes.length > 12 * 1024 * 1024) await flush();
        batch.set(item.hash, { bytes, media: item });
        buffered += bytes.length;
        if (batch.size === cloudBatch) await flush();
      }
      await flush();
    }
  } finally {
    // A deletion can commit during a long upload, including an interrupted one.
    await recheck();
  }
  const tagged = { ...metadata, tags: point.blocks.map(hash => tags.get(hash) ?? null) };
  const committed = { ...point, metadata: encryptMetadata(tagged, point, key) };
  const pending = pendingPoints(dataDir, key, store);
  try {
    await remote.put("points/" + point.id + ".json", Buffer.from(asJson(committed)), true, () => pending.start(committed, metadata));
  } finally {
    // A cut can also commit while the final PUT or its verification is in flight.
    await recheck();
  }
  const last = { path, created_at: point.created_at, records: metadata.database.records, written_bytes,
      ...(metadata.media ? { media: metadata.media.counts } : {}) };
  return { last, pointId: point.id, cutSeq: snapshotCuts?.seq ?? 0 };
}

export async function saveCloud(dataDir: string, target?: CloudTarget, scheduled = false, includeMedia?: MediaScope,
  source?: OriginalSource): Promise<BackupState> {
  requireLocal(dataDir);
  reapBackupWork(dataDir);
  const release = acquireBackupWork(dataDir, "backup");
  try {
    const previous = readState(dataDir);
    if (!target && !previous?.cloud) throw fail("backup_not_configured");
    if (!target && previous && includeMedia === "include") checkDesktopSelection(previous);
    try {
      const key = readSecretFile(dataDir);
      const profile = target ? null : unseal(previous!.cloud!, key, "cloud-target", previous!.store) as CloudProfile;
      const config = target ?? cloudTarget(profile);
      const prior = selected(profile);
      const include = includeMedia ?? prior;
      let retryScope = prior;
      // A failed last upload must not silently reactivate an opt-out when
      // connectivity returns. Enabling a wider scope still requires success.
      if (previous && profile && prior !== "exclude" && include !== "include" && prior !== include) {
        const narrowed = selection(prior === "include" ? include : "exclude");
        retryScope = selected(narrowed);
        previous.cloud = seal({ ...config, ...narrowed, uploads: profile.uploads }, key, "cloud-target", previous.store);
        Object.assign(previous, narrowed);
        saveState(dataDir, previous);
      }
      const now = new Date();
      const recent = scheduled && !previous?.error && previous?.last && now.getTime() - Date.parse(previous.last.created_at) < day;
      if (recent && (liveCuts(dataDir, key)?.seq ?? 0) === (previous!.cutSeq ?? 0)) return previous!;
      const remote = new CloudStorage(config);
      if (target) await remote.prepare();
      const store = await remoteStore(remote, target && { dataDir, key, target });
      if (!storeKeyMatches(store, key) || (!target && previous!.store !== store.id)) throw fail("backup_destination_other_library");
      const path = (config.provider === "s3" ? "S3" : "WebDAV") + " · " + new URL(config.endpoint).host;
      const work = makeBackupWork(dataDir, "backup");
      try {
        const track = !!storageReference(config).monthly_upload_bytes;
        const saved = await publishCloud(dataDir, work.path, remote, store, config, key, path, now, include,
          previous?.store === store.id ? previous.pointId : undefined, source).catch(error => {
            if (track && previous && profile && remote.uploaded) {
              previous.cloud = seal({ ...config, ...selection(retryScope), uploads: monthlyUploads(profile.uploads, remote.uploaded) },
                key, "cloud-target", store.id);
            }
            throw error;
          });
        const uploads = track ? monthlyUploads(profile?.uploads, remote.uploaded) : undefined;
        const next = { path, ...saved, store: store.id, ...selection(include),
          cloud: seal({ ...config, ...selection(include), uploads }, key, "cloud-target", store.id) };
        if (saved.cutSeq) acknowledgeCloudCuts(dataDir, key, saved.cutSeq);
        saveState(dataDir, next);
        return next;
      } finally { work.close(); }
    } catch (e) {
      const code = cloudFailure(e);
      if (!target && previous?.cloud) saveState(dataDir, { ...previous, error: code });
      throw Object.assign(new Error(code), { code });
    }
  } finally { release(); }
}

// Export to a new private folder, never the live recorder or its queues. Only
// encrypted objects are staged while waiting on a remote server.
async function exportMedia(dataDir: string, output: string, scratch: string, path: string, store: Store,
  metadata: Metadata, key: string, secret: string, remote?: CloudStorage) {
  if (!isAbsolute(output) || !directory(output)) throw fail("backup_destination_unavailable");
  const parent = realpathSync(output);
  const folder = join(parent, "Tacit Media " + randomUUID());
  detached(realpathSync(dataDir), folder);
  if (!remote) detached(realpathSync(path), folder);
  const media = validateOriginals(metadata.media);
  const file = join(scratch, "history.db"), recovery = cutRecovery(secret, key, file);
  if (recovery === null) throw originalsError("backup_cut_unverified");
  const db = openHistoryReadOnly(file, key);
  try { if (committedCuts(db) && !recovery) throw originalsError("backup_cut_unverified"); }
  finally { db.close(); }
  const verify = (publish?: () => void) => withCutRestore({ file, key, directory: path, keyDir: dataDir },
    { keys: recovery?.keys, liveDir: dataDir, exactMedia: true }, ({ recheck }) => { recheck(); publish?.(); });
  verify();
  const staged = mkdtempSync(join(parent, ".tacit-media-"));
  try {
    const files = join(staged, "files");
    mkdirSync(files, { mode: 0o700 });
    if (remote) {
      for (const item of media.files) {
        const bytes = await remote.get("blocks/" + item.hash, item.size);
        if (!bytes || bytes.length !== item.size) throw backupError("backup_file_changed");
        writeSynced(join(staged, item.hash), bytes);
      }
    }
    const refresh = async () => {
      if (remote) {
        removeFile(join(scratch, cutMirrorFile), { force: true });
        await fetchLedger(remote, scratch, store, key);
      } else if (readStore(path).id !== store.id) throw fail("backup_destination_unavailable");
    };
    if (remote) { await refresh(); verify(); }
    for (const item of media.files) {
      const group = join(path, "blocks", item.hash.slice(0, 2));
      if (!remote && !directory(group)) throw backupError("backup_bundle_invalid");
      const block = remote ? join(staged, item.hash) : join(group, item.hash);
      const plain = recoverOriginal(item, readRegular(block, item.size), key, store.id);
      try {
        const destination = join(files, item.name);
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
        writeSynced(destination, plain);
      } finally { plain.fill(0); }
      if (remote) removeFile(block);
    }
    await refresh();
    verify(() => {
      if (exists(folder)) throw fail("backup_destination_unavailable");
      replaceFile(files, folder);
    });
    return { folder, ...media.counts };
  } finally { removeFile(staged, { recursive: true, force: true }); }
}

async function localMedia(dataDir: string, selection: string, id: string, secret: string, keyFormat: KeyFormat, output: string) {
  requireLocal(dataDir);
  const path = backupSource(selection);
  const release = acquireBackupWork(dataDir, "restore");
  try {
    const store = readStore(path);
    const { path: scratch, close } = makeBackupWork(dataDir, "restore");
    try {
      const { key, metadata } = materializePoint(path, id, scratch, secret, keyFormat);
      return await exportMedia(dataDir, output, scratch, path, store, metadata, key, secret);
    } finally { close(); }
  } finally { release(); }
}

async function materializeCloudPoint(remote: CloudStorage, path: string, id: string | undefined, secret: string,
  keyFormat: KeyFormat, requireMedia = false) {
  if (!id || !pointPattern.test(id)) throw backupError("backup_bundle_invalid");
  const store = await remoteStore(remote);
  const point = validatePoint(jsonBytes(await remote.get("points/" + id + ".json", 128 * 1024 * 1024)), store, id);
  const { key, metadata } = unlockPoint(path, point, store, secret, keyFormat);
  if (requireMedia && !metadata.media?.files.length) throw originalsError("backup_media_missing");
  const file = join(path, "history.db"), fd = openSync(file, "wx", 0o600);
  try {
    for (let i = 0; i < point.blocks.length; i += cloudBatch) {
      const batch = point.blocks.slice(i, i + cloudBatch);
      const buffers = await Promise.all(batch.map(async (hash, j) => {
        const bytes = await remote.get("blocks/" + hash, blockSize);
        if (!bytes || bytes.length !== Math.min(blockSize, point.size - (i + j) * blockSize) ||
            digest(bytes) !== hash) throw backupError("backup_file_changed");
        return bytes;
      }));
      for (const bytes of buffers) writeAll(fd, bytes);
    }
    fullSync(fd);
  } finally { closeSync(fd); }
  if (JSON.stringify(inspectDatabase(file, key)) !== JSON.stringify(metadata.database)) throw backupError("backup_database_invalid");
  return { key, metadata, store };
}

async function restoreCloud(dataDir: string, target: CloudTarget, id: string, secret: string, keyFormat: KeyFormat, output?: string) {
  requireLocal(dataDir);
  reapBackupWork(dataDir);
  const release = acquireBackupWork(dataDir, "restore");
  try {
    const remote = new CloudStorage(target);
    const { path, close } = makeBackupWork(dataDir, "restore");
    try {
      const { key, metadata, store } = await materializeCloudPoint(remote, path, id, secret, keyFormat, !!output);
      await fetchLedger(remote, path, store, key);
      if (output) return await exportMedia(dataDir, output, path, path, store, metadata, key, secret, remote);
      return { database: installPreparedHistory(dataDir, path, path, id, key, metadata, {}, secret) };
    } finally { close(); }
  } finally { release(); }
}

// The source computer may know about a deletion that has not reached a disconnected
// backup yet. Its library can veto an old point, never supply a missing key or ledger.
function checkLocalCuts(dataDir: string, key: string, mirror: ReturnType<typeof readCutMirror>) {
  requireLocal(dataDir);
  const path = join(dataDir, "history.db");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw backupError("backup_source_unsafe");
  const db = openHistoryReadOnly(path, key);
  try {
    // Use only the key already verified against the backup. A different library
    // has its own encryption key, so its deletion history does not apply.
    const current = db.transaction(() => committedCuts(db))();
    if (current && asJson(current) !== asJson(mirror)) throw originalsError("backup_cut_unverified");
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "SQLITE_NOTADB") return;
    if (code === "SQLITE_BUSY") throw fail("backup_database_in_use");
    throw originalsError("backup_cut_unverified");
  } finally { db.close(); }
}

function verifyMedia(index: Originals | undefined, path: string, key: string, cloud: boolean) {
  if (!index) return { media_check: "none" };
  const { files, counts: { recordings, frames, pending } } = validateOriginals(index, false);
  if (!Number.isSafeInteger(pending) || pending < 0 ||
      recordings !== files.filter(item => item.name.endsWith("/meta.json")).length ||
      frames !== files.filter(item => /\.(jpg|png)$/.test(item.name)).length) throw backupError("backup_bundle_invalid");
  const media = { recordings, frames, pending };
  if (!files.length) return { media_check: "none", media };
  if (cloud) return { media_check: "index_only", media };
  const store = readStore(path);
  for (const item of files) {
    const group = join(path, "blocks", item.hash.slice(0, 2));
    if (!directory(group)) throw backupError("backup_file_missing");
    recoverOriginal(item, readRegular(join(group, item.hash), item.size), key, store.id).fill(0);
  }
  return { media_check: "verified", media };
}

async function verificationLedger(remote: CloudStorage, scratch: string, store: Store, key: string) {
  try {
    removeFile(join(scratch, cutMirrorFile), { force: true });
    return await fetchLedger(remote, scratch, store, key) ?? null;
  } catch (error) {
    if ((error as { code?: string }).code?.startsWith("backup_cloud_")) throw error;
    throw originalsError("backup_cut_unverified");
  }
}

async function verifyRecovery(dataDir: string | undefined, source: string | CloudTarget, id: string | undefined,
  secret: string, keyFormat: KeyFormat, detailed: boolean) {
  if (dataDir) requireLocal(dataDir);
  if (!secret) throw backupError("backup_key_invalid");
  const scratch = mkdtempSync(join(tmpdir(), "tacit-verify-"));
  try {
    const remote = typeof source === "string" ? undefined : new CloudStorage(source);
    const path = typeof source === "string" ? backupSource(source) : scratch;
    if (!remote && dataDir) detached(realpathSync(path), realpathSync(dataDir));
    const cloud = remote && await materializeCloudPoint(remote, scratch, id, secret, keyFormat);
    const { key, metadata } = cloud ?? materializePoint(path, id, scratch, secret, keyFormat);
    const file = join(scratch, "history.db"), directory = id ? path : dirname(path);
    const recovery = cutRecovery(secret, key, file);
    if (recovery === null) throw originalsError("backup_cut_unverified");
    if (remote && cloud) await verificationLedger(remote, scratch, cloud.store, key);
    // No keyDir or liveDir: pass exactly the checks available on a fresh machine.
    // Never install secrets, pause capture, acquire the live writer lock or publish.
    const { ledger, media } = withCutRestore({ file, key, directory }, { keys: recovery?.keys }, ({ mirror, recheck }) => {
      if (metadata.models !== null) validateModels(metadata.models);
      try { prepareDesktopHistory(file, key, undefined, randomBytes(32).toString("hex")); }
      catch { throw backupError("backup_database_invalid"); }
      let result;
      try { result = verifyMedia(metadata.media, path, key, !!remote); }
      catch (error) {
        if (!detailed) throw error;
        result = { media_check: "failed" };
      }
      recheck();
      return { ledger: mirror ?? null, media: result };
    });
    if (remote && cloud && asJson(await verificationLedger(remote, scratch, cloud.store, key)) !== asJson(ledger)) {
      throw originalsError("backup_cut_unverified");
    }
    if (dataDir) checkLocalCuts(dataDir, key, ledger);
    const verified = { database: metadata.database, key_verified: true };
    if (!detailed) return { ...verified, ...("media" in media ? { media: media.media } : {}) };
    return { ...verified, deletions: ledger ? "matched" : remote ? "none" : "unknown", ...media };
  } finally { removeFile(scratch, { recursive: true, force: true }); }
}

async function cloudCommand(action: string, dataDir: string, id: string | undefined, keyFormat: KeyFormat,
  includeMedia?: MediaScope, output?: string) {
  const input = JSON.parse(await readStdinSecret(16_384));
  const target = cloudTarget(input);
  if (action === "save") return publicStatus(await saveCloud(dataDir, target, false, includeMedia));
  if (action === "points") {
    requireLocal(dataDir);
    const remote = new CloudStorage(target);
    await remoteStore(remote);
    return pointNames(await remote.points());
  }
  if ((action === "verify-recovery" || action === "verify") && id && typeof input.secret === "string") {
    return verifyRecovery(dataDir, target, id, input.secret.trim(), keyFormat, action === "verify-recovery");
  }
  if ((action === "restore-local" || action === "export-media") && id && typeof input.secret === "string" && input.secret.trim()) {
    return await restoreCloud(dataDir, target, id, input.secret.trim(), keyFormat, output);
  }
  throw cloudError("backup_cloud_config");
}

/** Only this machine's configured library can be managed. A pasted restore
 * account, an absolute path supplied by a caller or an untrusted listing
 * cannot select a deletion destination. */
function estimateNext(dataDir: string, scratch: string, key: string, scope: MediaScope, known?: BackupInventory,
  store = randomUUID() as string, cloud = false, source?: OriginalSource) {
  const file = join(scratch, "history.db");
  stableSnapshot(dataDir, file, key);
  removeVoiceClips(file, key);
  const seen = new Set<string>();
  let total = 0;
  function count(hash: string, size: number) {
    if (!known?.references(hash) && !seen.has(hash)) total += size;
    seen.add(hash);
  }
  const point = { blocks: [] as string[], size: 0 };
  for (const { hash, bytes } of blocks(file, point)) count(hash, bytes.length);
  const media = scope === "exclude" ? null : estimateOriginals(dataDir, file, key, store, scope, source);
  for (const item of media?.files ?? []) count(item.hash, item.size);
  // Include the manifest and an allowance for encrypted metadata and remote validators.
  const models = lstatSync(join(dataDir, "models.json"), { throwIfNoEntry: false });
  const index = (models?.isFile() ? models.size : 0) + Buffer.byteLength(JSON.stringify(media)) +
    (cloud ? 40 * (point.blocks.length + (media?.files.length ?? 0)) : 0);
  return total + 4096 + 67 * point.blocks.length + 4 * Math.ceil(index / 3);
}

function* pointRefs(point: StoredPoint, metadata: Metadata): Generator<[string, BlockRef]> {
  for (let i = 0; i < point.blocks.length; ++i) {
    yield [point.blocks[i]!, { size: Math.min(blockSize, point.size - i * blockSize) }];
  }
  if (metadata.media) for (const media of validateOriginals(metadata.media, false).files) {
    yield [media.hash, { size: media.size, media }];
  }
}

class ManagedBackup {
  constructor(readonly state: BackupState, readonly key: string, readonly remote?: CloudStorage) {}

  async checkStore() {
    const { path, store: expected } = this.state;
    const store = this.remote ? await remoteStore(this.remote) : readStore(path);
    if (store.id !== expected || !storeKeyMatches(store, this.key)) throw fail("backup_destination_other_library");
    return store;
  }

  async points() {
    const names = this.remote ? await this.remote.points() : readdirSync(join(this.state.path, "points"))
      .filter(name => ![".DS_Store", "desktop.ini", "Thumbs.db"].includes(name));
    const ids = pointNames(names).map(p => p.id!);
    if (ids.length > 100_000 || ids.length !== names.length || new Set(ids).size !== ids.length) throw unsafeCleanup();
    return ids;
  }

  local(name: string) {
    let path = this.state.path;
    for (const component of name.split("/")) {
      const child = join(path, component);
      const stat = lstatSync(child);
      if ((stat.isFile() ? stat.nlink !== 1 : !stat.isDirectory()) ||
          (process.platform === "win32" && !isSafeWindowsChild(path, child))) throw unsafeCleanup();
      path = child;
    }
    return path;
  }

  async index(id: string, store: Store) {
    const name = "points/" + id + ".json", max = 128 * 1024 * 1024;
    const raw = this.remote ? (await this.remote.get(name, max))! : readRegular(this.local(name), max);
    const point = validatePoint(jsonBytes(raw), store, id);
    return { point, metadata: readMetadata(point, this.key), entry: { id, size: raw.length, digest: digest(raw) } };
  }

  async readBlock(hash: string, length: number) {
    return this.remote ? (await this.remote.get("blocks/" + hash, length))! :
      readRegular(this.local("blocks/" + hash.slice(0, 2) + "/" + hash), length);
  }

  async remove(name: string, size: number, expected: string, check?: () => Promise<void>) {
    const matches = (bytes: Buffer) => {
      if (digest(bytes) === expected) return true;
      if (name.startsWith("points/")) return false;
      // Media IDs authenticate the plaintext, so verify the envelope's name
      // binding instead of comparing the randomised ciphertext to the ID.
      unsealBytes(bytes, this.key, "media/" + this.state.store, expected).fill(0);
      return true;
    };
    if (this.remote) return this.remote.removeBackupObject(name, size, matches, check);
    const leaf = name.startsWith("blocks/") ? "blocks/" + name.slice(7, 9) + "/" + name.slice(7) : name;
    const path = this.local(leaf);
    const bytes = readRegular(path, size);
    if (bytes.length !== size || !matches(bytes)) throw unsafeCleanup();
    await check?.();
    if (this.local(leaf) !== path) throw unsafeCleanup();
    unlinkFile(path);
    syncDirectory(dirname(path));
  }
}

// Before deleting even the first manifest, rebuild the newest database and
// verify all retained references. A manifest on its own is not a restore test.
async function verifyRetained(destination: ManagedBackup, dataDir: string, scratch: string, store: Store,
  inventory: BackupInventory) {
  const { key, state, remote } = destination;
  await remote?.checkRetained(inventory.retained);
  const latest = inventory.points[0]!;
  const { point, metadata, entry } = await destination.index(latest.id, store);
  if (entry.digest !== latest.digest || state.last?.created_at !== point.created_at ||
    (state.pointId && state.pointId !== latest.id)) throw unsafeCleanup();
  const checked = new Set<string>();
  const path = join(scratch, "history.db"), fd = openSync(path, "wx", 0o600);
  try {
    for (let i = 0; i < point.blocks.length; i += cloudBatch) {
      const group = point.blocks.slice(i, i + cloudBatch);
      const parts = await Promise.all(group.map(async hash => {
        const size = inventory.retained.get(hash)!.size;
        const bytes = await destination.readBlock(hash, size);
        if (bytes.length !== size || digest(bytes) !== hash) throw unsafeCleanup();
        checked.add(hash);
        return bytes;
      }));
      for (const part of parts) writeAll(fd, part);
    }
  } finally { closeSync(fd); }
  if (JSON.stringify(inspectDatabase(path, key)) !== JSON.stringify(metadata.database)) throw unsafeCleanup();
  const db = openHistoryReadOnly(path, key);
  let watermark;
  try { watermark = committedCuts(db); } finally { db.close(); }
  for (const [hash, { size, media }] of inventory.retained) {
    if (checked.has(hash)) continue;
    // Strong validators stored in an authenticated manifest refer to a previously verified GET.
    if (remote && media?.tag) {
      const info = await remote.blockInfo(hash);
      if (info?.tag === media.tag && info.size === size) continue;
    }
    const bytes = await destination.readBlock(hash, size);
    if (bytes.length !== size || !(media ? matchesOriginal(media, bytes, key, store.id) : digest(bytes) === hash)) {
      throw unsafeCleanup();
    }
  }
  const mirror = remote ? await fetchLedger(remote, scratch, store, key) : readCutMirror(state.path, key);
  if (asJson(watermark) !== asJson(mirror) || asJson(watermark) !== asJson(liveCuts(dataDir, key))) throw unsafeCleanup();
}

// Interrupted deletion may leave blocks with no remaining manifest. Persist
// only the authorized hash/size pairs locally, encrypted and bound to this
// target. A later *manual* preview subtracts every newly published reference.
function cleanupReceipt(dataDir: string, key: string, store: string, target: string | CloudTarget) {
  const binding = hmac(key, asJson(["cleanup", store, typeof target === "string" ? target :
    [target.provider, target.endpoint, target.bucket, target.username]])).toString("hex");
  return { binding, path: join(dataDir, ".backup-cleanup-" + binding) };
}

function readCleanup(receipt: string, key: string, binding: string) {
  if (!exists(receipt)) return;
  const pending = unseal(readRegular(receipt, 128 * 1024 * 1024).toString("utf8"),
    key, "prune-receipt", binding);
  if (!Array.isArray(pending) || !pending.every(pair => Array.isArray(pair) &&
      (pair.length === 2 || (pair.length === 3 && pair[2] === true)) && typeof pair[0] === "string" &&
      hashPattern.test(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] > 0)) throw unsafeCleanup();
  return pending as [string, number, true?][];
}

function writeCleanup(receipt: string, key: string, binding: string, entries: Iterable<[string, number, true?]>) {
  // Preserve the first two fields for older readers. The optional third
  // field indicates there are no untracked remote requests for this plan.
  const saved = seal(Array.from(entries, ([hash, size]) => [hash, size, true]), key, "prune-receipt", binding);
  if (saved.length > 128 * 1024 * 1024) throw unsafeCleanup();
  atomicWrite(receipt, saved);
  syncDirectory(dirname(receipt));
}

async function addPending(receipt: string, binding: string, destination: ManagedBackup, inventory: BackupInventory) {
  const pending = readCleanup(receipt, destination.key, binding);
  if (!pending) return;
  let remaining = false;
  for (const [hash, size] of pending) {
    if (inventory.references(hash)) continue;
    if (destination.remote) {
      if (!await destination.remote.blockInfo(hash)) continue;
    } else if (!exists(join(destination.state.path, "blocks", hash.slice(0, 2), hash))) continue;
    inventory.expired.set(hash, size);
    remaining = true;
    inventory.used += size;
    inventory.reclaimable += size;
  }
  // A lost response to the final DELETE may be the only outstanding work.
  // Retire the local receipt only after a complete, successful scan.
  if (!remaining) unlinkFile(receipt);
}

async function pruneVerified(dataDir: string, destination: ManagedBackup, inventory: BackupInventory,
  receipt: string, binding: string) {
  const { keep, points, expired } = inventory;
  const expected = points.map(p => p.id);
  const unchanged = async () => {
    await destination.checkStore();
    if (asJson(await destination.points()) !== asJson(expected)) throw changedPlan();
  };
  await unchanged();
  writeCleanup(receipt, destination.key, binding, expired);
  const result = { removed_points: 0, removed_bytes: 0, incomplete: false };
  try {
    // Remove oldest manifests first. Never delete any block until the entire
    // retained set has been re-listed and checked after manifest removal.
    for (let i = points.length - 1; i >= keep; --i) {
      const p = points[i]!;
      await destination.remove("points/" + p.id + ".json", p.size, p.digest);
      expected.pop();
      result.removed_points++;
      result.removed_bytes += p.size;
    }
    await unchanged();
    for (const [hash, size] of expired) {
      await destination.remove("blocks/" + hash, size, hash, unchanged);
      result.removed_bytes += size;
    }
    unlinkFile(receipt);
    syncDirectory(dataDir);
  } catch (error) {
    // A network failure can mean that a DELETE succeeded but its response was lost.
    const code = (error as { code?: string }).code;
    if (!result.removed_bytes && (code === "backup_cloud_access" || code === "backup_cleanup_unsafe")) throw error;
    result.incomplete = true;
  }
  return result;
}

export async function manageBackupSpace(dataDir: string, action: "estimate" | "space" | "prune",
  keep = retentionCount(undefined), plan?: string, source?: OriginalSource) {
  requireLocal(dataDir);
  if (retentionCount(String(keep)) !== keep || (action === "prune" && (!plan || !hashPattern.test(plan)))) throw unsafeCleanup();
  const release = acquireBackupWork(dataDir, "backup");
  try {
    const key = readSecretFile(dataDir);
    const work = makeBackupWork(dataDir, "backup");
    try {
      if (action === "estimate") {
        return { estimated_bytes: estimateNext(dataDir, work.path, key, "include", undefined, undefined, false, source) };
      }
      const state = readState(dataDir);
      if (!state) throw fail("backup_not_configured");
      const profile = state.cloud ? unseal(state.cloud, key, "cloud-target", state.store) as CloudProfile : null;
      const target = profile ? cloudTarget(profile) : undefined;
      if (!target) {
        const path = realpathSync(state.path);
        detached(realpathSync(dataDir), path);
        if (path !== state.path) throw unsafeCleanup();
      }
      const destination = new ManagedBackup(state, key, target && new CloudStorage(target));
      const store = await destination.checkStore();
      const ids = await destination.points();
      const inventory = new BackupInventory(keep);
      for (const id of ids) {
        const { entry, point, metadata } = await destination.index(id, store);
        inventory.addPoint(entry, pointRefs(point, metadata));
      }
      if (state.pointId && !ids.includes(state.pointId)) throw unsafeCleanup();
      if (destination.remote && target) trackBlockDeletes(destination.remote, dataDir, key, store, target);
      const { path: receipt, binding } = cleanupReceipt(dataDir, key, store.id, target ?? state.path);
      await addPending(receipt, binding, destination, inventory);
      const removable_points = Math.max(0, ids.length - keep);
      const token = ids.length && (removable_points || inventory.expired.size) ? hmac(key,
        asJson(["prune-v1", binding, state.cloud, keep, inventory.points, [...inventory.expired]])).toString("hex") : null;
      if (action === "prune") {
        if (!token || plan !== token) throw changedPlan();
        if (destination.remote) pendingPoints(dataDir, key, store).check(inventory);
        await verifyRetained(destination, dataDir, work.path, store, inventory);
        return await pruneVerified(dataDir, destination, inventory, receipt, binding);
      }
      let estimated_bytes: number | null = null;
      try { estimated_bytes = estimateNext(dataDir, work.path, key, selected(profile ?? state), inventory, store.id, !!target, source); }
      catch { /* Unavailable originals cannot invalidate an independent, authenticated backup inventory. */ }
      const reference = storageReference(target);
      const fs = target ? undefined : statfsSync(state.path);
      return { points: ids.length, keep, used_bytes: inventory.used, estimated_bytes, removable_points,
        reclaimable_bytes: inventory.reclaimable, plan: token, ...reference,
        warning: spaceWarning(inventory.used, estimated_bytes ?? 0, reference, fs && fs.bavail * fs.bsize,
          monthlyUploads(profile?.uploads).bytes) };
    } finally { work.close(); }
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code?.startsWith("backup_")) throw error;
    if (code === "ENOENT") throw fail("backup_destination_unavailable");
    throw unsafeCleanup();
  } finally { release(); }
}

export async function runIncrementalBackupCLI(args: string[]): Promise<void> {
  const action = args[0];
  const { values } = parseArgs({ args: args.slice(1), options: {
    "data-dir": { type: "string" }, output: { type: "string" }, bundle: { type: "string" }, point: { type: "string" },
    media: { type: "string" }, "cloud-stdin": { type: "boolean" }, format: { type: "string" }, "key-stdin": { type: "boolean" },
    keep: { type: "string" }, plan: { type: "string" },
  } });
  const dataDir = values["data-dir"], path = values.bundle;
  const keyFormat = values.format ?? "database";
  const invalid = () => backupError("backup_bundle_invalid");
  if (action === "space" || action === "prune" || action === "estimate") {
    const allowed = ["data-dir", ...(action !== "estimate" ? ["keep"] : []), ...(action === "prune" ? ["plan"] : [])];
    if (!dataDir || Object.keys(values).some(k => !allowed.includes(k)) ||
        (action === "prune" && (!values.keep || !values.plan))) throw invalid();
    console.log(asJson(await manageBackupSpace(dataDir, action, retentionCount(values.keep), values.plan)).trimEnd());
    return;
  }
  if (values.keep !== undefined || values.plan !== undefined) throw invalid();
  if (keyFormat !== "database" && keyFormat !== "sealed") throw invalid();
  if (values.media !== undefined && (action !== "save" || !["include", "exclude", "audio", "frames"].includes(values.media))) throw invalid();
  const includeMedia = values.media as MediaScope | undefined;
  if (action === "verify-recovery" && !dataDir) throw invalid();
  if ((action === "verify-recovery" || action === "verify") &&
      (values.output !== undefined || (values["cloud-stdin"] && (!values.point || path !== undefined)))) throw invalid();
  if (action === "export-media" && (!values.point || !values.output || !isAbsolute(values.output))) throw invalid();
  if (action === "disconnect-cloud" && dataDir) {
    requireLocal(dataDir);
    const release = acquireBackupWork(dataDir, "backup");
    try {
      if (!readState(dataDir)?.cloud) throw fail("backup_not_configured");
      removeFile(join(dataDir, stateFile));
      syncDirectory(dataDir);
      console.log("true");
    } finally { release(); }
    return;
  }
  if (values["cloud-stdin"]) {
    if (!dataDir || path || (values.output !== undefined && action !== "export-media")) throw invalid();
    try { console.log(asJson(await cloudCommand(action, dataDir, values.point, keyFormat, includeMedia, values.output)).trimEnd()); }
    catch (error) {
      const code = error instanceof SyntaxError ? "backup_cloud_config" : cloudFailure(error);
      throw Object.assign(new Error(code), { code });
    }
    return;
  }
  if ((action === "verify" || action === "verify-recovery") && path && values["key-stdin"]) {
    const result = await verifyRecovery(dataDir, path, values.point, await readStdinSecret(), keyFormat, action === "verify-recovery");
    console.log(JSON.stringify(result));
  } else if (action === "points" && path) console.log(asJson(listBackupPoints(path)).trimEnd());
  else if (action === "status" && dataDir) console.log(asJson(publicStatus(backupStatus(dataDir))).trimEnd());
  else if ((action === "save" || action === "scheduled") && dataDir) {
    requireLocal(dataDir);
    const output = action === "save" ? values.output : undefined;
    const state = !output && readState(dataDir)?.cloud
      ? publicStatus(await saveCloud(dataDir, undefined, action === "scheduled", includeMedia))
      : publicStatus(saveIncrementalBackup(dataDir, output, action === "scheduled", new Date(), includeMedia));
    if (!state && action === "save") throw fail("backup_not_configured");
    console.log(asJson(state).trimEnd());
  } else if (action === "export-media" && dataDir && path && values.point && values.output && values["key-stdin"]) {
    console.log(asJson(await localMedia(dataDir, path, values.point, await readStdinSecret(), keyFormat, values.output)).trimEnd());
  } else if (action === "restore-local" && dataDir && path && values["key-stdin"]) {
    const database = restoreDesktopBackup(path, dataDir, values.point, await readStdinSecret(), keyFormat);
    console.log(asJson({ database }).trimEnd());
  } else throw invalid();
}
