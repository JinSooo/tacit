import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readdirSync, readSync, realpathSync, statfsSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs } from "node:util";
import { backupError, copyPrivate, inspectDatabase, readManifest, readSecretFile, readStdinSecret, resolveBackupDbKey, verifyBackup, withBackupRestore } from "./backup.ts";
import { loadConfig } from "./config.ts";
import { HubDB, openExistingHistory, openHistoryReadOnly, rekeyHistory } from "./db.ts";
import { copyLockedHistory, hasOpenJournal, isSafeWindowsChild, removeFile, replaceFile, fullSync, syncDirectory, unlinkFile } from "./file-operations.ts";
import { acquireBackupWork, acquireHistoryAccess, finishHistoryRestore, makeBackupWork, reapBackupWork, restoreDirectory } from "./history-access.ts";
import { isValidTimeZone, resolveTimezone } from "./hub-json.ts";
import { readHubBinding } from "./hub-binding.ts";
import { parseHistoryBackupKey, sealHistoryBackupDbKey } from "./keys.ts";
import { acknowledgeCutMirror, committedCuts, cutMirrorFile, encodeCutMirror, mirrorCutLedger, readCutMirror, writeCutMirror, type CutRestore, type RestoreNotice } from "./segment-cut-ledger-mirror.ts";
import { cutRecovery } from "./backup-cut-keys.ts";
import { checkLatestPoint, checkLocalRevocations, parseRevocations, requireAncestor, revocations, sameRevocations, unverified,
  type Revocations, type RevocationSnapshot, type RevocationMirror as Mirror } from "./backup-revocations.ts";
import { seal, unseal, unsealBytes } from "./backup-envelope.ts";
import { openArchive, readBackupBlock, readRegular, writeArchive, type Archive } from "./backup-archive.ts";
import { backupRecordings } from "./backup-recordings.ts";
import { recordingReview } from "./recording-review.ts";
import { openRecordings, recordingIndex, recordingPoint } from "./linked-archive.ts";
import { libraryReports, snapshotCoverage } from "./backup-coverage.ts";
import { DriveInbox } from "./drive-inbox.ts";
import { recoveryRecordCounts } from "./backup-recovery.ts";
import { CloudStorage, cloudError, cloudTarget, ledgerObject, type CloudTarget, type PendingDelete } from "./backup-cloud.ts";
import { BackupInventory, changedPlan, monthlyUploads, retentionCount, spaceWarning, storageReference, unsafeCleanup,
  type BlockRef, type UploadMonth } from "./backup-space.ts";
import { archiveOriginals, estimateOriginals, matchesOriginal, newOriginals, originalsError, recoverOriginal, validateOriginals,
  type Originals, type MediaScope, type MediaCounts, type MediaObject, type OriginalSource } from "./backup-originals.ts";
import { archiveHeader, archivePages, pageArchive, readArchivePages } from "./backup-archive-pages.ts";
import { archiveBatch, archiveContents, cutProof, longTermOriginals, retainedMedia, verifyArchiveCuts, type ArchiveManifest } from "./backup-long-term.ts";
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
const revocationFile = "tacit-revocations.enc";

type KeyFormat = "database" | "sealed";
type DatabaseSummary = ReturnType<typeof inspectDatabase>;
type BackupPoint = { id: string | null; created_at: string; sealed: boolean };
type Store = { format: typeof format; version: 1; id: string; key_check: string };
type StoredPoint = {
  format: typeof format; version: 1; store: string; id: string; created_at: string;
  size: number; blocks: string[]; sealed: string | null; metadata: string;
};
type Metadata = { media?: Originals; archive?: ArchiveManifest; archiveAnchor?: { id: string; digest: string; scope?: MediaScope };
  database: DatabaseSummary; timezone: string | null; models: string | null; tags?: (string | null)[]; portable?: true;
  revocations?: Revocations; cutHead?: NonNullable<ArchiveManifest["cuts"]> };
type Ledger = { cuts: ReturnType<typeof committedCuts>; revocations: Revocations | null };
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
type BackupState = Selection & { coverage?: string; driveSession?: string; path: string; store: string; cloud?: string; drive?: true; pointId?: string; cutSeq?: number; revocationTag?: string; last?: SavedPoint; error?: string;
  archiveSession?: string; archiveReceipt?: string };

type AdditionalFailure = "backup_destination_unavailable" | "backup_destination_other_library" | "backup_database_in_use" | "backup_not_configured" | "backup_selection_changed" | "backup_failed";

const fail = (code: AdditionalFailure) => Object.assign(new Error(code), { code });
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const hmac = (key: string, context: string) => createHmac("sha256", key).update(context).digest();
const exists = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;
const asJson = (data: unknown) => JSON.stringify(data) + "\n";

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

function outside(root: string, child: string) {
  const offset = relative(root, child);
  if (!offset || (offset !== ".." && !offset.startsWith(".." + sep) && !isAbsolute(offset))) {
    throw backupError("backup_target_is_source");
  }
}

function detached(source: string, target: string) {
  outside(source, target);
  outside(target, source);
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
      (state.drive !== undefined && (state.drive !== true || state.cloud !== undefined)) ||
      (state.cloud === undefined ? !isAbsolute(state.path) : typeof state.cloud !== "string" || !state.cloud || isAbsolute(state.path))) {
    throw backupError("backup_bundle_invalid");
  }
  return state;
}

function saveState(dataDir: string, state: BackupState): void {
  atomicWrite(join(dataDir, stateFile), asJson(state));
  syncDirectory(dataDir);
}

type ArchiveStatus = {
  enabled: boolean; eligible: boolean; target: "folder" | "drive" | "cloud"; plan: string;
  recordings: number; frames: number; saved_at?: string; checked_at?: string; checked?: number; total?: number;
  issue?: "unavailable" | "changed" | "incomplete" | "failed";
};
type ArchiveReceipt = {
  point: string; digest: string; ledger: string; cursor?: string;
  saved_at: string; recordings: number; frames: number;
  checked?: number; checked_at?: string; total: number; issue?: ArchiveStatus["issue"];
};
type ArchiveAccess = { activation: string; plan: string; receipt?: ArchiveReceipt };
const archiveGrant = "backup-archive-grant.enc";
const archiveOrigins = "backup-archive-origins.enc";

function archiveIssue(error?: string): ArchiveStatus["issue"] {
  if (!error) return;
  if (/unavailable|cloud_(network|access|rate_limited|quota)/.test(error)) return "unavailable";
  if (/unverified|selection_changed|other_library|plan_changed/.test(error)) return "changed";
  return "failed";
}

// Keep consent separate from the scheduler's status. Disabling it never
// needs a mount, a cloud request, or a long-running backup's writer lock.
// Changing the profile, even back to the same path, gets a fresh session.
function archiveContext(dataDir: string, key: string, state: BackupState, inspect = false) {
  const binding = readHubBinding(dataDir, true);
  const profile = state.cloud ? unseal(state.cloud, key, "cloud-target", state.store) as CloudProfile : undefined;
  const identity = hmac(key, asJson(["archive/v1", realpathSync(dataDir), binding.generation, state.store,
    state.path, state.drive ?? false, state.driveSession, profile && cloudTarget(profile),
    state.archiveSession, selected(state), selected(profile)])).toString("hex");
  const eligible = !!state.last?.media && selected(state) === "include" && (!profile || selected(profile) === "include") &&
    (!state.drive || uuidPattern.test(state.driveSession ?? ""));
  const file = join(dataDir, archiveGrant);
  const raw = exists(file) ? readRegular(file, 4096).toString("utf8") : "";
  const plan = hmac(key, asJson(["archive/choice", identity, state, raw])).toString("hex");
  let activation: string | undefined;
  if (eligible && raw) {
    try {
      const value = unseal(raw, key, "archive/grant", identity);
      if (typeof value === "string" && hashPattern.test(value)) activation = value;
    } catch { /* An unrelated, legacy or damaged grant conveys no authority. */ }
  }
  const access: ArchiveAccess | undefined = activation ? { activation, plan } : undefined;
  let damaged = false;
  if (access && state.archiveReceipt) {
    try {
      const receipt = unseal(state.archiveReceipt, key, "archive/receipt", identity) as ArchiveReceipt & { activation: string };
      if (receipt.activation !== activation || state.pointId !== receipt.point || !pointPattern.test(receipt.point) ||
          !hashPattern.test(receipt.digest) || !hashPattern.test(receipt.ledger) || receipt.saved_at !== state.last?.created_at ||
          receipt.recordings !== state.last?.media?.recordings || receipt.frames !== state.last?.media?.frames) {
        throw fail("backup_selection_changed");
      }
      access.receipt = receipt;
    } catch {
      // A corrupt receipt may block use and publication, never the ability to revoke consent.
      if (!inspect) throw fail("backup_selection_changed");
      damaged = true;
    }
  }
  const receipt = access?.receipt;
  const issue = damaged ? "changed" : archiveIssue(state.error) ?? receipt?.issue;
  const verified = receipt && (!issue || issue === "incomplete");
  const status: ArchiveStatus = {
    enabled: !!access, eligible, target: profile ? "cloud" : state.drive ? "drive" : "folder", plan,
    recordings: receipt?.recordings ?? 0, frames: receipt?.frames ?? 0, saved_at: receipt?.saved_at, issue,
    checked_at: verified ? receipt.checked_at : undefined, checked: verified ? receipt.checked : undefined,
    total: receipt?.total,
  };
  return { status, access, identity, file, profile };
}

function archiveStatus(dataDir: string) {
  requireLocal(dataDir);
  const state = readState(dataDir);
  return state && archiveContext(dataDir, readSecretFile(dataDir), state, true).status;
}

function checkArchiveAccess(dataDir: string, key: string, access: ArchiveAccess) {
  const state = readState(dataDir);
  if (!state || archiveContext(dataDir, key, state).access?.plan !== access.plan) throw fail("backup_selection_changed");
}

// A temporarily unmounted drive has the same consent, but no transfer
// authority. Derive both from one snapshot so a stop also works offline.
function archivePermission(dataDir: string, key: string, state: BackupState) {
  try {
    const { access, status } = archiveContext(dataDir, key, state);
    if (access && status.issue === "unavailable") return { pausedArchive: access.activation };
    if (access && !state.error && (!status.issue || status.issue === "incomplete")) return { archive: access.activation };
  } catch { /* Optional inbox capability. Never block recording. */ }
  return {};
}

// The token is never a CLI field or a remote object. A drive upload that
// began before a disable/enable cycle must not be able to finish afterwards.
export function desktopArchiveActivation(dataDir: string, key: string): string | undefined {
  try {
    requireLocal(dataDir);
    const state = readState(dataDir);
    if (state) return archivePermission(dataDir, key, state).archive;
  } catch { /* A damaged state conveys no authority. */ }
}

export function desktopArchiveEnabled(dataDir: string, key: string) {
  return desktopArchiveActivation(dataDir, key) !== undefined;
}

function ledgerTag(key: string, snapshot: Ledger) {
  return hmac(key, "archive/ledger/" + asJson(snapshot)).toString("hex");
}

function archiveReader(dataDir: string, key: string) {
  const release = acquireHistoryAccess(dataDir);
  try {
    const sql = openHistoryReadOnly(join(dataDir, "history.db"), key);
    return { sql, [Symbol.dispose]() { try { sql.close(); } finally { release(); } } };
  } catch (error) { release(); throw error; }
}

// A pending audio-only purge or a shorter retention setting need not move
// the record withdrawal ledger. They can still veto a new upload.
function archivePolicy(db: HubDB["db"]) {
  return asJson(db.prepare(`SELECT k,v FROM audio_settings
    WHERE k IN ('retention_days','purge_before') OR k GLOB 'delete:*' ORDER BY k`).all());
}

function archiveWriteGuard(dataDir: string, key: string, access: ArchiveAccess | undefined, snapshot: Ledger, policy?: string) {
  if (!access) return;
  const reader = archiveReader(dataDir, key);
  return { ...reader, check() {
    checkArchiveAccess(dataDir, key, access);
    reader.sql.transaction(() => {
      if (asJson(ledger(reader.sql)) !== asJson(snapshot) || archivePolicy(reader.sql) !== policy) throw unverified();
    })();
  } };
}

function archiveReceipt(dataDir: string, state: BackupState, key: string, access: ArchiveAccess,
  receipt: ArchiveReceipt, origins?: string[]) {
  const { identity } = archiveContext(dataDir, key, state);
  if (origins) {
    const encoded = seal(origins, key, "archive/origins", access.activation + receipt.digest);
    atomicWrite(join(dataDir, archiveOrigins), encoded);
    syncDirectory(dataDir);
  }
  return seal({ ...receipt, activation: access.activation }, key, "archive/receipt", identity);
}

function archiveReadback(point: StoredPoint, metadata: Metadata, key: string, snapshot: Ledger, batch: MediaObject[]): ArchiveReceipt {
  return {
    point: point.id, digest: digest(Buffer.from(point.metadata)), ledger: ledgerTag(key, snapshot),
    saved_at: point.created_at, recordings: metadata.media!.counts.recordings, frames: metadata.media!.counts.frames,
    cursor: batch.at(-1)?.hash, checked: batch.length, total: metadata.media!.files.length,
    checked_at: batch.length ? new Date().toISOString() : undefined,
    issue: metadata.media!.counts.pending ? "incomplete" : undefined,
  };
}

function requireLiveArchive(sql: HubDB["db"], key: string, receipt: ArchiveReceipt, origin?: string) {
  return sql.transaction(() => {
    const current = ledger(sql);
    if (!current.revocations || ledgerTag(key, current) !== receipt.ledger) throw unverified();
    if (origin && sql.prepare("SELECT 1 FROM cut_locks WHERE origin=?").get(origin)) throw originalsError("backup_cut_unverified");
    return current;
  })();
}

// Availability hints are local only. They never authorize a read or reveal a
// storage path, and an old sidecar cannot vouch for a newer recovery point.
export function localArchivedOrigins(dataDir: string, origins: string[]): string[] {
  if (!origins.length) return [];
  try {
    requireLocal(dataDir);
    const state = readState(dataDir);
    if (!state || state.error || !state.archiveReceipt) return [];
    const key = readSecretFile(dataDir);
    const { access, status } = archiveContext(dataDir, key, state);
    if (!access?.receipt || (status.issue && status.issue !== "incomplete")) return [];
    const raw = readRegular(join(dataDir, archiveOrigins), 128 * 1024 * 1024).toString("utf8");
    const values = unseal(raw, key, "archive/origins", access.activation + access.receipt.digest);
    if (!Array.isArray(values)) return [];
    const saved = new Set(values);
    const sql = openExistingHistory(join(dataDir, "history.db"), key, true, 0);
    try {
      requireLiveArchive(sql, key, access.receipt);
      const pending = new Set(sql.prepare("SELECT origin FROM cut_locks").pluck().all());
      return [...new Set(origins.filter(origin => saved.has(origin) && !pending.has(origin)))];
    } finally { sql.close(); }
  } catch { return []; }
}

export function backupReports(dataDir: string, databaseKey: string) {
  return libraryReports(() => {
    requireLocal(dataDir);
    return readState(dataDir);
  }, () => databaseKey);
}

// Unattended delivery is bound to this installation and this activation of
// the drive. A reconnected drive cannot inherit an earlier permission.
export function driveInbox(dataDir: string, key: string) {
  const deviceId = (device: string) => hmac(key, "drive/device/" + device).toString("hex");
  const acquire = (id: string) => acquireHistoryAccess(dataDir, true, ".drive-upload-" + id, false);
  const read = (id: string) => {
    const path = join(dataDir, "backup-device-" + id + ".json");
    if (!exists(path)) return;
    const raw = readJSON(path, 16 * 1024);
    if (typeof raw !== "string") throw fail("backup_failed");
    return unseal(raw, key, "drive-device-v1", id);
  };
  const inbox = new DriveInbox({
    work: dataDir,
    archiveKey: hmac(key, "drive/object-receipts/v1").toString("hex"),
    acquire: device => acquire(deviceId(device)),
    target() {
      requireLocal(dataDir);
      const profile = readState(dataDir);
      if (!profile?.drive || !profile.last) return;
      const { path, store, driveSession } = profile;
      const scope = digest(Buffer.from(asJson([path, store, driveSession ?? "legacy"])));
      return {
        path, scope, ...archivePermission(dataDir, key, profile),
        check() {
          if (profile.error || realpathSync(path) !== path) throw fail("backup_destination_unavailable");
          detached(realpathSync(dataDir), path);
          const actual = readStore(path);
          if (actual.id !== store || !storeKeyMatches(actual, key)) throw fail("backup_destination_other_library");
        },
      };
    },
    read: device => read(deviceId(device)),
    write(device, state) {
      const id = deviceId(device);
      atomicWrite(join(dataDir, "backup-device-" + id + ".json"), asJson(seal(state, key, "drive-device-v1", id)));
      syncDirectory(dataDir);
    },
  });
  // A failed launch can overlap a working receiver. Only reap a partial
  // upload after its actual writer has exited, even if the drive changed.
  try {
    requireLocal(dataDir);
    const names = readdirSync(dataDir);
    if (names.some(name => name.endsWith(".part"))) {
      for (const name of names) {
        const id = /^backup-device-([a-f0-9]{64})\.json$/.exec(name)?.[1];
        if (!id) continue;
        try {
          const release = acquire(id);
          try { inbox.discardInterrupted(read(id)); } finally { release(); }
        } catch {} // Busy, replaced or unauthenticated. Leave it alone.
      }
    }
  } catch {} // Cleanup must never prevent recording.
  return inbox;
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
  return cutLedgerTarget(dataDir, key)?.path ?? null;
}

export function cutLedgerTarget(dataDir: string, key: string) {
  try {
    const state = readState(dataDir);
    if (!state || state.cloud) return null;
    const store = readStore(state.path);
    return store.id === state.store && storeKeyMatches(store, key) ? { path: state.path, drive: state.drive } : null;
  } catch { return null; }
}

function newStore(key: string): Store {
  const id = randomUUID();
  return { format, version: 1, id, key_check: hmac(key, format + "/store/" + id).toString("hex") };
}

function configureBackup(dataDir: string, parent: string, key: string): BackupState {
  if (!isAbsolute(parent) || !directory(parent)) throw fail("backup_destination_unavailable");
  const location = realpathSync(parent);
  const path = exists(join(location, versionFile)) ? location : join(location, storeName);
  detached(realpathSync(dataDir), path);
  if (!exists(path)) {
    mkdirSync(path, { mode: 0o700 });
    try {
      mkdirSync(join(path, "blocks"), { mode: 0o700 });
      mkdirSync(join(path, "points"), { mode: 0o700 });
      atomicWrite(join(path, versionFile), asJson(newStore(key)));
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

function encryptMetadata(metadata: unknown, point: Omit<StoredPoint, "metadata">, key: string): string {
  return seal(metadata, key, "point/" + point.store, pointHeader(point));
}

function readMetadata(point: StoredPoint, key: string): Metadata {
  try {
    const content = archiveHeader<Metadata>(unseal(point.metadata, key, "point/" + point.store, pointHeader(point)));
    if (!content.database || (content.timezone !== null && !isValidTimeZone(content.timezone)) ||
        (content.models !== null && typeof content.models !== "string")) throw backupError("backup_bundle_invalid");
    if (content.revocations !== undefined) content.revocations = parseRevocations(content.revocations);
    if (content.archive !== undefined) {
      if (archivePages(content).length) {
        if (content.portable) throw backupError("backup_bundle_invalid");
        archiveContents({ ...content, media: newOriginals() });
      } else archiveContents(content);
    }
    if (content.cutHead !== undefined && (content.archive || !Number.isSafeInteger(content.cutHead.seq) ||
        content.cutHead.seq < 1 || !hashPattern.test(content.cutHead.digest))) throw backupError("backup_bundle_invalid");
    if (content.archiveAnchor !== undefined && (content.archive || !pointPattern.test(content.archiveAnchor.id) ||
        !hashPattern.test(content.archiveAnchor.digest))) throw backupError("backup_bundle_invalid");
    return content;
  } catch (error) { throw backupError("backup_file_changed", error); }
}

// A newer index can veto a stale or divergent delete mirror, but cannot
// authorize recovery by itself. Ordinary points also carry this lower bound
// so turning off long-term storage never weakens the next check.
function checkCutFloor(latest: Metadata | undefined, current: () => Ledger["cuts"]) {
  const cuts = latest?.archive?.cuts ?? latest?.cutHead;
  if (cuts) verifyArchiveCuts({ cuts }, current(), true);
}

function ledger(db: HubDB["db"], ...proofs: (Revocations | null | undefined)[]): Ledger {
  const head = revocations(db);
  for (const prior of proofs) if (prior) requireAncestor(db, head, prior);
  return { cuts: committedCuts(db), revocations: head };
}

// The local schedule needs only an opaque equality check, never an identifier
// or a deletion count. Missing state on upgrade forces a first refresh.
function scheduleTag(head: Revocations | null, key: string) {
  return head ? hmac(key, "revocations/schedule/" + head.token + "/" + (head.quarantine ?? "")).toString("hex") : undefined;
}

function upToDate(state: BackupState, key: string, current: Ledger) {
  return (current.cuts?.seq ?? 0) === (state.cutSeq ?? 0) && state.revocationTag === scheduleTag(current.revocations, key);
}

function readRevocationMirror(path: string, store: string, key: string) {
  const file = join(path, revocationFile);
  if (!exists(file)) return null;
  try { return parseRevocations(unseal(readRegular(file, 4096).toString("utf8"), key, "revocations/v1", store)); }
  catch { throw unverified(); }
}

function updateRevocationMirror(db: HubDB["db"], state: BackupState, key: string) {
  const store = readStore(state.path);
  if (store.id !== state.store || !storeKeyMatches(store, key)) throw fail("backup_destination_unavailable");
  const prior = readRevocationMirror(state.path, state.store, key);
  const head = revocations(db);
  requireAncestor(db, head, prior);
  // A stale writer must not become the latest point when a sync client
  // has restored an older mirror or has not yet delivered it.
  const latest = latestLocalIndex(state.path, store, key);
  if (latest?.metadata.revocations) requireAncestor(db, head, latest.metadata.revocations);
  checkCutFloor(latest?.metadata, () => committedCuts(db));
  if (head && !sameRevocations(prior, head)) {
    atomicWrite(join(state.path, revocationFile), seal(head, key, "revocations/v1", state.store));
    syncDirectory(state.path);
    if (!sameRevocations(head, readRevocationMirror(state.path, state.store, key))) throw unverified();
  }
  return { head, latest };
}

function withWriter<T>(dataDir: string, key: string, write: (db: HubDB["db"]) => T) {
  requireLocal(dataDir);
  const release = acquireHistoryAccess(dataDir);
  try {
    const db = openExistingHistory(join(dataDir, "history.db"), key, false);
    try { return db.transaction(() => write(db)).immediate(); }
    finally { db.close(); }
  } finally { release(); }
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

function prepareSnapshot(dataDir: string, scratch: string, store: Store, key: string, now: Date, archive = false) {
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
  const db = openHistoryReadOnly(file, key);
  let snapshot, policy;
  try { snapshot = ledger(db); if (archive) policy = archivePolicy(db); } finally { db.close(); }
  if (snapshot.revocations) metadata.revocations = snapshot.revocations;
  if (!archive && snapshot.cuts) metadata.cutHead = cutProof(snapshot.cuts)!;
  return { file, point, metadata, snapshot, policy };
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

// Only the small final rename and the deletion mirror need the writer slot.
// A drive client can stall while writing a large index. Keep it invisible to
// the restore picker until both the index and the latest ledger are verified.
function activatePoint(dataDir: string, state: BackupState, key: string, last: SavedPoint,
  snapshot: Ledger, marker: string, encoded: Buffer, prior?: string, access?: ArchiveAccess, policy?: string): BackupState {
  if (encoded.length > 128 * 1024 * 1024) throw backupError("backup_bundle_invalid");
  const temp = marker + "." + randomUUID() + ".tmp";
  try {
    writeSynced(temp, encoded);
    if (!readRegular(temp, encoded.length).equals(encoded)) throw backupError("backup_file_changed");
    return withWriter(dataDir, key, db => {
      const { head: current, latest } = updateRevocationMirror(db, state, key);
      const head = committedCuts(db);
      if (!sameRevocations(snapshot.revocations, current) || asJson(head) !== asJson(snapshot.cuts)) {
        throw backupError("backup_file_changed");
      }
      if (access) {
        checkArchiveAccess(dataDir, key, access);
        if (archiveDigest(latest) !== prior || archivePolicy(db) !== policy) throw backupError("backup_file_changed");
      }
      if (state.drive || access) {
        try {
          if (head) writeCutMirror(state.path, head, key, !!state.drive);
          else if (readCutMirror(state.path, key) || state.cutSeq) throw originalsError("backup_cut_unverified");
          if (access && asJson(readCutMirror(state.path, key)) !== asJson(head)) throw originalsError("backup_cut_unverified");
        } catch { throw originalsError("backup_cut_unverified"); }
      }
      if (access) checkArchiveAccess(dataDir, key, access);
      replaceFile(temp, marker);
      syncDirectory(dirname(marker));
      const next = { ...state, last, error: undefined, revocationTag: scheduleTag(current, key) };
      if (state.drive || access) {
        next.cutSeq = head?.seq;
        saveState(dataDir, next);
        if (head) acknowledgeCutMirror(db, head.seq);
      }
      return next;
    });
  } finally { removeFile(temp, { force: true }); }
}

type Index = { point: StoredPoint; metadata: Metadata };
const archiveDigest = (index?: Index) => index && digest(Buffer.from(index.point.metadata));
function archiveAnchor(latest?: Index) {
  return latest?.metadata.archive ? { id: latest.point.id, digest: archiveDigest(latest)! } : latest?.metadata.archiveAnchor;
}

// A PUT or rename may succeed before its receipt is durable. Follow only
// authenticated, consecutive publications back to this activation's last
// receipt. No unconfirmed point can grant playback or advance verification.
function checkArchiveBase(state: BackupState, access: ArchiveAccess, latest?: Index) {
  if (!latest || !state.last || latest.point.created_at < state.last.created_at) throw fail("backup_selection_changed");
  const { receipt } = access;
  if (!receipt) {
    if (state.pointId && latest.point.id !== state.pointId && !latest.metadata.archive) throw fail("backup_selection_changed");
    return;
  }
  if (latest.point.id === receipt.point && archiveDigest(latest) === receipt.digest) return;
  const previous = latest.metadata.archive?.previous;
  if (previous === receipt.digest) return;
  if (!previous || latest.point.id <= receipt.point) throw fail("backup_selection_changed");
  const newest = latest.point.id;
  // Read intermediate metadata only after multiple consecutive lost receipts.
  return function* (names: string[]): Generator<string, void, Index> {
    let expected: string | null = previous;
    for (const { id } of pointNames(names)) {
      if (!id || id >= newest) continue;
      if (id <= receipt.point || !expected) break;
      const prior = yield id;
      if (archiveDigest(prior) !== expected || !prior.metadata.archive) break;
      expected = prior.metadata.archive.previous;
      if (expected === receipt.digest) return;
    }
    throw fail("backup_selection_changed");
  };
}

function previousArchive(latest: Index | undefined, base: Index | undefined) {
  const anchor = archiveAnchor(latest);
  if (!anchor) return;
  if (!base?.metadata.archive || base.point.id !== anchor.id || archiveDigest(base) !== anchor.digest) {
    throw backupError("backup_file_changed");
  }
  return base.metadata;
}

function loadLocalPages(metadata: Metadata, path: string, key: string, store: string) {
  const pages = readArchivePages(metadata, key, store);
  let step = pages.next();
  while (!step.done) step = pages.next(readRegular(blockPath(path, step.value.hash), step.value.size));
}

async function loadPages(metadata: Metadata, key: string, store: string, read: (hash: string, size: number) => Promise<Buffer>,
  origin?: string) {
  const pages = readArchivePages(metadata, key, store, origin);
  let step = pages.next();
  if (step.done) return;
  const refs = archivePages(metadata, origin);
  for (let offset = 0; offset < refs.length; offset += cloudBatch) {
    const batch = refs.slice(offset, offset + cloudBatch);
    const results = await Promise.allSettled(batch.map(page => read(page.hash, page.size)));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      step = pages.next(result.value);
    }
  }
}

function nextStamp(now: Date, latest?: Index) {
  return latest ? new Date(Math.max(now.getTime(), Date.parse(latest.point.created_at) + 1)) : now;
}

function publishPoint(dataDir: string, state: BackupState, store: Store, key: string, now: Date,
  source?: OriginalSource, access?: ArchiveAccess): BackupState {
  const { path, drive } = state, include = selected(state);
  // Invalidate older points before even the first block can fail. During
  // copying, leave the library available and recheck on both exit paths.
  const refresh = () => withWriter(dataDir, key, db => updateRevocationMirror(db, state, key));
  const { latest } = refresh();
  const { path: scratch, close } = makeBackupWork(dataDir, "backup");
  try {
    const anchor = archiveAnchor(latest);
    const gap = access && checkArchiveBase(state, access, latest);
    if (gap) {
      const chain = gap(readdirSync(join(path, "points")));
      let step = chain.next();
      while (!step.done) step = chain.next(localIndex(path, store, key, step.value));
    }
    const base = access && latest?.metadata.archiveAnchor ? localIndex(path, store, key, latest.metadata.archiveAnchor.id) : latest;
    if (access && base) loadLocalPages(base.metadata, path, key, store.id);
    const { file, point, metadata, snapshot, policy } = prepareSnapshot(dataDir, scratch, store, key,
      access || anchor ? nextStamp(now, latest) : now, !!access);
    using guard = archiveWriteGuard(dataDir, key, access, snapshot, policy);
    if (!access && anchor) metadata.archiveAnchor = { ...anchor, scope: include };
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
        guard?.check();
        atomicWrite(block, bytes);
        syncDirectory(group);
        if ((drive || access) && !readRegular(block, bytes.length).equals(bytes)) throw backupError("backup_file_changed");
        written_bytes += bytes.length;
      }
    };
    for (const { bytes, hash } of blocks(file, point)) save(hash, bytes);
    if (include !== "exclude") {
      const originals = access ? longTermOriginals(dataDir, file, key, store.id, metadata, snapshot.cuts,
        archiveDigest(latest) ?? null, previousArchive(latest, base), source)
        : archiveOriginals(dataDir, file, key, store.id, metadata.media = newOriginals(), include, source);
      for (const { item, bytes } of originals) {
        save(item.hash, bytes, item);
      }
    }
    const batch = access ? archiveBatch(metadata.media!, access.receipt?.cursor) : [];
    for (const item of batch) {
      const bytes = readRegular(blockPath(path, item.hash), item.size);
      recoverOriginal(item, bytes, key, store.id).fill(0);
    }
    const pages = pageArchive(metadata, key, store.id, base?.metadata);
    let page = pages.next();
    while (!page.done) {
      save(page.value.hash, page.value.bytes);
      page = pages.next();
    }
    const committed = { ...point, metadata: encryptMetadata(page.value, point, key) };
    const coverage = snapshotCoverage(file, key, store.id, point.created_at);
    const marker = join(path, "points", point.id + ".json");
    const encoded = Buffer.from(asJson(committed));
    const last = { path, created_at: point.created_at, records: metadata.database.records, written_bytes,
      ...(metadata.media ? { media: metadata.media.counts } : {}) };
    const archiveReceiptValue = access && archiveReceipt(dataDir, state, key, access,
      archiveReadback(committed, metadata, key, snapshot, batch), metadata.archive!.recordings.map(r => r.origin));
    return activatePoint(dataDir, { ...state, coverage, pointId: point.id, archiveReceipt: archiveReceiptValue },
      key, last, snapshot, marker, encoded, archiveDigest(latest), access, policy);
  } catch (error) {
    refresh();
    throw error;
  } finally { close(); }
}

export function saveIncrementalBackup(dataDir: string, parent?: string, scheduled = false, now = new Date(),
  includeMedia?: MediaScope, source?: OriginalSource, drive = false): BackupState | null {
  requireLocal(dataDir);
  reapBackupWork(dataDir);
  // An unconfigured scheduler only needs to reclaim interrupted copies.
  if (scheduled && !exists(join(dataDir, stateFile))) return null;
  const release = acquireBackupWork(dataDir, "backup");
  try {
    const key = parent === undefined ? undefined : readSecretFile(dataDir);
    let state = parent === undefined ? readState(dataDir) : configureBackup(dataDir, parent, key!);
    if (!state) return null;
    if (drive) {
      if (!state.drive) state.driveSession = randomUUID();
      state.drive = true;
    } else if (parent !== undefined && state.drive) {
      // Choosing a plain folder at the same path also stops receiving device files.
      delete state.drive;
      delete state.driveSession;
    }
    if (parent === undefined && includeMedia === "include") checkDesktopSelection(state);
    if (state.cloud) throw fail("backup_destination_unavailable");
    if (parent !== undefined || (includeMedia !== undefined && includeMedia !== selected(state))) {
      state.archiveSession = randomUUID();
      delete state.archiveReceipt;
    }
    if (includeMedia !== undefined) Object.assign(state, selection(includeMedia));
    // A retry after an interrupted snapshot must see the destination and media selection together.
    const switchingDrive = !!state.drive && parent !== undefined;
    if (!switchingDrive && (parent !== undefined || includeMedia !== undefined)) saveState(dataDir, state);
    try {
      if (!directory(state.path) || !exists(join(state.path, versionFile))) throw fail("backup_destination_unavailable");
      const store = readStore(state.path);
      if (store.id !== state.store) throw fail("backup_destination_unavailable");
      const recent = scheduled && !state.error && state.last && now.valueOf() - Date.parse(state.last.created_at) < day;
      const dbKey = key ?? readSecretFile(dataDir);
      if (!storeKeyMatches(store, dbKey)) throw fail("backup_destination_other_library");
      // An offline drive may have missed the post-commit deletion mirror.
      // Retry at the next scheduler tick, even if the last point is recent.
      const access = archiveContext(dataDir, dbKey, state).access;
      if (recent && (!access || access.receipt) && upToDate(state, dbKey, liveLedger(dataDir, dbKey))) return state;
      state = publishPoint(dataDir, state, store, dbKey, now, source, access);
      if (state.drive || access) return state;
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
    if (!switchingDrive) saveState(dataDir, state);
    else if (state.error) throw Object.assign(new Error(state.error), { code: state.error });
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
  if (!isAbsolute(path)) throw fail("backup_destination_unavailable");
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) return path;
  if (!directory(path)) throw fail("backup_destination_unavailable");
  const child = join(path, storeName);
  if (!exists(join(path, versionFile)) && !exists(join(path, "manifest.json")) && directory(child)) return child;
  return path;
}

export function listBackupPoints(selection: string): BackupPoint[] {
  const path = backupSource(selection);
  if (!directory(path)) {
    const archive = openArchive(path);
    try {
      const recordings = recordingIndex(archive);
      if (recordings) return [{ id: recordingPoint, created_at: recordings.created_at, sealed: false }];
      const { point } = archiveIndex(archive);
      return [{ id: point.id, created_at: point.created_at, sealed: point.sealed !== null }];
    } finally { archive.close(); }
  }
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

function blockPath(path: string, hash: string) {
  const parent = join(path, "blocks", hash.slice(0, 2));
  if (!directory(parent)) throw backupError("backup_file_missing");
  return join(parent, hash);
}

function writeBlock(fd: number, bytes: Buffer, hash: string, remaining: number) {
  if (bytes.length !== Math.min(remaining, blockSize) || digest(bytes) !== hash) throw backupError("backup_file_changed");
  writeAll(fd, bytes);
}

function reconstruct(path: string, point: StoredPoint, file: string, archive?: Archive): void {
  const fd = openSync(file, "wx", 0o600);
  try {
    let remaining = point.size;
    for (const hash of point.blocks) {
      const bytes = archive ? archive.read(point.size - remaining, Math.min(remaining, blockSize)) :
        readRegular(blockPath(path, hash), blockSize);
      writeBlock(fd, bytes, hash, remaining);
      remaining -= bytes.length;
    }
    fullSync(fd);
  } finally { closeSync(fd); }
}

/** An independent, immutable snapshot for upload. Never reconfigure an
 * existing schedule, export the user's recovery key or acknowledge its cuts. */
export function packBackup(dataDir: string, output: string, source?: OriginalSource): SavedPoint {
  requireLocal(dataDir);
  if (!isAbsolute(output) || !directory(output)) throw fail("backup_destination_unavailable");
  const parent = realpathSync(output);
  outside(realpathSync(dataDir), parent);
  reapBackupWork(dataDir);
  const release = acquireBackupWork(dataDir, "backup");
  try {
    const { path: scratch, close } = makeBackupWork(dataDir, "backup");
    try {
      const key = readSecretFile(dataDir), store = newStore(key);
      const { file, point, metadata, snapshot } = prepareSnapshot(dataDir, scratch, store, key, new Date());
      const media = newOriginals();
      const result = writeArchive(parent, append => {
        for (const { bytes } of blocks(file, point)) append(bytes);
        for (const { bytes } of archiveOriginals(dataDir, file, key, store.id, media, "include", source)) append(bytes);
        const info = encryptMetadata({ ...metadata, portable: true, media }, point, key);
        return {
          index: { store, point: { ...point, metadata: info } },
          beforePublish: () => requireLocal(dataDir),
        };
      }, publish => withWriter(dataDir, key, db => {
        if (asJson(snapshot) !== asJson(ledger(db))) throw backupError("backup_file_changed");
        publish();
      }), scratch);
      return { ...result, created_at: point.created_at, records: metadata.database.records, media: media.counts };
    } finally { close(); }
  } finally { release(); }
}

function archiveIndex(archive: Archive) {
  const index = archive.index as { store?: unknown; point?: { id?: unknown } } | null;
  const id = index?.point?.id;
  if (typeof id !== "string" || !pointPattern.test(id)) throw backupError("backup_bundle_invalid");
  const store = validateStore(index?.store);
  const point = validatePoint(index?.point, store, id);
  if (point.size > archive.bodyLength) throw backupError("backup_bundle_invalid");
  return { store, point };
}

type PackedMedia = { store: Pick<Store, "id">; read: (item: MediaObject) => Buffer; check: () => void; close: () => void };

function localIndex(path: string, store: Store, key: string, id: string) {
  const point = readPoint(path, store, id);
  return { point, metadata: readMetadata(point, key) };
}

function latestLocalIndex(path: string, store: Store, key: string, selected?: string) {
  const id = pointNames(readdirSync(join(path, "points")))[0]?.id;
  if (id && id !== selected) return localIndex(path, store, key, id);
}

function requireArchiveMirror(metadata: Metadata, mirror: Ledger) {
  if (!metadata.archive) return;
  if (!mirror.revocations || !sameRevocations(metadata.revocations ?? null, mirror.revocations)) throw unverified();
  verifyArchiveCuts(metadata.archive, mirror.cuts);
}

function localMirror(path: string, id: string, store: Store, key: string, metadata: Metadata): Mirror {
  return snapshot => {
    const current = readStore(path);
    if (current.id !== store.id || !storeKeyMatches(current, key)) throw fail("backup_destination_other_library");
    const latest = latestLocalIndex(path, current, key, id);
    checkLatestPoint(snapshot, latest?.metadata.revocations);
    checkCutFloor(latest?.metadata, () => readCutMirror(path, key));
    const revocations = readRevocationMirror(path, store.id, key);
    if (metadata.archive) requireArchiveMirror(metadata, { revocations, cuts: readCutMirror(path, key) });
    return revocations;
  };
}

// Only reconstruct the text database. Large recordings stay in the selected
// file and are read individually when verifying or explicitly exporting them.
function localPoint(path: string, id: string | undefined, scratch: string, secret: string, keyFormat: KeyFormat):
    { key: string; metadata: Metadata; packed?: PackedMedia; mirror?: Mirror } {
  if (directory(path)) return materializePoint(path, id, scratch, secret, keyFormat);
  const archive = openArchive(path);
  try {
    const { store, point } = archiveIndex(archive);
    if (point.id !== id) throw backupError("backup_file_changed");
    const { key, metadata } = unlockPoint(scratch, point, store, secret, keyFormat);
    if (!metadata.portable) throw backupError("backup_bundle_invalid");
    const media = validateOriginals(metadata.media, false);
    let offset = point.size;
    const offsets = new Map<MediaObject, number>();
    for (const item of media.files) {
      offsets.set(item, offset);
      offset += item.size;
    }
    if (offset !== archive.bodyLength) throw backupError("backup_file_changed");
    const file = join(scratch, "history.db");
    reconstruct(path, point, file, archive);
    if (asJson(inspectDatabase(file, key)) !== asJson(metadata.database)) throw backupError("backup_database_invalid");
    const db = openHistoryReadOnly(file, key);
    let saved;
    try { saved = committedCuts(db); } finally { db.close(); }
    if (saved) {
      // The file cannot establish freshness on its own. Only the independent
      // key export can authorize this exact deletion history on a new machine.
      if (!cutRecovery(secret, key, file)?.matchesPortableHead(saved)) throw originalsError("backup_cut_unverified");
      writeSynced(join(scratch, cutMirrorFile), encodeCutMirror(saved, key, null));
    }
    archive.check();
    return { key, metadata, packed: { store, read: item => archive.read(offsets.get(item)!, item.size),
      check: archive.check, close: archive.close } };
  } catch (error) { archive.close(); throw error; }
}

export function materializePoint(path: string, id: string | undefined, scratch: string, secret: string, keyFormat: KeyFormat): { key: string; metadata: Metadata; mirror?: Mirror } {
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
  const folder = unlockFolder(path, id, scratch, secret, keyFormat);
  reconstruct(path, folder.point, target);
  return folder.finish();
}

function unlockFolder(path: string, id: string, scratch: string, secret: string, keyFormat: KeyFormat) {
  const store = readStore(path), point = readPoint(path, store, id);
  const { key, metadata } = unlockPoint(scratch, point, store, secret, keyFormat);
  const file = join(scratch, "history.db");
  return { point, file, finish() {
    if (asJson(inspectDatabase(file, key)) !== asJson(metadata.database)) throw backupError("backup_database_invalid");
    return { key, metadata, mirror: localMirror(path, id, store, key, metadata) };
  } };
}

// Wait for the entire batch, including on failure, so no handle outlives the
// operation. A large recording is always read alone. Decrypt in original order.
async function readFolderBlocks<T>(path: string, items: T[], block: (item: T) => { hash: string; size: number },
  receive: (item: T, bytes: Buffer) => void) {
  for (let start = 0; start < items.length;) {
    const group: { hash: string; size: number }[] = [];
    let total = 0;
    while (start + group.length < items.length && group.length < cloudBatch) {
      const next = block(items[start + group.length]!);
      if (group.length && total + next.size > cloudBatch * blockSize) break;
      group.push(next);
      total += next.size;
    }
    const reads = await Promise.allSettled(group.map(async ({ hash, size }) => readBackupBlock(blockPath(path, hash), size)));
    for (const [j, result] of reads.entries()) {
      if (result.status === "rejected") throw result.reason;
      receive(items[start + j]!, result.value);
    }
    start += group.length;
  }
}

// Only start downloading database blocks after authenticating the selected
// point. The synchronous path above is also used inside segment deletion.
async function selectedPoint(path: string, id: string | undefined, scratch: string, secret: string, keyFormat: KeyFormat):
    Promise<ReturnType<typeof localPoint>> {
  if (id === undefined || !directory(path)) return localPoint(path, id, scratch, secret, keyFormat);
  const { point, file, finish } = unlockFolder(path, id, scratch, secret, keyFormat);
  const fd = openSync(file, "wx", 0o600);
  try {
    let remaining = point.size;
    await readFolderBlocks(path, point.blocks, hash => ({ hash, size: blockSize }), (hash, bytes) => {
      writeBlock(fd, bytes, hash, remaining);
      remaining -= bytes.length;
    });
    fullSync(fd);
  } finally { closeSync(fd); }
  return finish();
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
  using work = desktopRestoreWork(selection, dataDir, id, secret, options);
  return work.install(localPoint(work.path, id, work.scratch, secret, keyFormat));
}

function desktopRestoreWork(selection: string, dataDir: string, id: string | undefined, secret: string, options: CutRestore = {}) {
  requireLocal(dataDir);
  reapBackupWork(dataDir);
  const path = backupSource(selection);
  detached(realpathSync(path), realpathSync(dataDir));
  const releaseWork = acquireBackupWork(dataDir, "restore");
  try {
    const { path: scratch, close } = makeBackupWork(dataDir, "restore");
    return {
      path, scratch,
      install({ key, metadata, packed, mirror }: ReturnType<typeof localPoint>) {
        packed?.close();
        using staged = stageDesktopHistory(dataDir, scratch, packed ? scratch : path, id, key, metadata, options, secret, mirror);
        return staged.database;
      },
      [Symbol.dispose]() { try { close(); } finally { releaseWork(); } },
    };
  } catch (error) { releaseWork(); throw error; }
}

function stageDesktopHistory(dataDir: string, scratch: string, path: string, id: string | undefined,
  key: string, metadata: Metadata, options: CutRestore, secret: string, mirror?: Mirror, cloud = false) {
  const release = acquireHistoryAccess(dataDir, true);
  const pending = join(dataDir, restoreDirectory);
  let staged = false;
  const finish = () => {
    try {
      if (staged) {
        syncDirectory(dataDir);
        syncDirectory(pending);
        finishHistoryRestore(dataDir);
      }
    } finally { release(); }
  };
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
    const publish = () => {
      recovery?.install(dataDir);
      replaceFile(join(pending, "history.db"), destination);
    };
    const result = withBackupRestore({ file, key, keyDir: dataDir, directory: id ? path : dirname(path), secret, mirror,
      original: id ? undefined : join(path, "history.db") }, context, ({ recheck, warning, reconciled, snapshot }) => {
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
      if (!cloud && !closeBeforeRename) publish();
      return { database: warning ? { ...metadata.database, warning } : metadata.database, snapshot };
    });
    if (!cloud && closeBeforeRename) publish();
    return { ...result, publish, [Symbol.dispose]: finish };
  } catch (error) {
    finish();
    throw error;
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
  return digest(Buffer.from(asJson([state.path, state.store, state.cloud, selected(state), ...(state.drive ? ["drive"] : [])])));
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
  return { path, last, error, ...confirmation, ...(state.drive ? { drive: true } : {}), ...(state.media_scope ? { media_scope: state.media_scope } : {}), ...(include_media ? { include_media: true } : {}), ...(cloud ? { cloud: true } : { store }), ...(cutSeq ? { requires_cut_key: true } : {}) };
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
    (p.paged ? p.paged.id === p.id && !p.blocks : Array.isArray(p.blocks) &&
      p.blocks.every((h: unknown) => typeof h === "string" && hashPattern.test(h))))) throw unsafeCleanup();
  return {
    start(point: StoredPoint, metadata: Metadata) {
      // Keep the authenticated root, not a second full copy of the entire
      // archive's block list. This also protects the pages themselves.
      const saved = archivePages(metadata).length ? { id: point.id, paged: point } :
        { id: point.id, blocks: [...point.blocks, ...(metadata.media?.files.map(f => f.hash) ?? [])] };
      receipt.save([...pending, saved]);
      return () => receipt.save(pending.length ? pending : undefined);
    },
    async check(inventory: BackupInventory, destination: ManagedBackup) {
      if (!pending.length) return;
      const ids = new Set(inventory.points.map(p => p.id));
      const unseen = pending.filter(p => !ids.has(p.id));
      if (unseen.length !== pending.length) receipt.save(unseen.length ? unseen : undefined);
      for (const row of unseen) {
        if (!row.paged) {
          if (row.blocks.some((hash: string) => inventory.expired.has(hash))) throw unsafeCleanup();
          continue;
        }
        const point = validatePoint(row.paged, store, row.id), metadata = readMetadata(point, key);
        if (!archivePages(metadata).length) throw unsafeCleanup();
        await loadPages(metadata, key, store.id, (hash, size) => destination.readBlock(hash, size));
        for (const [hash] of pointRefs(point, metadata)) if (inventory.expired.has(hash)) throw unsafeCleanup();
      }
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
async function fetchLedger(remote: CloudStorage, scratch: string, store: Pick<Store, "id">, key: string) {
  return decodeLedger((await remote.get(ledgerObject, ledgerLimit))!, scratch, store, key);
}

function decodeLedger(raw: Buffer, scratch: string, store: Pick<Store, "id">, key: string): Ledger {
  const value = unseal(raw.toString("utf8"), key, "cloud-ledger", store.id);
  // Original clouds sealed just null or the signed cut JSON. New writes
  // advance both histories with a single conditional, authenticated PUT.
  let mirror: unknown = value, ordinary = null;
  if (value && typeof value === "object") {
    const entry = value as { version: unknown; cuts: unknown; revocations: unknown };
    if (entry.version !== 2) throw unverified();
    ordinary = parseRevocations(entry.revocations);
    mirror = entry.cuts;
  }
  if (mirror === null) return { cuts: null, revocations: ordinary };
  if (typeof mirror !== "string") throw backupError("backup_bundle_invalid");
  writeSynced(join(scratch, cutMirrorFile), mirror);
  return { cuts: readCutMirror(scratch, key), revocations: ordinary };
}

function liveLedger(dataDir: string, key: string, ...proofs: (Revocations | null | undefined)[]) {
  const release = acquireHistoryAccess(dataDir);
  try {
    const db = openHistoryReadOnly(join(dataDir, "history.db"), key);
    try { return db.transaction(() => ledger(db, ...proofs))(); } finally { db.close(); }
  } finally { release(); }
}

async function publishLedger(remote: CloudStorage, store: Store, dataDir: string, key: string, scratch: string,
  expected?: { head: Ledger; fingerprint: string }, latest?: Metadata) {
  // Use the validator of the authenticated GET, never a separate HEAD. At
  // the end of the upload recheck even if there were no further local cuts.
  const raw = await remote.read(ledgerObject, ledgerLimit, !expected);
  const guard = pendingCloudWrite(dataDir, key, [ledgerObject, store.id], raw?.bytes ?? null);
  if (expected && (!raw || digest(raw.bytes) !== expected.fingerprint)) throw backupError("backup_file_changed");
  if (!raw && (await remote.points()).length) throw backupError("backup_file_missing");
  const prior = expected ? expected.head : raw && decodeLedger(raw.bytes, scratch, store, key);
  const head = liveLedger(dataDir, key, prior?.revocations, latest?.revocations);
  checkCutFloor(latest, () => head.cuts);
  if (prior?.cuts && !head.cuts) throw backupError("backup_file_changed");
  if (raw && asJson(head) === asJson(prior)) {
    return { head, fingerprint: expected?.fingerprint ?? digest(raw.bytes) };
  }
  const cuts = head.cuts ? encodeCutMirror(head.cuts, key, prior?.cuts ?? null) : null;
  const value = head.revocations ? { version: 2, cuts, revocations: head.revocations } : cuts;
  const bytes = Buffer.from(seal(value, key, "cloud-ledger", store.id));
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

async function cloudIndex(remote: CloudStorage, store: Store, key: string, id: string) {
  if (!pointPattern.test(id)) throw backupError("backup_bundle_invalid");
  const raw = await remote.get("points/" + id + ".json", 128 * 1024 * 1024);
  const point = validatePoint(jsonBytes(raw), store, id);
  return { point, metadata: readMetadata(point, key) };
}

async function latestCloudIndex(remote: CloudStorage, store: Store, key: string, selected?: string) {
  const id = pointNames(await remote.points())[0]?.id;
  if (id && id !== selected) return cloudIndex(remote, store, key, id);
}

function verifiedBlockTags(latest: Awaited<ReturnType<typeof latestCloudIndex>>, id?: string) {
  const tags = new Map<string, string>();
  if (!latest || latest.point.id !== id) return tags;
  try {
    const { point, metadata } = latest;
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
  key: string, path: string, now: Date, include: MediaScope, previous?: BackupState, source?: OriginalSource,
  access?: ArchiveAccess) {
  // Revoke stale points before uploading any blocks, even when storage is almost full.
  const latest = await latestCloudIndex(remote, store, key);
  let watermark = await publishLedger(remote, store, dataDir, key, scratch, undefined, latest?.metadata);
  trackBlockDeletes(remote, dataDir, key, store, target);
  const gap = access && checkArchiveBase(previous!, access, latest);
  if (gap) {
    const chain = gap(await remote.points());
    let step = chain.next();
    while (!step.done) step = chain.next(await cloudIndex(remote, store, key, step.value));
  }
  const anchor = archiveAnchor(latest);
  const base = access && latest?.metadata.archiveAnchor ? await cloudIndex(remote, store, key, latest.metadata.archiveAnchor.id) : latest;
  if (access && base) await loadPages(base.metadata, key, store.id, async (hash, size) => (await remote.get("blocks/" + hash, size))!);
  const tags = verifiedBlockTags(latest, previous?.pointId);
  const { file, point, metadata, snapshot, policy } = prepareSnapshot(dataDir, scratch, store, key,
    access || anchor ? nextStamp(now, latest) : now, !!access);
  if (!access && anchor) metadata.archiveAnchor = { ...anchor, scope: include };
  const coverage = snapshotCoverage(file, key, store.id, point.created_at);
  // Keep a read-only connection, never an open transaction, across requests.
  // Check each actual send, including retries after WebDAV backoff.
  using guard = archiveWriteGuard(dataDir, key, access, snapshot, policy);
  remote.beforePublish = guard?.check;
  const recheck = async () => {
    const current = await remoteStore(remote);
    if (current.id !== store.id || !storeKeyMatches(current, key)) throw fail("backup_destination_other_library");
    watermark = await publishLedger(remote, store, dataDir, key, scratch, watermark);
    if (asJson(watermark.head) !== asJson(snapshot)) throw backupError("backup_file_changed");
  };
  let written_bytes = 0;
  let checked: MediaObject[] = [];
  let root: unknown;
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
      const originals = access ? longTermOriginals(dataDir, file, key, store.id, metadata, snapshot.cuts,
        archiveDigest(latest) ?? null, previousArchive(latest, base), source)
        : archiveOriginals(dataDir, file, key, store.id, metadata.media = newOriginals(), include, source);
      for (const { item, bytes } of originals) {
        if (buffered && buffered + bytes.length > 12 * 1024 * 1024) await flush();
        batch.set(item.hash, { bytes, media: item });
        buffered += bytes.length;
        if (batch.size === cloudBatch) await flush();
      }
      await flush();
    }
    metadata.tags = point.blocks.map(hash => tags.get(hash) ?? null);
    const pages = pageArchive(metadata, key, store.id, base?.metadata);
    let page = pages.next();
    while (!page.done) {
      const { hash, bytes } = page.value;
      written_bytes += (await remote.saveBlock(hash, bytes)).written;
      page = pages.next();
    }
    root = page.value;
    if (access) {
      guard!.check();
      const retained = new Map<string, { size: number }>(metadata.media!.files.map(item => [item.hash, item]));
      for (const page of archivePages(metadata)) retained.set(page.hash, page);
      await remote.checkRetained(retained);
      checked = archiveBatch(metadata.media!, access.receipt?.cursor);
      for (const item of checked) {
        const bytes = await remote.get("blocks/" + item.hash, item.size);
        recoverOriginal(item, bytes!, key, store.id).fill(0);
      }
      if (archiveDigest(await latestCloudIndex(remote, store, key)) !== archiveDigest(latest)) throw fail("backup_selection_changed");
    }
  } finally {
    // A deletion can commit during a long upload, including an interrupted one.
    await recheck();
  }
  const committed = { ...point, metadata: encryptMetadata(root, point, key) };
  const encoded = Buffer.from(asJson(committed));
  if (encoded.length > 128 * 1024 * 1024) throw backupError("backup_bundle_invalid");
  const pending = pendingPoints(dataDir, key, store);
  try {
    await remote.put("points/" + point.id + ".json", encoded, true, () => pending.start(committed, metadata));
    if (access && archiveDigest(await latestCloudIndex(remote, store, key)) !== digest(Buffer.from(committed.metadata))) {
      throw fail("backup_selection_changed");
    }
  } finally {
    // A cut can also commit while the final PUT or its verification is in flight.
    await recheck();
  }
  const last = { path, created_at: point.created_at, records: metadata.database.records, written_bytes,
      ...(metadata.media ? { media: metadata.media.counts } : {}) };
  guard?.check();
  const receipt = access && archiveReceipt(dataDir, previous!, key, access,
    archiveReadback(committed, metadata, key, snapshot, checked), metadata.archive!.recordings.map(r => r.origin));
  return { coverage, last, pointId: point.id, archiveReceipt: receipt, cutSeq: snapshot.cuts?.seq ?? 0,
    revocationTag: scheduleTag(snapshot.revocations, key) };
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
        previous.archiveSession = randomUUID();
        delete previous.archiveReceipt;
        saveState(dataDir, previous);
      }
      const samePlan = !target && previous && prior === include;
      const access = samePlan ? archiveContext(dataDir, key, previous!).access : undefined;
      const now = new Date();
      const recent = scheduled && !previous?.error && previous?.last && now.getTime() - Date.parse(previous.last.created_at) < day;
      if (recent && (!access || access.receipt) && upToDate(previous!, key, liveLedger(dataDir, key))) return previous!;
      const remote = new CloudStorage(config);
      if (target) await remote.prepare();
      const store = await remoteStore(remote, target && { dataDir, key, target });
      if (!storeKeyMatches(store, key) || (!target && previous!.store !== store.id)) throw fail("backup_destination_other_library");
      const path = (config.provider === "s3" ? "S3" : "WebDAV") + " · " + new URL(config.endpoint).host;
      const work = makeBackupWork(dataDir, "backup");
      try {
        const track = !!storageReference(config).monthly_upload_bytes;
        const saved = await publishCloud(dataDir, work.path, remote, store, config, key, path, now, include,
          previous?.store === store.id ? previous : undefined, source, access).catch(error => {
            if (track && previous && profile && remote.uploaded) {
              previous.cloud = seal({ ...config, ...selection(retryScope), uploads: monthlyUploads(profile.uploads, remote.uploaded) },
                key, "cloud-target", store.id);
            }
            throw error;
          });
        const uploads = track ? monthlyUploads(profile?.uploads, remote.uploaded) : undefined;
        const next = { path, ...saved, store: store.id, ...selection(include),
          archiveSession: samePlan ? previous!.archiveSession : randomUUID(),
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

type MediaRequest = { kind: "list" } | { kind: "export"; output: string; recording?: string };

// Listing and extraction have the same key and deletion checks. Only selected
// encrypted objects are staged while waiting on a remote server.
type RecoveryMedia = { media?: Originals; times?: { item: MediaObject; bytes: Buffer } };

async function recoveryMedia(file: string, path: string, metadata: Metadata, key: string,
  remote?: CloudStorage, packed?: PackedMedia): Promise<RecoveryMedia> {
  const { archiveAnchor: anchor, media } = metadata;
  if (packed || !media) return { media };
  if (!archivePages(metadata).length && (!anchor?.scope || anchor.scope === "exclude")) return { media };
  const store = remote ? await remoteStore(remote) : readStore(path);
  const load = (data: Metadata) => remote ?
    loadPages(data, key, store.id, async (hash, size) => (await remote.get("blocks/" + hash, size))!) :
    loadLocalPages(data, path, key, store.id);
  if (!anchor?.scope || anchor.scope === "exclude") {
    await load(metadata);
    return { media: metadata.media };
  }
  const prior = remote ? await cloudIndex(remote, store, key, anchor.id) : localIndex(path, store, key, anchor.id);
  if (archiveDigest(prior) !== anchor.digest) throw backupError("backup_file_changed");
  await load(prior.metadata);
  return retainedMedia(file, key, store.id, metadata, prior.metadata, anchor.scope);
}

async function recoverMedia(dataDir: string, request: MediaRequest, scratch: string, path: string, store: Pick<Store, "id">,
  metadata: Metadata, key: string, secret: string, mirror?: Mirror,
  cloud?: { remote: CloudStorage; checkLatest: (snapshot: RevocationSnapshot) => Promise<void> }, packed?: PackedMedia) {
  const file = join(scratch, "history.db"), recovery = cutRecovery(secret, key, file);
  if (recovery === null) throw originalsError("backup_cut_unverified");
  const db = openHistoryReadOnly(file, key);
  try { if (committedCuts(db) && !recovery) throw originalsError("backup_cut_unverified"); }
  finally { db.close(); }
  let initial: Revocations | null | undefined;
  const pinned: Mirror = snapshot => {
    const proof = mirror?.(snapshot) ?? null;
    if (initial !== undefined && !sameRevocations(initial, proof)) throw unverified();
    initial = proof;
    return proof;
  };
  const verify = (publish?: () => void) => withBackupRestore({ file, key, directory: packed ? scratch : path, keyDir: dataDir, secret, mirror: pinned },
    { keys: recovery?.keys, liveDir: dataDir, exactMedia: true }, ({ recheck, snapshot }) => { recheck(); publish?.(); return snapshot; });
  const snapshot = verify();
  const recovered = await recoveryMedia(file, path, metadata, key, cloud?.remote, packed);
  const media = validateOriginals(recovered.media, request.kind !== "list" && request.recording === undefined);
  const refresh = async () => {
    if (cloud) {
      await cloud.checkLatest(snapshot);
      removeFile(join(scratch, cutMirrorFile), { force: true });
      const current = await fetchLedger(cloud.remote, scratch, store, key);
      if (!sameRevocations(current.revocations, initial ?? null)) throw unverified();
    } else if (packed) packed.check();
    else if (readStore(path).id !== store.id) throw fail("backup_destination_unavailable");
  };
  return extractMedia(dataDir, request, media, path, store, key, refresh, verify, cloud?.remote, packed, recovered.times);
}

async function extractMedia(dataDir: string, request: MediaRequest, media: Originals, path: string,
  store: Pick<Store, "id">, key: string, refresh: () => Promise<void>, verify: (publish?: () => void) => void,
  remote?: CloudStorage, packed?: PackedMedia, times?: RecoveryMedia["times"]) {
  if (request.kind === "list") {
    const choices = backupRecordings(media).map(row => row.choice);
    await refresh();
    verify();
    return choices;
  }
  if (request.recording !== undefined) {
    const row = backupRecordings(media).find(row => row.choice.token === request.recording);
    if (!row) throw fail("backup_selection_changed");
    // Never fall back to saving everything if the point or selection changed.
    media = { version: 1, files: row.files, counts: { recordings: 1, frames: 0, pending: media.counts.pending } };
  }
  const output = request.output;
  if (!isAbsolute(output) || !directory(output)) throw fail("backup_destination_unavailable");
  const parent = realpathSync(output);
  const single = request.recording !== undefined;
  const folder = join(parent, (single ? "Tacit Recording " : "Tacit Media ") + randomUUID());
  detached(realpathSync(dataDir), folder);
  if (!remote) detached(realpathSync(path), folder);
  const staged = mkdtempSync(join(parent, ".tacit-media-"));
  try {
    const files = join(staged, "files");
    mkdirSync(files, { mode: 0o700 });
    const stored = times ? media.files.filter(item => item !== times.item) : media.files;
    if (remote) {
      for (const item of stored) {
        const bytes = await remote.get("blocks/" + item.hash, item.size);
        if (!bytes || bytes.length !== item.size) throw backupError("backup_file_changed");
        writeSynced(join(staged, item.hash), bytes);
      }
    }
    if (remote) { await refresh(); verify(); }
    const save = (item: MediaObject, bytes: Buffer) => {
      const plain = recoverOriginal(item, bytes, key, store.id);
      try {
        // Each selection is one validated recording directory. Keep the audio
        // and its timing file next to each other without exposing its internal ID.
        const destination = join(files, single ? basename(item.name) : item.name);
        mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
        writeSynced(destination, plain);
      } finally { plain.fill(0); }
    };
    if (times && !single) save(times.item, times.bytes);
    if (remote) {
      for (const item of stored) {
        const block = join(staged, item.hash);
        save(item, readRegular(block, item.size));
        removeFile(block);
      }
    } else if (packed) {
      for (const item of media.files) save(item, packed.read(item));
    } else await readFolderBlocks(path, stored, item => item, save);
    await refresh();
    verify(() => {
      if (exists(folder)) throw fail("backup_destination_unavailable");
      replaceFile(files, folder);
    });
    return { folder, ...media.counts };
  } finally { removeFile(staged, { recursive: true, force: true }); }
}

async function localMedia(dataDir: string, selection: string, id: string, secret: string, keyFormat: KeyFormat, request: MediaRequest) {
  requireLocal(dataDir);
  const path = backupSource(selection);
  detached(realpathSync(path), realpathSync(dataDir));
  const release = acquireBackupWork(dataDir, "restore");
  try {
    if (id === recordingPoint && keyFormat === "database") {
      const packed = openRecordings(path, secret);
      try {
        return await extractMedia(dataDir, request, packed.media, path, packed.store, secret, async () => packed.check(),
          publish => { packed.check(); publish?.(); }, undefined, packed);
      } finally { packed.close(); }
    }
    const { path: scratch, close } = makeBackupWork(dataDir, "restore");
    try {
      const { key, metadata, packed, mirror } = await selectedPoint(path, id, scratch, secret, keyFormat);
      try {
        const store = packed?.store ?? readStore(path);
        return await recoverMedia(dataDir, request, scratch, path, store, metadata, key, secret, mirror, undefined, packed);
      } finally { packed?.close(); }
    } finally { close(); }
  } finally { release(); }
}

// Only for choosing/saving media. The authenticated point has pinned every
// ciphertext block. Unchanged bytes on the original computer are an optional
// source, never evidence that the remote point is recoverable. No local copy
// survives this operation, and verification and text restores always use GET.
function localCiphertext(directory: string) {
  const path = join(directory, "history.db");
  let fd: number | undefined;
  try {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1) return;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1) {
      closeSync(fd);
      return;
    }
    const file = fd;
    return {
      matching(offset: number, length: number, hash: string) {
        if (offset + length > opened.size) return;
        const bytes = Buffer.allocUnsafe(length);
        try {
          if (readSync(file, bytes, 0, length, offset) === length && digest(bytes) === hash) return bytes;
        } catch { /* Read the backup instead. */ }
      },
      close: () => closeSync(file),
    };
  } catch {
    if (fd !== undefined) closeSync(fd);
  }
}

async function materializeCloudPoint(remote: CloudStorage, path: string, id: string | undefined, secret: string,
  keyFormat: KeyFormat, mediaDirectory?: string) {
  if (!id || !pointPattern.test(id)) throw backupError("backup_bundle_invalid");
  const store = await remoteStore(remote);
  const point = validatePoint(jsonBytes(await remote.get("points/" + id + ".json", 128 * 1024 * 1024)), store, id);
  const { key, metadata } = unlockPoint(path, point, store, secret, keyFormat);
  if (mediaDirectory && !metadata.media?.files.length && !metadata.archiveAnchor?.scope && !archivePages(metadata).length) throw originalsError("backup_media_missing");
  const file = join(path, "history.db"), fd = openSync(file, "wx", 0o600);
  const local = mediaDirectory ? localCiphertext(mediaDirectory) : undefined;
  try {
    for (let i = 0; i < point.blocks.length; i += cloudBatch) {
      const batch = point.blocks.slice(i, i + cloudBatch);
      const buffers = await Promise.all(batch.map(async (hash, j) => {
        const offset = (i + j) * blockSize, length = Math.min(blockSize, point.size - offset);
        const found = local?.matching(offset, length, hash);
        if (found) return found;
        const bytes = await remote.get("blocks/" + hash, blockSize);
        if (!bytes || bytes.length !== length || digest(bytes) !== hash) throw backupError("backup_file_changed");
        return bytes;
      }));
      for (const bytes of buffers) writeAll(fd, bytes);
    }
    fullSync(fd);
  } finally { closeSync(fd); local?.close(); }
  if (JSON.stringify(inspectDatabase(file, key)) !== JSON.stringify(metadata.database)) throw backupError("backup_database_invalid");
  const checkLatest = async (snapshot: RevocationSnapshot) => {
    const latest = await latestCloudIndex(remote, store, key, id);
    checkLatestPoint(snapshot, latest?.metadata.revocations);
    checkCutFloor(latest?.metadata, () => readCutMirror(path, key));
  };
  return { key, metadata, store, checkLatest };
}

async function restoreCloud(dataDir: string, target: CloudTarget, id: string, secret: string, keyFormat: KeyFormat, media?: MediaRequest) {
  requireLocal(dataDir);
  reapBackupWork(dataDir);
  const release = acquireBackupWork(dataDir, "restore");
  try {
    const remote = new CloudStorage(target);
    const { path, close } = makeBackupWork(dataDir, "restore");
    try {
      const { key, metadata, store, checkLatest } = await materializeCloudPoint(remote, path, id, secret, keyFormat, media ? dataDir : undefined);
      const head = await fetchLedger(remote, path, store, key);
      requireArchiveMirror(metadata, head);
      const mirror = () => head.revocations;
      if (media) return await recoverMedia(dataDir, media, path, path, store, metadata, key, secret, mirror, { remote, checkLatest });
      // Rekey before the last remote read. Keep exclusive access to the
      // empty destination, without holding a history writer over the network.
      using staged = stageDesktopHistory(dataDir, path, path, id, key, metadata, { liveDir: dataDir }, secret, mirror, true);
      await checkLatest(staged.snapshot);
      await confirmCloudLedger(remote, path, store, key, head);
      staged.publish();
      return { database: staged.database };
    } finally { close(); }
  } finally { release(); }
}

// The source computer may know about a deletion that has not reached a disconnected
// backup yet. Its library can veto an old point, never supply a missing key or ledger.
function checkLocalWithdrawals(dataDir: string, key: string, mirror: ReturnType<typeof readCutMirror>, saved: RevocationSnapshot,
  archived: boolean) {
  requireLocal(dataDir);
  const path = join(dataDir, "history.db");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw backupError("backup_source_unsafe");
  // Desktop restore rekeys the same history. The destination's key cannot
  // unlock the archive, but the restored withdrawal origin can still veto it.
  const localKey = archived || saved.head ? readSecretFile(dataDir) : key;
  const db = openHistoryReadOnly(path, localKey);
  try {
    db.transaction(() => {
      if (localKey !== key && revocations(db)?.origin !== saved.head?.origin) return;
      const current = committedCuts(db);
      if (current && asJson(current) !== asJson(mirror)) throw originalsError("backup_cut_unverified");
      checkLocalRevocations(saved, db, localKey === key);
    })();
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (!archived && !saved.head && code === "SQLITE_NOTADB") return;
    if (code === "SQLITE_BUSY") throw fail("backup_database_in_use");
    if (code === "backup_revocation_unverified") throw error;
    throw originalsError("backup_cut_unverified");
  } finally { db.close(); }
}

async function verifyMedia(index: Originals | undefined, path: string, key: string, cloud: boolean, packed?: PackedMedia,
  times?: RecoveryMedia["times"]) {
  if (!index) return { media_check: "none" };
  const { files, counts: { recordings, frames, pending } } = validateOriginals(index, false);
  if (!Number.isSafeInteger(pending) || pending < 0 ||
      recordings !== files.filter(item => item.name.endsWith("/meta.json")).length ||
      frames !== files.filter(item => /\.(jpg|png)$/.test(item.name)).length) throw backupError("backup_bundle_invalid");
  const media = { recordings, frames, pending };
  if (!files.length) return { media_check: "none", media };
  if (cloud) return { media_check: "index_only", media, ...recordingReview(index, "cloud") };
  const store = packed?.store ?? readStore(path);
  const check = (item: MediaObject, bytes: Buffer) => { recoverOriginal(item, bytes, key, store.id).fill(0); };
  if (packed) {
    for (const item of files) check(item, packed.read(item));
  } else {
    if (times) check(times.item, times.bytes);
    await readFolderBlocks(path, times ? files.filter(item => item !== times.item) : files, item => item, check);
  }
  return { media_check: "verified", media, ...recordingReview(index, packed ? "file" : "folder") };
}

async function verificationLedger(remote: CloudStorage, scratch: string, store: Store, key: string) {
  try {
    removeFile(join(scratch, cutMirrorFile), { force: true });
    return await fetchLedger(remote, scratch, store, key);
  } catch (error) {
    if ((error as { code?: string }).code?.startsWith("backup_cloud_")) throw error;
    throw originalsError("backup_cut_unverified");
  }
}

async function confirmCloudLedger(remote: CloudStorage, scratch: string, store: Store, key: string, initial: Ledger) {
  const current = await verificationLedger(remote, scratch, store, key);
  if (asJson(current.cuts) !== asJson(initial.cuts)) throw originalsError("backup_cut_unverified");
  if (!sameRevocations(current.revocations, initial.revocations)) throw unverified();
}

async function verifyRecovery(dataDir: string | undefined, source: string | CloudTarget, id: string | undefined,
  secret: string, keyFormat: KeyFormat, detailed: boolean) {
  if (dataDir) requireLocal(dataDir);
  if (!secret) throw backupError("backup_key_invalid");
  const scratch = mkdtempSync(join(tmpdir(), "tacit-verify-"));
  let packed: PackedMedia | undefined;
  try {
    const remote = typeof source === "string" ? undefined : new CloudStorage(source);
    const path = typeof source === "string" ? backupSource(source) : scratch;
    if (!remote && dataDir) detached(realpathSync(path), realpathSync(dataDir));
    if (!remote && detailed && id === recordingPoint && keyFormat === "database") {
      const file = openRecordings(path, secret);
      packed = file;
      const result = await verifyMedia(file.media, path, secret, false, file);
      file.check();
      return { recordings_only: true, key_verified: true, database: { records: 0, first: null, last: null, user_version: 0 },
        deletions: "unknown", ...result };
    }
    const cloud = remote && await materializeCloudPoint(remote, scratch, id, secret, keyFormat);
    const loaded = cloud ?? await selectedPoint(path, id, scratch, secret, keyFormat);
    const { key, metadata } = loaded;
    packed = "packed" in loaded ? loaded.packed : undefined;
    const file = join(scratch, "history.db"), directory = packed ? scratch : id ? path : dirname(path);
    const recovery = cutRecovery(secret, key, file);
    if (recovery === null) throw originalsError("backup_cut_unverified");
    const initial = remote && cloud && await verificationLedger(remote, scratch, cloud.store, key);
    if (initial) requireArchiveMirror(metadata, initial);
    const mirror = initial ? () => initial.revocations : "mirror" in loaded ? loaded.mirror : undefined;
    // Recheck the old references against the unmodified snapshot before
    // migration tests change the key of this temporary copy.
    let recovered: RecoveryMedia | undefined;
    try { recovered = await recoveryMedia(file, path, metadata, key, remote, packed); }
    catch (error) { if (!detailed) throw error; }
    // No keyDir or liveDir: pass exactly the checks available on a fresh machine.
    // Never install secrets, pause capture, acquire the live writer lock or publish.
    const { cuts, recheck, records_by_platform, warning, snapshot } = withBackupRestore({ file, key, directory, secret, mirror },
      { keys: recovery?.keys }, ({ mirror, recheck, warning, snapshot }) => {
      if (metadata.models !== null) validateModels(metadata.models);
      let counts;
      try {
        if (detailed) counts = recoveryRecordCounts(file, key, metadata.database.records);
        prepareDesktopHistory(file, key, undefined, randomBytes(32).toString("hex"));
      } catch { throw backupError("backup_database_invalid"); }
      return { cuts: mirror ?? null, recheck, records_by_platform: counts, warning, snapshot };
    });
    let media;
    try {
      media = recovered ? await verifyMedia(recovered.media, path, key, !!remote, packed, recovered.times)
        : { media_check: "failed" };
    }
    catch (error) {
      if (!detailed) throw error;
      media = { media_check: "failed" };
    }
    // This inspection has no live writer. The file-backed mirrors must still
    // agree after the last read, even if a media object was missing or damaged.
    recheck();
    if (remote && cloud && initial) {
      await cloud.checkLatest(snapshot);
      await confirmCloudLedger(remote, scratch, cloud.store, key, initial);
    }
    packed?.check();
    if (dataDir) checkLocalWithdrawals(dataDir, key, cuts, snapshot, !!metadata.archive);
    const verified = { database: metadata.database, key_verified: true };
    if (!detailed) return { ...verified, ...("media" in media ? { media: media.media } : {}) };
    return { ...verified, records_by_platform, deletions: cuts ? "matched" : remote ? "none" : "unknown", warning, ...media };
  } finally { packed?.close(); removeFile(scratch, { recursive: true, force: true }); }
}

async function cloudCommand(action: string, dataDir: string, id: string | undefined, keyFormat: KeyFormat,
  includeMedia?: MediaScope, media?: MediaRequest) {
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
  if ((action === "restore-local" || media) && id && typeof input.secret === "string" && input.secret.trim()) {
    return await restoreCloud(dataDir, target, id, input.secret.trim(), keyFormat, media);
  }
  throw cloudError("backup_cloud_config");
}

/** Only this machine's configured library can be managed. A pasted restore
 * account, an absolute path supplied by a caller or an untrusted listing
 * cannot select a deletion destination. */
function estimateNext(dataDir: string, scratch: string, key: string, scope: MediaScope, known?: BackupInventory,
  store = randomUUID() as string, cloud = false, source?: OriginalSource, archive?: { prior?: Metadata }) {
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
  let indexBody: unknown, validators = point.blocks.length;
  if (archive && scope === "include") {
    const db = openHistoryReadOnly(file, key);
    let snapshot: Ledger;
    try { snapshot = ledger(db); } finally { db.close(); }
    const next: Pick<Metadata, "media" | "archive" | "revocations"> = { revocations: snapshot.revocations ?? undefined };
    const inputs = longTermOriginals(dataDir, file, key, store, next, snapshot.cuts, "0".repeat(64), archive.prior, source);
    for (const { item, bytes } of inputs) {
      count(item.hash, bytes.length);
      if (cloud) item.tag = known?.retained.get(item.hash)?.media?.tag ?? "0".repeat(40);
    }
    const pages = pageArchive(next, key, store, archive.prior);
    let step = pages.next();
    while (!step.done) {
      count(step.value.hash, step.value.bytes.length);
      step = pages.next();
    }
    indexBody = step.value;
  } else {
    const media = scope === "exclude" ? null : estimateOriginals(dataDir, file, key, store, scope, source);
    for (const item of media?.files ?? []) count(item.hash, item.size);
    indexBody = media;
    validators += media?.files.length ?? 0;
  }
  // Include the manifest and an allowance for encrypted metadata and remote validators.
  const models = lstatSync(join(dataDir, "models.json"), { throwIfNoEntry: false });
  const index = (models?.isFile() ? models.size : 0) + Buffer.byteLength(JSON.stringify(indexBody)) +
    (cloud ? 40 * validators : 0);
  return total + 4096 + 67 * point.blocks.length + 4 * Math.ceil(index / 3);
}

function* pointRefs(point: StoredPoint, metadata: Metadata): Generator<[string, BlockRef]> {
  for (let i = 0; i < point.blocks.length; ++i) {
    yield [point.blocks[i]!, { size: Math.min(blockSize, point.size - i * blockSize) }];
  }
  for (const page of archivePages(metadata)) yield [page.hash, { size: page.size }];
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

  async index(id: string, store: Store, origin?: string) {
    const name = "points/" + id + ".json", max = 128 * 1024 * 1024;
    const raw = this.remote ? (await this.remote.get(name, max))! : readRegular(this.local(name), max);
    const point = validatePoint(jsonBytes(raw), store, id);
    const metadata = readMetadata(point, this.key);
    const pages = archivePages(metadata);
    const counts = metadata.media?.counts;
    const total = pages.length ? pages.reduce((sum, p) => sum + (p.kind === "files" ? p.rows : 0), 0) : metadata.media?.files.length;
    await loadPages(metadata, this.key, store.id, (hash, size) => this.readBlock(hash, size), origin);
    return { point, metadata, counts, total, entry: { id, size: raw.length, digest: digest(raw) } };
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

type ArchiveInput = { files: MediaObject[]; read: (item: MediaObject) => Promise<Buffer>; meta?: unknown };

// Authenticate the exact acknowledged point before and after using any bytes.
// This path never reconstructs history.db, installs a key, consults an older
// point or falls back to a local original instead of reading the archive.
async function useArchive<T>(dataDir: string, key: string, state: BackupState, access: ArchiveAccess, origin: string | undefined,
  use: (index: Index, ledger: Ledger, read: (item: MediaObject) => Promise<Buffer>) => Promise<T>) {
  const receipt = access.receipt;
  if (!receipt) throw originalsError("backup_media_missing");
  const { profile } = archiveContext(dataDir, key, state);
  const remote = profile && new CloudStorage(cloudTarget(profile));
  const destination = new ManagedBackup(state, key, remote);
  const release = acquireBackupWork(dataDir, "restore");
  try {
    const work = makeBackupWork(dataDir, "restore");
    try {
      using live = archiveReader(dataDir, key);
      const local = () => {
        checkArchiveAccess(dataDir, key, access);
        return requireLiveArchive(live.sql, key, receipt, origin);
      };
      const verify = async () => {
        local();
        if (!remote) {
          if (realpathSync(state.path) !== state.path) throw fail("backup_selection_changed");
          detached(realpathSync(dataDir), state.path);
        }
        const store = await destination.checkStore();
        if ((await destination.points())[0] !== receipt.point) throw fail("backup_selection_changed");
        const index = await destination.index(receipt.point, store, origin);
        if (archiveDigest(index) !== receipt.digest || index.point.created_at !== state.last?.created_at ||
            !index.metadata.archive || index.total !== receipt.total ||
            asJson(index.counts) !== asJson(state.last.media)) throw fail("backup_selection_changed");
        const mirror = remote ? await verificationLedger(remote, work.path, store, key) :
          { cuts: readCutMirror(state.path, key), revocations: readRevocationMirror(state.path, store.id, key) };
        const current = local();
        if (!sameRevocations(current.revocations, mirror.revocations) ||
            !sameRevocations(current.revocations, index.metadata.revocations ?? null)) throw unverified();
        verifyArchiveCuts(index.metadata.archive, current.cuts);
        if (asJson(current.cuts) !== asJson(mirror.cuts)) throw originalsError("backup_cut_unverified");
        return { index, current };
      };
      const { index, current } = await verify();
      const result = await use(index, current, async item => {
        local();
        const bytes = await destination.readBlock(item.hash, item.size);
        local();
        return recoverOriginal(item, bytes, key, state.store);
      });
      await verify();
      return result;
    } finally { work.close(); }
  } finally { release(); }
}

export async function withArchivedAudio<T>(dataDir: string, origin: string, use: (input: ArchiveInput) => Promise<T>): Promise<T> {
  requireLocal(dataDir);
  const state = readState(dataDir);
  if (!state || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(origin)) throw originalsError("backup_media_missing");
  const key = readSecretFile(dataDir);
  const { access, status } = archiveContext(dataDir, key, state);
  if (!access?.receipt) throw originalsError("backup_media_missing");
  if (status.issue && status.issue !== "incomplete") throw originalsError("backup_media_unavailable");
  return useArchive(dataDir, key, state, access, origin, async ({ metadata }, _, load) => {
    const recording = archiveContents(metadata).groups.get(origin);
    if (!recording) throw originalsError("backup_media_missing");
    const files = recording.map(item => Object.freeze({ ...item }));
    const allowed = new Set(files);
    let active = true;
    const read = async (item: MediaObject) => {
      if (!active || !allowed.has(item)) throw originalsError("backup_media_missing");
      const bytes = await load(item);
      if (!active) { bytes.fill(0); throw originalsError("backup_media_missing"); }
      return bytes;
    };
    try { return await use({ files, read }); }
    finally { active = false; }
  });
}

async function archiveCommand(action: string, dataDir: string, plan?: string) {
  if (action === "archive-status") return archiveStatus(dataDir);
  requireLocal(dataDir);
  const release = action === "archive-disable" ? undefined : acquireBackupWork(dataDir, "backup");
  try {
    const unlock = action === "archive-check" ? undefined : acquireHistoryAccess(dataDir, true, ".backup-archive-choice");
    try {
      const state = readState(dataDir);
      if (!state) throw fail("backup_not_configured");
      const key = readSecretFile(dataDir);
      const { status, access, file, identity } = archiveContext(dataDir, key, state, true);
      if (plan !== status.plan || !status.eligible) throw fail("backup_selection_changed");
      if (action === "archive-enable" || action === "archive-disable") {
        const enable = action === "archive-enable";
        if (enable === !!access) throw fail("backup_selection_changed");
        if (enable && state.archiveReceipt) {
          // An explicit new activation starts without any prior read rights.
          delete state.archiveReceipt;
          saveState(dataDir, state);
        }
        // Randomized even when stopping: a stale enable click can never resume a later grant.
        atomicWrite(file, seal(enable ? randomBytes(32).toString("hex") : null, key, "archive/grant", identity));
        syncDirectory(dataDir);
      } else {
        if (!access?.receipt) throw originalsError("backup_media_missing");
        const prior = access.receipt;
        try {
          const checked = await useArchive(dataDir, key, state, access, undefined, async (index, current, read) => {
            const { point, metadata } = index;
            const batch = archiveBatch(metadata.media!, prior.cursor);
            for (const item of batch) (await read(item)).fill(0);
            return { receipt: archiveReadback(point, metadata, key, current, batch),
              origins: metadata.archive!.recordings.map(item => item.origin) };
          });
          checkArchiveAccess(dataDir, key, access);
          state.archiveReceipt = archiveReceipt(dataDir, state, key, access, checked.receipt, checked.origins);
        } catch (error) {
          checkArchiveAccess(dataDir, key, access);
          const code = (error as { code?: string })?.code;
          state.archiveReceipt = archiveReceipt(dataDir, state, key, access, { ...prior,
            issue: archiveIssue(code === "ENOENT" ? "backup_destination_unavailable" : code) ?? "failed",
            checked: undefined, checked_at: undefined });
          saveState(dataDir, state);
          if (code?.startsWith("backup_")) throw error;
          throw fail(code === "ENOENT" ? "backup_destination_unavailable" : "backup_failed");
        }
        saveState(dataDir, state);
      }
      return archiveContext(dataDir, key, state).status;
    } finally { unlock?.(); }
  } finally { release?.(); }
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
  if (inventory.pinned && inventory.pinned !== latest) {
    const saved = await destination.index(inventory.pinned.id, store);
    if (saved.entry.digest !== inventory.pinned.digest || !saved.metadata.archive) throw unsafeCleanup();
  }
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
  try { watermark = ledger(db); } finally { db.close(); }
  for (const [hash, { size, media }] of inventory.retained) {
    if (checked.has(hash)) continue;
    // Strong validators stored in an authenticated manifest refer to a previously verified GET.
    if (remote && media?.tag && !inventory.pinned) {
      const info = await remote.blockInfo(hash);
      if (info?.tag === media.tag && info.size === size) continue;
    }
    const bytes = await destination.readBlock(hash, size);
    if (bytes.length !== size || !(media ? matchesOriginal(media, bytes, key, store.id) : digest(bytes) === hash)) {
      throw unsafeCleanup();
    }
  }
  const mirror = remote ? await fetchLedger(remote, scratch, store, key) :
    { cuts: readCutMirror(state.path, key), revocations: readRevocationMirror(state.path, store.id, key) };
  if (asJson(watermark) !== asJson(mirror) || asJson(watermark) !== asJson(liveLedger(dataDir, key))) throw unsafeCleanup();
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
      if (p === inventory.pinned) continue;
      await destination.remove("points/" + p.id + ".json", p.size, p.digest);
      expected.splice(i, 1);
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
    if (!result.removed_bytes &&
        (code === "backup_cloud_access" || code === "backup_cleanup_unsafe" || code === "backup_cloud_rate_limited")) throw error;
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
      let anchor: Metadata["archiveAnchor"], prior: Metadata | undefined;
      for (const id of ids) {
        const { entry, point, metadata } = await destination.index(id, store);
        if (id === ids[0]) anchor = metadata.archiveAnchor;
        if (!prior && metadata.archive) prior = metadata;
        if (anchor && id === anchor.id && archiveDigest({ point, metadata }) !== anchor.digest) throw unsafeCleanup();
        inventory.addPoint(entry, pointRefs(point, metadata), !!metadata.archive);
      }
      if (anchor && inventory.pinned?.id !== anchor.id) throw unsafeCleanup();
      if (state.pointId && !ids.includes(state.pointId)) throw unsafeCleanup();
      if (destination.remote && target) trackBlockDeletes(destination.remote, dataDir, key, store, target);
      const { path: receipt, binding } = cleanupReceipt(dataDir, key, store.id, target ?? state.path);
      await addPending(receipt, binding, destination, inventory);
      // Count the last archive once, even if it is already among the most recent points.
      const extraArchive = !!inventory.pinned && inventory.points.includes(inventory.pinned, keep);
      const removable_points = Math.max(0, inventory.points.length - keep) - Number(extraArchive);
      const token = ids.length && (removable_points || inventory.expired.size) ? hmac(key,
        asJson(["prune-v1", binding, state.cloud, keep, inventory.points, [...inventory.expired]])).toString("hex") : null;
      if (action === "prune") {
        if (!token || plan !== token) throw changedPlan();
        if (destination.remote) await pendingPoints(dataDir, key, store).check(inventory, destination);
        await verifyRetained(destination, dataDir, work.path, store, inventory);
        return await pruneVerified(dataDir, destination, inventory, receipt, binding);
      }
      let estimated_bytes: number | null = null;
      try {
        const archive = archiveContext(dataDir, key, state).access ? { prior } : undefined;
        estimated_bytes = estimateNext(dataDir, work.path, key, selected(profile ?? state), inventory, store.id, !!target, source, archive);
      }
      catch { /* Unavailable originals cannot invalidate an independent, authenticated backup inventory. */ }
      const reference = storageReference(target);
      const fs = target ? undefined : statfsSync(state.path);
      return { points: ids.length, keep, used_bytes: inventory.used, estimated_bytes, removable_points,
        ...(extraArchive && { extra_archive_point: true }),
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
    keep: { type: "string" }, plan: { type: "string" }, drive: { type: "boolean" }, recording: { type: "string" },
  } });
  const dataDir = values["data-dir"], path = values.bundle;
  const keyFormat = values.format ?? "database";
  const invalid = () => backupError("backup_bundle_invalid");
  if (action && ["archive-status", "archive-enable", "archive-disable", "archive-check"].includes(action)) {
    if (!dataDir || Object.keys(values).some(k => k !== "data-dir" && k !== "plan") ||
        (action === "archive-status" ? values.plan !== undefined : !hashPattern.test(values.plan ?? ""))) throw invalid();
    console.log(JSON.stringify(await archiveCommand(action, dataDir, values.plan)));
    return;
  }
  if (values.recording !== undefined && (action !== "export-media" || !hashPattern.test(values.recording))) throw invalid();
  if (action === "pack") {
    if (!dataDir || !values.output || Object.keys(values).some(k => k !== "data-dir" && k !== "output")) throw invalid();
    console.log(JSON.stringify(packBackup(dataDir, values.output)));
    return;
  }
  if (values.drive && (action !== "save" || !dataDir || !values.output || values.media !== "include" ||
      Object.keys(values).some(k => !["data-dir", "output", "media", "drive"].includes(k)))) throw invalid();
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
  let media: MediaRequest | undefined;
  if (action === "recordings") {
    if (!values.point || values.output !== undefined) throw invalid();
    media = { kind: "list" };
  } else if (action === "export-media") {
    if (!values.point || !values.output || !isAbsolute(values.output)) throw invalid();
    media = { kind: "export", output: values.output, recording: values.recording };
  }
  if ((action === "disconnect-cloud" || action === "disconnect-drive") && dataDir) {
    if (Object.keys(values).some(k => k !== "data-dir")) throw invalid();
    requireLocal(dataDir);
    const release = acquireBackupWork(dataDir, "backup");
    try {
      const current = readState(dataDir);
      if (!(action === "disconnect-drive" ? current?.drive : current?.cloud)) throw fail("backup_not_configured");
      removeFile(join(dataDir, stateFile));
      syncDirectory(dataDir);
      console.log("true");
    } finally { release(); }
    return;
  }
  if (values["cloud-stdin"]) {
    if (!dataDir || path || (values.output !== undefined && action !== "export-media")) throw invalid();
    try { console.log(asJson(await cloudCommand(action, dataDir, values.point, keyFormat, includeMedia, media)).trimEnd()); }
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
      : publicStatus(saveIncrementalBackup(dataDir, output, action === "scheduled", new Date(), includeMedia, undefined, values.drive));
    if (!state && action === "save") throw fail("backup_not_configured");
    console.log(asJson(state).trimEnd());
  } else if (media && dataDir && path && values.point && values["key-stdin"]) {
    console.log(asJson(await localMedia(dataDir, path, values.point, await readStdinSecret(), keyFormat, media)).trimEnd());
  } else if (action === "restore-local" && dataDir && path && values["key-stdin"]) {
    const secret = await readStdinSecret();
    using work = desktopRestoreWork(path, dataDir, values.point, secret);
    const database = work.install(await selectedPoint(work.path, values.point, work.scratch, secret, keyFormat));
    console.log(asJson({ database }).trimEnd());
  } else throw invalid();
}
