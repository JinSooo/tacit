import { afterReceipt, receiptTransaction, receiptWritten } from "./history-durability.ts";
import { MediaVault } from "./media/vault.ts";
import { MEDIA_SOURCE } from "./media/types.ts";
import { mediaSchema, removeRetiredMedia } from "./media/schema.ts";
import { acquireHistoryAccess, recoverHistoryRestore } from "./history-access.ts";
import { InputError } from "./input-error.ts";
// 依赖包的 exports 漏了 types 条目；仅类型走文件路径，运行时仍按包名加载。
import type DatabaseTypes from "../../node_modules/better-sqlite3-multiple-ciphers/index.d.ts";
import { createRequire } from "node:module";
const Database: typeof DatabaseTypes = createRequire(import.meta.url)("better-sqlite3-multiple-ciphers");
import { chmodSync, openSync, closeSync, readdirSync, lstatSync } from "node:fs";
import { copyLockedHistory, replaceFile, removeFile, unlinkFile, fullSync, syncDirectory, retryFileOperation } from "./file-operations.ts";
import { basename, dirname, join } from "node:path";
import { replayDecision } from "./segment-cut-replay.ts";
import { cutSchema } from "./segment-cut-schema.ts";
import { AudioStore, audioSchema } from "./audio.ts";
import { distillSchema, projectDecisionReviewsSchema, usageTaskSchema } from "./distill/schema.ts";
import { requestsSchema, regenDaysRequestsSchema } from "./distill/requests.ts";
import { audioDurationIndex, conversationNameSpellingsSchema, conversationPointSourcesSchema, conversationSchema, conversationVersionsSchema, lineSchema } from "./conversations.ts";
import { DistillStore } from "./distill/store.ts";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { WireError } from "./devices/envelope.ts";
import { localDateString, localDayStart } from "./local-date.ts";
import { ulid, validateRecord, type RecordV1 } from "../../packages/record/index.ts";
import { redactRecord, redactString } from "./redact.ts";
import { AGENT_SESSION_SOURCES } from "../../packages/record/agent-tools.ts";
import { rememberDeletedSession, sessionDeletionSchema, sessionReplayFilter } from "./session-deletion.ts";
import { AUDIO_SOURCES, deviceAllowsSource, isWeChatSource, localAudioCaptureSchema, requiresSourceRef, SCREEN_SOURCES } from "./record-sources.ts";
import { bigram, recordListCursor, recordSearchIndexes, selectRecordPage, type RecordListOptions } from "./record-search.ts";
import { checkRecordFts, insertRecordFts, rebuildRecordFts, recordFtsSchema, startRecordFtsMaintenance } from "./record-fts.ts";
import { screenTextExpired, screenTextRetentionIndex, screenTextRetentionMs, startScreenTextRetention } from "./screen-text-retention.ts";
import { ensureChatAliasState } from "./chat-aliases.ts";
import { learnForwardedChatLinks, weChatCopies, windowChatNames } from "./wechat-match.ts";
import { isForwardImport } from "./chat.ts";
import { ensureSummarySearch } from "./summary-search.ts";
import { ensureQuoteMarks, withdrawPrivateQuoteMarks } from "./quote-marks.ts";
import { ensureSavedPassages, withdrawPrivatePassages } from "./saved-passages.ts";
import { ensureBackupRevocations } from "./backup-revocations.ts";
import { correctionFamily, ensureRecordCatalog, newestCorrection, privateLineage, publicRecord, recordRoot, recordTextHash } from "./record-catalog.ts";
import { ensureAgentAuditSchema, registerAgentAudit, retainFrozenAuditVersions, stopAgentAudit } from "./agent-audit.ts";
import { relaySchema } from "./devices/relay-store.ts";
import { ensureDraftCorrectionProjections, ensureTimelineCorrectionProjections, projectionSchema, projectionWithdrawal, scheduleProjectionDraft, touchProjectionDay } from "./devices/projection-store.ts";
import { deviceRoleSchema, pruneSecurityAudit, securityEventsSchema } from "./security-audit.ts";
import { ensureHistoryExclusionChanges } from "./devices/history-import.ts";
import { deviceSchema, sharedManagementSchema } from "./devices/store.ts";
import { watchReceiptSchema } from "./devices/watch-inbox.ts";
import { androidAudioOwners, summaryExclusionSyncSchema } from "./devices/summary-exclusions.ts";
import { excludedDistillRoot, markDistillExclusions } from "./distill/segment-exclusion.ts";
import { runtimeSchema, runtimeBodySchema, expireSnapshots, eraseSnapshots, purgeSnapshotBodies, sanitizeStoredModelErrors } from "./runtime-log.ts";
import { initializeGeneralLanguage } from "./general-settings.ts";
import { currentOperation, OperationLog } from "./operation-log.ts";
import { operationSchema, pruneOperationLog } from "./operation-events.ts";
import { closeOperationOutbox, registerOperationOutbox } from "./operation-outbox.ts";
import { correctionKey, hasLineCorrection, lineEditApplies, lineEditMetadata, speakerCorrectionKey, speakerParts, splitLine, type LineConflict } from "./conversation-line-correction.ts";
import { participantAliasChange, participantAliasSchema, participantScope, pruneParticipantAliases, registerParticipantRoot } from "./conversation-participant-alias.ts";
import { conversationRelistenSchema } from "./conversation-relisten.ts";
import type { ParticipantSearchHit } from "./conversation-participant-alias.ts";

export type StoredRecord = RecordV1 & { t_received: string; body_expired?: true };
export interface IngestResult {
  accepted: number; duplicates: number; verified_duplicates?: number; summary_exclusions?: true;
  rejected: { index: number; errors: string[]; status?: number; conflict?: LineConflict }[];
}

/** Batch receipts still account for every position. A single failed sentence also has an HTTP/device status. */
export function ingestStatus(result: IngestResult, count: number): number {
  return count === 1 ? result.rejected[0]?.status ?? 200 : 200;
}

export { bigram, recordListCursor };

function configureHistory(db: DatabaseTypes.Database) {
  db.function("tacit_bigram", { deterministic: true }, text => {
    if (typeof text !== "string") throw new Error("Invalid search text");
    return bigram(text);
  });
  db.pragma("fullfsync=ON");
}

function setCipher(db: DatabaseTypes.Database, key: string): void {
  configureHistory(db);
  db.pragma("cipher='sqlcipher'");
  db.pragma("legacy=4");
  db.pragma(`key='${key.replaceAll("'", "''")}'`);
}

/**
 * Keep a rollback journal: an encrypted WAL could retain old pages of deleted content.
 * Windows cannot flush the removal of the journal, so after a power cut it may be back and undo the last commit.
 * SQLite flushes a truncated journal itself. Every connection that writes has to agree on this, because Windows
 * refuses to delete a journal that another connection holds open.
 */
const rollbackJournal = process.platform === "win32" ? "truncate" : "delete";

/** 打开已有库，不触发迁移。仅离线明文副本可显式传 null。 */
export function openExistingHistory(file: string, key: string | null, readonly: boolean, timeout?: number) {
  if (key !== null && !key) throw new Error("数据库密钥不能为空");
  const db = new Database(file, { readonly, fileMustExist: true, ...(timeout === undefined ? {} : { timeout }) });
  try {
    if (key !== null) setCipher(db, key);
    else configureHistory(db);
    if (!readonly && db.pragma("journal_mode", { simple: true }) === "delete") db.pragma(`journal_mode=${rollbackJournal}`);
    return db;
  } catch (error) { db.close(); throw error; }
}

export const openHistoryReadOnly = (file: string, key: string) => openExistingHistory(file, key, true);

export function operationOutboxKey(key: string) {
  return createHash("sha256").update("tacit.operation-outbox.v1\0").update(key).digest("hex");
}

/** A restored file retains its encryption while adopting the destination's key. */
export function rekeyHistory(file: string, source: string, target: string): void {
  if (source === target) return;
  const db = new Database(file, { fileMustExist: true });
  try {
    setCipher(db, source);
    db.pragma(`rekey='${target.replaceAll("'", "''")}'`);
  } finally { db.close(); }
}

export function verifyDbKey(file: string, key: string): boolean {
  let db: DatabaseTypes.Database | undefined;
  try {
    db = openHistoryReadOnly(file, key);
    db.pragma("user_version", { simple: true });
    return true;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

function validMigrationBackup(file: string, backup: string, key: string, version: number): boolean {
  let stat;
  try { stat = lstatSync(backup); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return false; throw e; }
  if (!stat.isFile()) throw new Error("迁移备份路径无效");
  if (stat.size !== lstatSync(file).size) return false;
  let db: DatabaseTypes.Database | undefined;
  try {
    db = new Database(backup, { readonly: true, fileMustExist: true });
    setCipher(db, key);
    return db.pragma("user_version", { simple: true }) === version
      && db.pragma("integrity_check", { simple: true }) === "ok";
  } catch { return false; }
  finally { db?.close(); }
}

/** 持有源库写锁并且尚未修改迁移页。临时文件可以在中断后安全重建。 */
function ensureMigrationBackup(file: string, key: string, version: number): void {
  const backup = `${file}.migration-v${version}.bak`, temp = `${backup}.tmp`;
  removeFile(temp, { force: true });
  if (validMigrationBackup(file, backup, key, version)) {
    if (process.platform !== "win32") chmodSync(backup, 0o600);
    return;
  }
  try {
    retryFileOperation(() => copyLockedHistory(file, temp));
    if (process.platform !== "win32") chmodSync(temp, 0o600);
    const fd = openSync(temp, process.platform === "win32" ? "r+" : "r");
    try { fullSync(fd); } finally { closeSync(fd); }
    replaceFile(temp, backup);
    syncDirectory(dirname(file));
  } finally { removeFile(temp, { force: true }); }
}

const fields = ["id", "schema", "device", "source", "source_ref", "kind", "t_start", "t_end", "context", "people", "title", "body", "media", "capture", "sensitivity", "redactions", "corrects", "t_received"] as const;
const previewColumns = ["t_start_ms", ...fields.filter(field => field !== "body")].map(field => `r.${field}`).join(",");
const jsonFields = new Set(["context", "people", "media", "capture"]);
type Row = { rowid: number; t_start_ms: number } & Record<string, unknown>;
export function decode(row: Row, body: boolean, received: false): RecordV1;
export function decode(row: Row, body?: boolean): StoredRecord;
export function decode(row: Row, body = true, received = true): RecordV1 {
  const result: Record<string, unknown> = {};
  for (const field of fields) {
    if ((!body && field === "body") || (!received && field === "t_received")) continue;
    const value = row[field];
    if (value === null && !["source_ref", "t_end", "corrects"].includes(field)) continue;
    result[field] = jsonFields.has(field) && typeof value === "string" ? JSON.parse(value) : value;
  }
  return result as unknown as StoredRecord;
}

function readStoredRecord(row: Row, body = true): StoredRecord {
  const record = decode(row, body);
  if (screenTextExpired(record)) record.body_expired = true;
  return record;
}

export class HubDB {
  readonly db: DatabaseTypes.Database;
  private readonly deletionPreviewKey = randomBytes(32);
  readonly frozen: boolean;
  private releaseHistoryAccess?: () => void;
  private snapshotTimer?: ReturnType<typeof setInterval>;
  private bodyPurgeTimer?: ReturnType<typeof setInterval>;
  private recordHashStmt?: DatabaseTypes.Statement;
  private recordRootStmt?: DatabaseTypes.Statement<[string], { id: string | null }>;
  private effectiveStmt?: DatabaseTypes.Statement<[string], Row>;
  private recordFtsMaintenance?: ReturnType<typeof startRecordFtsMaintenance>;
  private insertStoredStmt?: DatabaseTypes.Statement;
  private indexStoredStmt?: DatabaseTypes.Statement;
  private listWithBodyStmt?: DatabaseTypes.Statement<[string], Row>;
  private listPreviewStmt?: DatabaseTypes.Statement<[string], Row>;
  private recordByIdStmt?: DatabaseTypes.Statement<[string], Row>;
  private correctionsByTargetStmt?: DatabaseTypes.Statement<[string, string], Row>;
  private screenEndStmt?: DatabaseTypes.Statement<[string, number], { ms: number }>;
  private hasCutSchema = true;
  private readonly visualFrameDirectory?: string;
  readonly mediaVault?: MediaVault;
  private readonly screenTextClock: () => number;
  constructor(file: string, key: string, { frozen = false, screenTextClock = Date.now, ...options }: {
    fileMustExist?: boolean; frozen?: boolean; screenTextClock?: () => number;
  } = {}) {
    this.screenTextClock = screenTextClock;
    if (!key) throw new Error("数据库密钥不能为空");
    const libraryDir = !frozen && basename(file).toLowerCase() === "history.db" ? dirname(file) : undefined;
    if (libraryDir) {
      this.visualFrameDirectory = join(libraryDir, "visual-frames");
      recoverHistoryRestore(libraryDir);
      this.releaseHistoryAccess = acquireHistoryAccess(libraryDir);
    }
    try { this.db = new Database(file, options); }
    catch (error) { this.releaseHistoryAccess?.(); throw error; }
    this.frozen = frozen;
    let migrating = false;
    try {
      if (process.platform !== "win32" && !frozen && file !== ":memory:") chmodSync(file, 0o600);
      setCipher(this.db, key);
      this.db.pragma("busy_timeout=5000");
      const version = this.db.pragma("user_version", { simple: true }) as number;
      if (version > 19) throw new Error("数据库版本比当前 hub 新");
      if (frozen) {
        if (version !== 19 || this.db.pragma("journal_mode", { simple: true }) !== "delete") {
          throw new Error("snapshot_schema_unsupported");
        }
        this.db.pragma(`journal_mode=${rollbackJournal}`);
        this.db.pragma("secure_delete=ON");
        this.hasCutSchema = !!this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_keys'").get();
        return;
      }
      if (version === 0) this.db.pragma("auto_vacuum=INCREMENTAL");
      this.db.pragma("secure_delete=ON");
      this.db.pragma(`journal_mode=${rollbackJournal}`);
      // 必须先拿写锁再读取版本，等待另一进程迁移完成后才能决定迁移步骤。
      this.db.transaction(() => {
        const version = this.db.pragma("user_version", { simple: true }) as number;
        if (version > 19) throw new Error("数据库版本比当前 hub 新");
        // Tables, triggers and indexes added after v19 kept its number. A library from before segment cuts is upgraded too.
        migrating = version < 19 || !this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_keys'").get();
        if (version > 0 && migrating && file !== ":memory:") ensureMigrationBackup(file, key, version);
        if (version === 0) {
          this.db.exec(`
            CREATE TABLE records (
              id TEXT NOT NULL UNIQUE, schema INTEGER NOT NULL, device TEXT NOT NULL,
              source TEXT NOT NULL, source_ref TEXT, kind TEXT NOT NULL,
              t_start TEXT NOT NULL, t_end TEXT, context TEXT, people TEXT,
              title TEXT NOT NULL, body TEXT NOT NULL, media TEXT, capture TEXT NOT NULL,
              sensitivity TEXT NOT NULL, redactions INTEGER NOT NULL, corrects TEXT,
              t_received TEXT NOT NULL, t_start_ms INTEGER NOT NULL,
              UNIQUE(source, source_ref)
            );
            CREATE INDEX records_time ON records(t_start_ms DESC, id DESC);
            CREATE INDEX records_corrects ON records(corrects);
            CREATE TABLE tombstones (
              id TEXT PRIMARY KEY, source TEXT NOT NULL, source_ref TEXT,
              content_hash TEXT NOT NULL, deleted_at TEXT NOT NULL,
              UNIQUE(source, source_ref)
            );
            ${recordFtsSchema}
          `);
          this.db.exec(distillSchema);
        }
        if (version === 1) this.db.exec(distillSchema);
        this.db.exec(projectDecisionReviewsSchema);
        new DistillStore(this).ensureFrameRecords();
        if (version < 3) {
          this.db.exec(`CREATE TABLE agent_reads(
            id TEXT PRIMARY KEY, at TEXT, tool TEXT, kind TEXT, args TEXT,
            result_ids TEXT, bytes INTEGER, ok INTEGER
          );
          CREATE INDEX agent_reads_time ON agent_reads(at DESC,id DESC);
          CREATE INDEX agent_reads_tool_time ON agent_reads(tool,at DESC,id DESC);
          PRAGMA user_version=3;`);
        }
        if (version < 4) {
          this.db.exec(`ALTER TABLE threads ADD COLUMN domain TEXT CHECK(domain IN ('work','life'));
            ALTER TABLE threads ADD COLUMN project_hint TEXT;
            UPDATE threads SET project_hint=project_id;
            PRAGMA user_version=4;`);
        }
        if (version < 5) this.db.exec(audioSchema);
        if (version < 6) this.db.exec(requestsSchema);
        if (version < 7) this.db.exec(conversationSchema);
        if (version < 8) this.db.exec(lineSchema);
        this.db.exec(conversationPointSourcesSchema);
        this.db.exec(conversationVersionsSchema);
        this.db.exec(conversationNameSpellingsSchema);
        this.db.exec(localAudioCaptureSchema);
        if (version < 9) {
          const columns = this.db.pragma("table_info(llm_usage)") as { name: string }[];
          if (!columns.some(c => c.name === "task")) this.db.exec(usageTaskSchema);
          this.db.pragma("user_version=9");
        }
        if (version < 10) {
          const columns = this.db.pragma("table_info(speakers)") as { name: string }[];
          if (!columns.some(c => c.name === "mic")) this.db.exec("ALTER TABLE speakers ADD COLUMN mic INTEGER NOT NULL DEFAULT 0;");
          this.db.exec("UPDATE speakers SET mic=1 WHERE id IN (SELECT speaker_id FROM voice_embeddings WHERE track='mic');");
          this.db.pragma("user_version=10");
        }
        if (version < 11) this.db.exec(runtimeSchema);
        if (version < 12) this.db.exec(regenDaysRequestsSchema);
        if (version < 13) this.db.exec(deviceSchema);
        if (version < 14) this.db.exec(relaySchema);
        if (version < 15) this.db.exec(projectionSchema);
        if (version < 16) this.db.exec(deviceRoleSchema);
        if (version < 17) {
          this.db.exec(`ALTER TABLE devices ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE devices ADD COLUMN bootstrap_agent_id TEXT;
            PRAGMA user_version=17;`);
        }
        if (version < 18) this.db.exec(securityEventsSchema);
        this.db.exec(sharedManagementSchema);
        ensureHistoryExclusionChanges(this.db);
        if (version < 19) this.db.pragma("user_version=19");
        this.db.exec(summaryExclusionSyncSchema);
        this.db.exec(sessionDeletionSchema);
        this.db.exec(participantAliasSchema);
        this.db.exec(watchReceiptSchema);
        this.db.exec(conversationRelistenSchema);
        this.db.exec(cutSchema);
        ensureTimelineCorrectionProjections(this.db);
        ensureDraftCorrectionProjections(this.db);
        this.db.exec(recordSearchIndexes);
        this.db.exec(audioDurationIndex);
        // Frequent device and "now" reads need only current user corrections and the last relevant model call.
        this.db.exec(`CREATE INDEX IF NOT EXISTS facts_live_user ON facts(id) WHERE origin='user' AND invalid_at IS NULL;
          CREATE INDEX IF NOT EXISTS llm_usage_last_digest ON llm_usage(julianday(at) DESC,id DESC)
            WHERE task IN ('assign','thread_digest','thread_brief')`);
        // Daily limits use the date prefix, while status reads the last result in write order.
        // Checking tier in that index avoids fetching unrelated rows as SQLite walks the results.
        this.db.exec(`CREATE INDEX IF NOT EXISTS llm_usage_at ON llm_usage(at);
          CREATE INDEX IF NOT EXISTS llm_usage_outcome ON llm_usage(ok,id,tier)`);
        this.db.exec(screenTextRetentionIndex);
        // Every model and project read expires snapshots. Keep already cleared rows off that path.
        this.db.exec(runtimeBodySchema);
        this.db.exec(`CREATE INDEX IF NOT EXISTS runtime_calls_expiry ON runtime_calls(at_ms)
          WHERE content_state='available' OR error IS NOT NULL`);
        this.db.exec(`CREATE INDEX IF NOT EXISTS records_span_end ON records(julianday(t_end),t_start_ms,id)
          WHERE t_end IS NOT NULL AND source != 'manual.correction'`);
        // JSON-only migration. Keep the schema version so older readers can still open the database.
        initializeGeneralLanguage(this, version > 0);
        this.db.exec(operationSchema);
        ensureRecordCatalog(this.db);
        this.db.exec(mediaSchema);
        ensureQuoteMarks(this.db);
        ensureSavedPassages(this.db);
        ensureBackupRevocations(this.db);
        ensureChatAliasState(this.db);
        if (!this.db.prepare("SELECT 1 FROM wechat_chat_link_runs WHERE name='forwarded-chat-links'").get()) {
          learnForwardedChatLinks(this);
          this.db.prepare("INSERT INTO wechat_chat_link_runs VALUES('forwarded-chat-links',?)").run(new Date().toISOString());
        }
        ensureSummarySearch(this.db);
        ensureAgentAuditSchema(this);
        this.withdrawLegacyNestedCorrections();
      }).immediate();
      if (libraryDir) {
        const { namespace } = this.db.prepare<[], { namespace: Buffer }>("SELECT namespace FROM media_library WHERE id=1").get()!;
        this.mediaVault = new MediaVault(libraryDir, key, namespace);
      }
      if (migrating) receiptWritten(this.db);
      this.recordHashStmt = this.db.prepare("UPDATE record_ingest_seq SET text_hash=? WHERE record_id=?");
      migrating = false;
      const backups = file === ":memory:" ? [] : readdirSync(dirname(file)).filter(name =>
        name.startsWith(`${basename(file)}.migration-v`) && /^(?:[1-9]|1[0-9])\.bak$/.test(name.slice(`${basename(file)}.migration-v`.length)));
      if (backups.length) {
        if (this.db.pragma("integrity_check", { simple: true }) !== "ok") throw new Error("迁移后完整性检查失败，已保留备份");
        for (const backup of backups) {
          const path = join(dirname(file), backup);
          try {
            if (!lstatSync(path).isFile()) throw new Error("迁移备份路径无效");
            unlinkFile(path);
          } catch (e) {
            // 另一个进程可能已通过完整性检查并清理了同一份备份。
            if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
          }
        }
      }
      registerAgentAudit(this, key);
      const spool = file === ":memory:" ? file : file + ".operations-pending";
      const spoolKey = operationOutboxKey(key);
      registerOperationOutbox(this, spool, () => {
        const db = new Database(spool);
        try {
          if (process.platform !== "win32" && spool !== ":memory:") chmodSync(spool, 0o600);
          setCipher(db, spoolKey);
          return db;
        } catch (error) { db.close(); throw error; }
      });
      sanitizeStoredModelErrors(this);
      expireSnapshots(this);
      pruneOperationLog(this.db);
      pruneSecurityAudit(this.db);
      this.snapshotTimer = setInterval(() => {
        try { expireSnapshots(this); pruneOperationLog(this.db); pruneSecurityAudit(this.db); } catch { console.error(JSON.stringify({ location: "runtime.expire", category: "storage" })); }
      }, 30 * 60_000);
      this.snapshotTimer.unref();
      // Dead snapshot bodies left by deletions and expiry go a small batch at a time, never waiting for the lock.
      this.bodyPurgeTimer = setInterval(() => {
        try { for (let i = 0; i < 8 && purgeSnapshotBodies(this); i++); } catch { console.error(JSON.stringify({ location: "runtime.purge", category: "storage" })); }
      }, 5_000);
      this.bodyPurgeTimer.unref();
      this.recordFtsMaintenance = startRecordFtsMaintenance(this);
    } catch (e) {
      this.db.close();
      this.releaseHistoryAccess?.();
      if (migrating) throw Object.assign(new Error("数据库迁移失败，已保留可用的备份", { cause: e }), { code: "db_migration_failed" });
      throw e;
    }
  }
  close(): void {
    clearInterval(this.snapshotTimer);
    clearInterval(this.bodyPurgeTimer);
    this.recordFtsMaintenance?.close();
    try {
      if (this.db.open) { stopAgentAudit(this); closeOperationOutbox(this); this.db.close(); }
    } finally {
      this.releaseHistoryAccess?.();
      this.releaseHistoryAccess = undefined;
    }
  }

  /** Older v19 writers withdrew only the immediate target's derived text. */
  private withdrawLegacyNestedCorrections() {
    const store = new DistillStore(this);
    if (store.getState<boolean>("nested_correction_withdrawal")) return;
    const roots = this.db.prepare<[], { id: string }>(`
      SELECT DISTINCT parent.corrects AS id FROM records parent
      JOIN records root ON root.id=parent.corrects AND root.source<>'manual.correction'
      WHERE parent.source='manual.correction' AND EXISTS (
        SELECT 1 FROM records child INDEXED BY records_corrects
        WHERE child.corrects=parent.id AND child.source='manual.correction'
      )`).all();
    if (roots.length) projectionWithdrawal(this.db, () => {
      for (const { id } of roots) store.correctRecord(id);
    });
    store.setState("nested_correction_withdrawal", true);
  }

  checkRecordSearchIndex(): void { checkRecordFts(this); }
  rebuildRecordSearchIndex(): void { rebuildRecordFts(this); this.recordFtsMaintenance?.markActivity(true); }
  startScreenTextRetention(): () => void {
    return startScreenTextRetention(this, () => this.recordFtsMaintenance?.markActivity(true));
  }

  ingest(records: unknown[], device?: string, platform = "android", options: {
    crossDeviceCorrections?: boolean; verifyAudioDuplicate?: boolean; publicLineCorrections?: boolean; fromRelay?: boolean;
    importedScreenDigest?: Buffer; cutImport?: "file" | "history"; trustedMedia?: boolean;
  } = {}): IngestResult {
    return receiptTransaction(this.db, () => {
      const result: IngestResult = { accepted: 0, duplicates: 0, rejected: [] };
      // Fold the presence bit into the existing lookup. No per-record query or
      // process-local negative cache that could outlive a commit on another connection.
      const exists = this.db.prepare(`SELECT 1 FROM records WHERE id=? OR (source=? AND source_ref=?)
        UNION ALL SELECT 1 FROM tombstones WHERE id=? OR (source=? AND source_ref=?)
        ${this.hasCutSchema ? "UNION ALL SELECT 2 FROM cut_keys" : ""} LIMIT 1`).pluck();
      const deletedTarget = this.db.prepare("SELECT 1 FROM tombstones WHERE id=?");
      let filterSession: ReturnType<typeof sessionReplayFilter> | undefined;
      const screenNow = this.screenTextClock();
      const matchingAudio = options.verifyAudioDuplicate && this.db.prepare(`SELECT 1 FROM records
        WHERE id=? AND device=? AND source=? AND source_ref=? AND t_start=? AND t_end IS ? AND body=? AND sensitivity=?`);
      if (matchingAudio) result.verified_duplicates = 0;
      const excluded = new Set<string>();
      const android = device !== undefined && platform === "android";
      // Authoring a correction never grants ownership of another device's original.
      const owner = this.db.prepare(`SELECT 1 FROM records r WHERE r.id=? AND
        EXISTS (SELECT 1 FROM records root WHERE root.id=(${recordRoot("r")}) AND root.device=?)`);
      const correction = this.db.prepare(`
        INSERT INTO device_changes(device,kind,record_id,created_at)
        SELECT DISTINCT r.device,'correction',?,? FROM records r JOIN devices d ON d.id=r.device WHERE r.id IN (?,?)
      `);
      let transcripts = 0;
      // 补写到往日的那些天：当天的草稿有自己的下推节奏，往日的要单独推。
      const lateDays = new Set<string>(), today = localDateString(Date.now());
      const importDays = new Set<string>();
      // A WeChat message is compared with the other path as part of its run of WeChat messages in the batch: order and
      // the other messages tell a misread copy from a different message. Only messages that passed every check below
      // take part. Any other record first stores the run before it, so it can refer to or collide with those messages.
      const weChat: StoredRecord[] = [], weChatKeys = new Set<string>(), shownChats = windowChatNames(records);
      const admit = (record: StoredRecord, carriedExclusion: boolean) => {
        let digest: Buffer | null | undefined;
        if (SCREEN_SOURCES.has(record.source)) {
          if (screenTextExpired(record)) {
            digest = options.importedScreenDigest ?? null;
          } else if (record.body !== "") {
            const startMs = Date.parse(record.t_start);
            const endMs = record.t_end ? (this.screenEndStmt ??= this.db.prepare<[string, number], { ms: number }>(
              "SELECT COALESCE(round(unixepoch(?,'subsec')*1000),?) AS ms",
            )).get(record.t_end, startMs)!.ms : startMs;
            if (endMs < screenNow - screenTextRetentionMs) {
              digest = recordTextHash(record.title, record.body);
              record = { ...record, body: "", context: { ...record.context,
                extra: { ...record.context?.extra, body_expired_at: new Date(screenNow).toISOString() } } };
            }
          }
        }
        this.insertStoredRecord(record, digest);
        registerParticipantRoot(this, record, android, device !== undefined && platform === "watch");
        if (carriedExclusion && record.source === "android.audio") excluded.add(record.id);
        if (record.source === "manual.correction" && record.corrects) {
          const root = this.rootId(record.id);
          correction.run(record.id, record.t_received, record.corrects, root);
          if (root) this.withdrawChangedConversationRelisten(root, record.id);
          projectionWithdrawal(this.db, () => new DistillStore(this).correctRecord(record.id, true));
        }
        if (AUDIO_SOURCES.has(record.source)) transcripts++;
        if (record.source === "manual.note") {
          const date = localDateString(Date.parse(record.t_start));
          if (date < today) lateDays.add(date);
        }
        if (isForwardImport(record) && record.sensitivity !== "private") {
          const date = localDateString(Date.parse(record.t_start));
          if (localDayStart(date) !== null) importDays.add(date);
        }
        result.accepted++;
      };
      const storeWeChat = () => {
        if (!weChat.length) return;
        const copies = weChatCopies(this, weChat, shownChats);
        for (const record of weChat) {
          if (copies.has(record.id)) result.duplicates++;
          else admit(record, false);
        }
        weChat.length = 0;
        weChatKeys.clear();
      };
      records.forEach((raw, i) => {
        if (!raw || typeof raw !== "object" || !isWeChatSource((raw as RecordV1).source)) storeWeChat();
        const lineEdit = hasLineCorrection(raw);
        const reject = (status: 400 | 403, errors: string[]) =>
          result.rejected.push({ index: i, errors, ...(lineEdit ? { status } : {}) });
        let carriedExclusion = false;
        if (android && raw && typeof raw === "object" && Object.hasOwn(raw, "distill_excluded")) {
          const { distill_excluded, ...wire } = raw as Record<string, unknown>;
          result.summary_exclusions = true;
          if (distill_excluded !== true) {
            reject(400, ["/distill_excluded 无效"]); return;
          }
          raw = wire;
          carriedExclusion = true;
        }
        const validation = validateRecord(raw);
        if (!validation.ok) { reject(400, validation.errors); return; }
        const r = raw as RecordV1;
        if (r.source === MEDIA_SOURCE && (!options.trustedMedia || device !== undefined)) {
          reject(403, ["请通过导入入口保存媒体"]); return;
        }
        const metadata = lineEdit ? lineEditMetadata(r) : null;
        const invalidLine = () => reject(400, [`/context/extra/${metadata?.kind === "speaker" ? speakerCorrectionKey : correctionKey} 无效`]);
        if (lineEdit && (!metadata || r.source !== "manual.correction" || !r.corrects || r.source_ref != null)) {
          invalidLine(); return;
        }
        if (device !== undefined) {
          const errors = [];
          if (r.device !== device) errors.push("/device 必须与配对设备一致");
          if (r.source === "manual.correction") {
            if (!options.crossDeviceCorrections && (!r.corrects || !owner.get(r.corrects, device)) &&
                (!metadata || r.corrects && this.stored(r.corrects))) errors.push("/corrects 必须指向本设备的记录");
          } else if (r.source !== "manual.note" && !deviceAllowsSource(platform, r.source)) {
            errors.push("/source 不支持此设备来源");
          }
          if (errors.length) { reject(403, errors); return; }
        }
        // schema 不表达来源特有的约束，按契约在入库边界补充校验。
        if (requiresSourceRef(r.source, r.context) && !r.source_ref) {
          reject(400, ["/source_ref 重读外部存储的来源必须提供稳定键"]); return;
        }
        if (r.source === "manual.correction" && r.source_ref?.startsWith("history-private:")) {
          reject(400, ["/source_ref 为本机私密核对保留"]); return;
        }
        if (r.source === "manual.correction" && !r.corrects) {
          reject(400, ["/corrects 修正记录必须指向原记录"]); return;
        }
        if (!Number.isFinite(Date.parse(r.t_start))) {
          reject(400, ["/t_start 无法转换为可排序的时间"]); return;
        }
        if (carriedExclusion) {
          const root = r.corrects && this.rootId(r.corrects);
          const supported = r.source === "android.audio" && !r.corrects && r.sensitivity !== "private" ||
            r.source === "manual.correction" && root && this.stored(root)?.source === "android.audio" &&
              (excluded.has(root) || excludedDistillRoot(this, root));
          if (!supported) { reject(400, ["/distill_excluded 需要已退出整理的录音原文"]); return; }
        }
        const found = exists.get(r.id, r.source, r.source_ref ?? null, r.id, r.source, r.source_ref ?? null);
        const restart = found === 1 && !options.cutImport && !!r.source_ref && AGENT_SESSION_SOURCES.has(r.source)
          && typeof r.context?.extra?.session_turn_ms === "string" && !deletedTarget.get(r.id) && !this.stored(r.id);
        if (found === 1 && !restart) {
          if (carriedExclusion && r.source === "android.audio") {
            const existing = this.stored(r.id);
            if (existing) {
              const copy = redactRecord(r);
              if (sameRecording(existing, copy) && androidAudioOwners(this.db, device!).includes(existing.device)) {
                excluded.add(r.id);
              }
            }
          }
          result.duplicates++;
          if (matchingAudio && (r.source === "mac.audio" || r.source === "windows.audio") && r.source_ref) {
            const stored = redactRecord(r);
            if (matchingAudio.get(r.id, r.device, r.source, r.source_ref, r.t_start, r.t_end ?? null, stored.body, stored.sensitivity)) {
              result.verified_duplicates!++;
            }
          }
          return;
        }
        // 原记录已经删掉：晚到的修正按重复处理，删掉的内容不借修正回来（逐行修正另由版本核对回冲突）。
        if (r.source === "manual.correction" && r.corrects && !lineEdit && deletedTarget.get(r.corrects)) {
          result.duplicates++;
          return;
        }
        if (device !== undefined && AUDIO_SOURCES.has(r.source) && r.source_ref) {
          try { new AudioStore(this).assertDeviceConversation(r.source_ref, device); }
          catch (error) {
            if (!(error instanceof InputError)) throw error;
            reject(403, [`/source_ref ${error.message}`]);
            return;
          }
        }
        const now = new Date().toISOString();
        let record: StoredRecord;
        if (metadata) {
          const root = this.stored(r.corrects!);
          if (root && (!AUDIO_SOURCES.has(root.source) || root.corrects)) {
            invalidLine(); return;
          }
          if (root && android && (root.source !== "android.audio" || root.capture.method !== "asr")) {
            reject(403, ["/corrects 只能修正本机录音转写"]); return;
          }
          const current = root && this.effective(root.id);
          if (options.publicLineCorrections && (current?.sensitivity === "private" || r.sensitivity === "private")) {
            reject(403, ["/corrects 不能在此连接修正私密记录"]); return;
          }
          const rawLine = current?.body.split("\n")[metadata.line_index];
          const currentText = rawLine === undefined ? null : splitLine(rawLine).text;
          const currentSpeaker = rawLine === undefined ? undefined : speakerParts(rawLine)?.label;
          if (!current || current.id !== metadata.expected_revision_id || currentText !== metadata.original_text ||
              metadata.kind === "speaker" && currentSpeaker !== undefined && currentSpeaker !== metadata.original_speaker) {
            result.rejected.push({ index: i, status: 409, errors: ["/corrects 转写版本已更新"],
              conflict: { current_revision_id: current?.id ?? null, current_text: options.fromRelay ? null : currentText } });
            return;
          }
          const before = redactString(current.body).text;
          if (!lineEditApplies(current, metadata, r.body) && !lineEditApplies(current, metadata, r.body, before, android)) {
            invalidLine(); return;
          }
          const t_start = new Date(Math.max(Date.parse(r.t_start), Date.parse(current.t_start) + 1)).toISOString();
          record = { ...redactRecord({ ...r, t_start, title: current.title,
            sensitivity: current.sensitivity === "private" ? "private" : r.sensitivity }), t_received: now };
          if (!lineEditApplies(current, metadata, record.body, before, android)) { invalidLine(); return; }
        } else {
          record = { ...redactRecord(r), t_received: now };
        }
        if (record.source_ref && AGENT_SESSION_SOURCES.has(record.source)) {
          const kept = (filterSession ??= sessionReplayFilter(this))(record, restart);
          if (kept !== record && options.cutImport) {
            // A historical correction can contain the entire unfiltered body.
            // Never attach that chain to a different, partial original.
            result.rejected.push({ index: i, status: 409, errors: ["needs_review"] });
            return;
          }
          if (!kept) { result.duplicates++; return; }
          if (restart && exists.get(kept.id, kept.source, kept.source_ref, kept.id, kept.source, kept.source_ref) === 1) {
            result.duplicates++; return;
          }
          record = kept;
        }
        if (found === 2 && (AUDIO_SOURCES.has(record.source) || record.source === "manual.correction" && record.source_ref)) {
          const decision = replayDecision(this,record,options.cutImport ?? "upload");
          if (decision === "duplicate") { result.duplicates++; return; }
          if (decision !== "accept") {
            result.rejected.push({index:i,errors:[decision],status:409});
            return;
          }
        }
        if (isWeChatSource(record.source)) {
          // Stored after the batch is compared; a repeat inside the batch is a duplicate as it would be once stored.
          const keys = [record.id, ...record.source_ref ? [`${record.source}\u0000${record.source_ref}`] : []];
          if (keys.some(key => weChatKeys.has(key))) { result.duplicates++; return; }
          for (const key of keys) weChatKeys.add(key);
          weChat.push(record);
          return;
        }
        admit(record, carriedExclusion);
      });
      storeWeChat();
      if (importDays.size) {
        // The message can predate the normal organizer's starting point.
        const enqueue = this.db.prepare("INSERT OR IGNORE INTO history_import_days VALUES(?)");
        for (const date of importDays) enqueue.run(date);
      }
      if (excluded.size) projectionWithdrawal(this.db, () => markDistillExclusions(new DistillStore(this), excluded, Date.now()));
      const operation = currentOperation(this.db);
      if (transcripts && operation) {
        new OperationLog(this).start("audio.transcript.ingest", {audio_records:transcripts}, {parent:operation}).finish("succeeded");
      }
      if (result.accepted && this.db.prepare("SELECT 1 FROM devices WHERE role IN ('view','admin') LIMIT 1").get()) {
        scheduleProjectionDraft(this.db, Date.now());
        for (const date of lateDays) touchProjectionDay(this.db, date);
      }
      if (result.accepted) receiptWritten(this.db);
      return result;
    });
  }

  private insertStoredRecord(record: StoredRecord, digest: Buffer | null = recordTextHash(record.title, record.body)) {
    const insert = this.insertStoredStmt ??= this.db.prepare(`INSERT INTO records (${fields.map(f => `"${f}"`).join(",")},t_start_ms)
      VALUES (${[...fields, "t_start_ms"].map(() => "?").join(",")})`);
    const values = fields.map(field => {
      const value = record[field];
      return value === undefined ? null : jsonFields.has(field) ? JSON.stringify(value) : value;
    });
    const { lastInsertRowid } = insert.run(...values, Date.parse(record.t_start));
    if (!this.recordHashStmt && this.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='record_ingest_seq'").get()) {
      this.recordHashStmt = this.db.prepare("UPDATE record_ingest_seq SET text_hash=? WHERE record_id=?");
    }
    this.recordHashStmt?.run(digest, record.id);
    (this.indexStoredStmt ??= this.db.prepare(insertRecordFts))
      .run(lastInsertRowid, bigram(record.title), bigram(record.body));
    this.recordFtsMaintenance?.markActivity(true);
  }

  /** The source text already passed ingest and redaction. Preserve every stored character. */
  withdrawHistoryPrivacy(root: string, current: StoredRecord) {
    const now = new Date();
    const at = new Date(Math.max(now.getTime(), Date.parse(current.t_start) + 1)).toISOString();
    const id = ulid();
    this.insertStoredRecord({
      id, schema: 1, device: current.device, source: "manual.correction", kind: "event",
      source_ref: `history-private:${current.id}:${id}`, t_start: at, title: current.title, body: current.body,
      corrects: root, capture: { method: "manual" }, sensitivity: "private", redactions: current.redactions ?? 0,
      t_received: now.toISOString(),
    });
    projectionWithdrawal(this.db, () => new DistillStore(this).correctRecord(root));
    receiptWritten(this.db);
  }

  private withdrawChangedConversationRelisten(root: string, revision: string) {
    if (this.frozen) return;
    // A delayed retry can acknowledge an earlier batch without restoring its text.
    this.db.prepare(`UPDATE conversation_relisten SET lines=NULL WHERE record_id=? AND lines IS NOT NULL
      AND EXISTS (SELECT 1 FROM records original JOIN records edit ON edit.id=?
        WHERE original.id=conversation_relisten.record_id AND original.body<>edit.body
          AND edit.id=${newestCorrection("original.id")})`).run(root, revision);
  }

  list(params: URLSearchParams, options: RecordListOptions = {}): { records: (Partial<StoredRecord> & { participant_match?: ParticipantSearchHit })[]; next_cursor: string | null } {
    this.recordFtsMaintenance?.markActivity();
    return this.db.transaction(() => {
      const { keys, hasMore, aliasHits } = selectRecordPage(this, params, options);
      const body = params.get("body") === "1";
      const statement = body ? "listWithBodyStmt" : "listPreviewStmt";
      const records = keys.length ? (this[statement] ??= this.db.prepare<[string], Row>(`
        SELECT r.rowid,${body ? "r.*" : previewColumns} FROM json_each(?) page
        CROSS JOIN records r ON r.rowid=page.value ORDER BY page.key
      `)).all(JSON.stringify(keys.map(key => key.rowid))).map(row => {
        const hit = aliasHits.get(Number(row.rowid));
        return { ...readStoredRecord(row, body), ...(hit ? { participant_match: hit } : {}) };
      }) : [];
      const last = keys.at(-1);
      return {
        records,
        next_cursor: hasMore && last ? recordListCursor(last.t_start_ms, last.id, options.prioritizeContent ? last.tier : undefined) : null,
      };
    })();
  }

  stored(id: string): StoredRecord | null {
    const row = (this.recordByIdStmt ??= this.db.prepare<[string], Row>("SELECT rowid,* FROM records WHERE id=?")).get(id);
    return row ? readStoredRecord(row) : null;
  }

  get(id: string): (StoredRecord & { corrections: StoredRecord[] }) | null {
    const record = this.stored(id);
    if (!record) return null;
    const corrections = (this.correctionsByTargetStmt ??= this.db.prepare<[string, string], Row>(`
      ${correctionFamily("?")}
      SELECT r.rowid,r.* FROM family f CROSS JOIN records r ON r.id=f.id WHERE r.id<>?
      ORDER BY f.t_start_ms,f.id`)).all(id,id).map(r => readStoredRecord(r));
    return { ...record, corrections };
  }

  rootId(id: string): string | null {
    return (this.recordRootStmt ??= this.db.prepare<[string], { id: string | null }>(`
      SELECT ${recordRoot("r")} AS id FROM records r WHERE r.id=?`)).get(id)?.id ?? null;
  }

  hasPrivateLineage(id: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM records r WHERE r.id=? AND ${privateLineage("r.id")}`).get(id);
  }

  /** Keep the root's activity context and the immutable version that supplied the text. */
  effective(id: string): StoredRecord | null {
    const row = (this.effectiveStmt ??= this.db.prepare<[string], Row>(`
      SELECT v.rowid,v.*,root.context AS root_context,root.people AS root_people,root.media AS root_media,
        root.sensitivity='private' OR (v.source='manual.correction' AND ${privateLineage("v.id")}) AS inherited_private
      FROM records r JOIN records root ON root.id=(${recordRoot("r")})
      JOIN records v ON v.id=COALESCE(${newestCorrection("root.id")},root.id)
      WHERE r.id=?`)).get(id);
    return row ? readStoredRecord({ ...row, context: row.root_context, people: row.people ?? row.root_people, media: row.media ?? row.root_media,
      sensitivity: row.inherited_private ? "private" : row.sensitivity }) : null;
  }

  deviceChanges(device: string, cursor: number, includeExclusions = false, includeAliases = false) {
    const pageSize = 200;
    const rows = this.db.prepare<[string, number, number, number, number], Row & {
      seq: number; change_kind: "delete" | "correction" | "summary_exclusion" | "participant_alias"; record_id: string; change_source: string; change_ref: string | null;
    }>(`
      SELECT r.*, c.seq, c.kind AS change_kind, c.record_id, c.source AS change_source, c.source_ref AS change_ref
      FROM device_changes c LEFT JOIN records r ON c.kind='correction' AND r.id=c.record_id AND ${publicRecord}
      WHERE c.device=? AND c.seq>? AND (? OR c.kind<>'summary_exclusion')
        AND (? OR c.kind<>'participant_alias') ORDER BY c.seq LIMIT ?
    `).all(device, cursor, Number(includeExclusions), Number(includeAliases), pageSize + 1);
    const more = rows.length > pageSize;
    if (more) rows.pop();
    type Change =
      | { seq: number; kind: "delete"; id: string; source: string; source_ref: string | null }
      | { seq: number; kind: "summary_exclusion"; id: string }
      | { seq: number; kind: "correction"; record: RecordV1 }
      | ({ seq: number; kind: "participant_alias" } & NonNullable<ReturnType<typeof participantAliasChange>>);
    const owners = new Set(includeAliases ? androidAudioOwners(this.db, device) : []);
    const changes = rows.flatMap<Change>(row => {
      if (row.change_kind === "delete") {
        return [{ seq: row.seq, kind: row.change_kind, id: row.record_id, source: row.change_source, source_ref: row.change_ref }];
      }
      if (row.change_kind === "summary_exclusion") return [{ seq: row.seq, kind: row.change_kind, id: row.record_id }];
      if (row.change_kind === "participant_alias") {
        const alias = participantAliasChange(this, row.record_id, owners);
        return alias ? [{ seq: row.seq, kind: "participant_alias", ...alias }] : [];
      }
      if (!row.id) return [];
      return [{ seq: row.seq, kind: row.change_kind, record: decode(row, true, false) }];
    });
    return { changes, cursor: rows.at(-1)?.seq ?? cursor, more };
  }

  /** Compare under the same write transaction as the mutation, including HTTP requests. */
  withRecordVersion<T>(id: unknown, expected: unknown, change: (current: StoredRecord | null) => T): T {
    if (expected === undefined) return change(null);
    if (typeof id !== "string" || typeof expected !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(expected))
      throw new InputError("记录版本无效");
    return this.db.transaction(() => {
      const current = this.effective(id);
      if (!current || current.id !== expected) throw new WireError(409, "记录已更新，请重新查看后再确认");
      return change(current);
    })();
  }

  delete(id: string): boolean { return this.deleteMany([id]) > 0; }

  private recentDeletion(minutes: unknown, end: number) {
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
      throw new InputError("minutes 必须是 1–1440 的整数");
    }
    const start = end - minutes * 60_000;
    const from = new Date(start).toISOString(), to = new Date(end).toISOString();
    const roots = this.db.prepare<[number, number, string, number], { id: string }>(`
      SELECT id FROM records WHERE source != 'manual.correction' AND t_start_ms BETWEEN ? AND ?
      UNION ALL
      SELECT id FROM records WHERE source != 'manual.correction' AND t_end IS NOT NULL
        AND julianday(t_end) > julianday(?) AND t_start_ms < ?`).all(start, end, from, start).map(row => row.id);
    const affected = this.db.prepare<[string, null, null, null], { id: string }>(
      `${deletionTargets} SELECT id FROM targets ORDER BY id`).all(JSON.stringify(roots), null, null, null);
    const signature = createHmac("sha256", this.deletionPreviewKey).update(from).update(to);
    for (const { id } of affected) signature.update(id);
    // A watch transfer may not have a record id yet. Show it in the same
    // preview and invalidate the selection if it arrives or finishes later.
    const pending = this.db.prepare<[number, number], { ticket: string }>(`
      SELECT ticket FROM watch_receipts WHERE state='pending' AND start_ms<=? AND end_ms>? ORDER BY ticket
    `).all(end, start);
    for (const { ticket } of pending) signature.update("watch/").update(ticket);
    return { roots, preview: { minutes, from, to, count: affected.length + pending.length, selection: signature.digest("hex") } };
  }

  previewRecentDeletion(minutes: unknown, now = Date.now()) {
    return this.db.transaction(() => this.recentDeletion(minutes, now).preview)();
  }

  forgetRecent(request: { minutes?: unknown; to?: unknown; selection?: unknown }, now = Date.now(),
               remove: (ids: string[]) => number = ids => this.deleteMany(ids)) {
    const { minutes, to, selection } = request;
    const end = typeof to === "string" ? Date.parse(to) : NaN;
    if (!Number.isFinite(end) || end < 0 || end > now || typeof selection !== "string" || !/^[0-9a-f]{64}$/.test(selection)) {
      throw new InputError("需要先预览删除范围");
    }
    return receiptTransaction(this.db, () => {
      const { roots, preview } = this.recentDeletion(minutes, end);
      if (selection !== preview.selection) throw new WireError(409, "预览已失效，请重新核对删除范围");
      // A result still in local speech processing cannot be found among
      // preview roots. Fence it in the same transaction as the deletion.
      const pending = this.db.prepare(`UPDATE watch_receipts SET state='removed', start_ms=NULL, end_ms=NULL
        WHERE state='pending' AND start_ms<=? AND end_ms>?`).run(end, Date.parse(preview.from)).changes;
      if (pending) receiptWritten(this.db);
      return { deleted: pending + (roots.length ? remove(roots) : 0) };
    });
  }

  /**
   * 有界批次共享一次引用清理和事务，包含原记录的所有修正。
   * `owners` limits the roots to records any of these device IDs uploaded (one device, or a re-paired phone's earlier IDs).
   */
  deleteMany(ids: string[], owners?: string | readonly string[], authorize?: (rows: DeletionTarget[]) => void): number {
    return this.removeVersions(ids, typeof owners === "string" ? [owners] : owners, authorize);
  }

  deletionClosure(ids: string[]) {
    return this.db.prepare<[string,null,null,null],{id:string}>(`${deletionTargets} SELECT id FROM targets ORDER BY id`)
      .all(JSON.stringify(ids), null, null, null).map(row => row.id);
  }

  /** Only the cut transaction may replace a complete, previously checked deletion closure. */
  replaceCutVersions(ids: string[], hashes: ReadonlyMap<string,string>) {
    if (!this.db.inTransaction || !hashes.size) throw new Error("cut_transaction_required");
    return this.removeVersions(ids, undefined, rows => {
      if (rows.length !== hashes.size || rows.some(r => !hashes.has(r.id))) throw new WireError(409,"cut_changed");
    }, hashes);
  }

  private removeVersions(ids: string[], owners?: readonly string[], authorize?: (rows: DeletionTarget[]) => void,
                         cut?: ReadonlyMap<string,string>): number {
    return projectionWithdrawal(this.db, () => {
      const input = JSON.stringify([...new Set(ids)]);
      const owned = owners ? JSON.stringify(owners) : null;
      const rows = this.db.prepare<[string, string | null, string | null, string | null], Row & DeletionTarget>(`
        ${deletionTargets}
        SELECT rowid,*,CASE WHEN source='manual.correction' THEN json_extract(context,'${lineRevisionPath}') END AS previous
        FROM records WHERE id IN targets
      `).all(input, owned, owned, owned);
      authorize?.(rows);
      if (owners !== undefined) {
        // 设备删的记录可能还在信箱里没送到（经信箱投出后，手机回家直连发了删除）。
        // 先留一个不含内容的墓碑，那封旧信之后到达时按重复处理，删掉的不会复活。
        const added = this.db.prepare(`INSERT INTO tombstones(id,source,source_ref,content_hash,deleted_at)
          SELECT value,'device.deleted',NULL,'',? FROM json_each(?)
          WHERE value NOT IN (SELECT id FROM records) AND value NOT IN (SELECT id FROM tombstones)`)
          .run(new Date().toISOString(), input).changes;
        if (added) receiptWritten(this.db);
      }
      if (!rows.length) return 0;
      this.recordFtsMaintenance?.markActivity(true);
      eraseSnapshots(this);
      const store = new DistillStore(this);
      store.removeRecords(rows.map(r => ({ id: r.id as string, time: r.t_start as string })), !!cut);
      const deleted = new Set(rows.map(r => r.id));
      if (this.frozen) retainFrozenAuditVersions(this, [...deleted]);
      const roots = new Map(rows.filter(row => row.source === "manual.correction").map(row => [row.id, this.rootId(row.id)]));
      const corrected = new Set([...roots.values()].filter((id): id is string => !!id && !deleted.has(id)));
      const aliasScopes = new Set(rows.flatMap(row =>
        typeof row.source === "string" && AUDIO_SOURCES.has(row.source) ? [participantScope(this, row.id)] : []));
      const privateRoots = new Set(rows.flatMap(row => {
        const root = roots.get(row.id);
        return root && !deleted.has(root) && typeof row.source_ref === "string" && row.source_ref.startsWith("history-private:")
          ? [root] : [];
      }));
      const tombstone = this.db.prepare("INSERT INTO tombstones(id,source,source_ref,content_hash,deleted_at) VALUES(?,?,?,?,?)");
      const fts = this.db.prepare("DELETE FROM records_fts WHERE rowid=?"), record = this.db.prepare("DELETE FROM records WHERE id=?");
      const at = new Date().toISOString();
      const change = this.db.prepare(`
        INSERT INTO device_changes(device,kind,record_id,source,source_ref,created_at)
        SELECT d.id,'delete',?,?,?,? FROM devices d
        WHERE d.id=? OR d.id IN (SELECT device FROM records WHERE id IN (?,?))
      `);
      const rememberAudioDeletion = !this.frozen && this.db.prepare(
        "INSERT OR IGNORE INTO android_audio_deletions(device,record_id) VALUES(?,?)");
      // 原记录仍在时查修正的接收方，批量删除的顺序不会影响下发。
      if (!cut) for (const r of rows) change.run(r.id, r.source, r.source_ref, at, r.device,
        r.source === "manual.correction" ? r.corrects : null, roots.get(r.id) ?? null);
      for (const r of rows) {
        if (!cut && rememberAudioDeletion && r.source === "android.audio" && r.corrects === null) rememberAudioDeletion.run(r.device, r.id);
        const original = decode(r);
        if (!cut) rememberDeletedSession(this, original);
        const contentHash = cut?.get(r.id) ?? createHash("sha256").update(JSON.stringify(original)).digest("hex");
        tombstone.run(r.id,r.source,cut ? null : r.source_ref,contentHash,at); fts.run(r.rowid); record.run(r.id);
      }
      for (const scope of aliasScopes) pruneParticipantAliases(this, scope);
      const hasQuoteMarks = !this.frozen || !!this.db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='quote_marks'").get();
      const hasPassages = !this.frozen || !!this.db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='saved_passages'").get();
      for (const id of corrected) {
        if (hasQuoteMarks) withdrawPrivateQuoteMarks(this.db, id);
        if (hasPassages) withdrawPrivatePassages(this.db, id);
        const remaining = privateRoots.has(id) ? this.effective(id) : null;
        if (remaining && remaining.sensitivity !== "private") this.withdrawHistoryPrivacy(id, remaining);
        else store.correctRecord(id);
      }
      // Images never enter the history DB or a projection. Refuse to acknowledge
      // deletion if the corresponding local ciphertext could not be removed.
      if (this.visualFrameDirectory) for (const row of rows) {
        if ((row.source !== "mac.screen" && row.source !== "windows.screen") || row.kind !== "event" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(row.id)) continue;
        if (decode(row).context?.extra?.visual_frame !== 1) continue;
        const dir = this.visualFrameDirectory;
        if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("invalid_frame_directory");
        removeFile(join(dir, row.id + ".frame"), { force: true });
      }
      const vault = this.mediaVault;
      if (vault && rows.some(row => row.source === MEDIA_SOURCE)) {
        afterReceipt(this.db, () => removeRetiredMedia(this.db, vault));
      }
      receiptWritten(this.db);
      return rows.length;
    });
  }
}

function sameRecording(original: RecordV1, replay: RecordV1) {
  // Stored rows return null for optional fields that the wire omits.
  const same = (field: keyof RecordV1) => (original[field] ?? null) === (replay[field] ?? null);
  return !original.corrects && (["source", "source_ref", "kind", "t_start", "t_end", "title", "body", "sensitivity"] as const).every(same);
}

type DeletionTarget = { device: string; corrects: string | null; id: string; previous: string | null };
const lineRevisionPath = `$.extra.${correctionKey}.expected_revision_id`;
const speakerRevisionPath = `$.extra.${speakerCorrectionKey}.expected_revision_id`;
// Keep the preview and the write in agreement about every dependent correction.
const deletionTargets = `WITH RECURSIVE line_dependencies(id, previous) AS MATERIALIZED (
  SELECT id,coalesce(json_extract(context,'${lineRevisionPath}'),json_extract(context,'${speakerRevisionPath}'))
  FROM records WHERE source='manual.correction' AND context IS NOT NULL
), targets(id) AS (
  SELECT r.id FROM records r WHERE r.id IN (SELECT value FROM json_each(?)) AND
    -- A device may retract its own out-of-order correction before its root arrives.
    -- Once the root exists, a correction about another device cannot confer ownership.
    (? IS NULL OR (r.device IN (SELECT value FROM json_each(?)) AND NOT EXISTS (
      SELECT 1 FROM records root WHERE root.id=(${recordRoot("r")}) AND root.device NOT IN (SELECT value FROM json_each(?)))))
  UNION
  SELECT r.id FROM targets t CROSS JOIN records r INDEXED BY records_corrects ON r.corrects=t.id WHERE r.source='manual.correction'
  UNION
  SELECT r.id FROM targets t JOIN line_dependencies r ON r.previous=t.id
  UNION
  SELECT r.id FROM records r JOIN targets t
    ON r.source_ref >= 'history-private:' || t.id || ':' AND r.source_ref < 'history-private:' || t.id || ';'
    WHERE r.source='manual.correction'
)`;
