import { Database, SQLiteError } from "bun:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { clampTitle, type RecordV1 } from "../../packages/record/index.ts";
import { PENDING_BYTES, PENDING_MESSAGES, receiptHash } from "../../packages/record/session-delivery.ts";
import type { RecoveryWindow, SessionReceipt, State } from "../../plugins/agent-sessions/main.ts";
import type { IngestResult } from "./db.ts";
import { removeFile, replaceFile, fullSync, syncDirectory } from "./file-operations.ts";
import { jsonLines } from "./jsonl.ts";
import { openSecretStore, type OpenSecretStoreOptions } from "./secrets/index.ts";
import { redactString } from "./redact.ts";

const VERSION = 3;
const ACCOUNT = "session-checkpoint-key";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REJECTED_RETENTION = 30 * DAY;
const MAX_RECOVERY_WINDOWS = 16;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const STATE_AAD = "tacit/agent-sessions/state/v3";
const STAGING_PREFIX = ".session-stage-";
const LEGACY_STAGING = /^\.state-\d+-[0-9a-f]{16}\.tmp$/;

type DiskState = { version: typeof VERSION; sealed: string } | { version: typeof VERSION; since: number };
type Outgoing = { record: RecordV1; receipt?: SessionReceipt };
type Frame = Outgoing | { checkpoint: State };
type Cursor = { frame: number; offset: number };
type SealedRejection = { token: string; sealed: string };

function recoveryWindows(windows: RecoveryWindow[]) {
  const merged: RecoveryWindow[] = [];
  for (const window of windows.sort((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    // References are assigned by hour. Normalize only the comparison, so the
    // saved timestamps still describe the real backfill window.
    if (last && Math.floor(window.start / HOUR) <= Math.floor(last.end / HOUR) + 1) {
      last.end = Math.max(last.end, window.end);
    } else {
      merged.push({ ...window });
    }
  }
  return merged.slice(-MAX_RECOVERY_WINDOWS);
}

function withoutRejectedSeen(state: State, hashes: Set<string>) {
  if (!hashes.size) return state;
  for (const [key, session] of Object.entries(state.sessions)) {
    for (const [hour, seen] of Object.entries(session.seen)) {
      session.seen[hour] = seen.filter(hash => !hashes.has(receiptHash(key, hash)));
    }
  }
  return state;
}

function confirmedBy(result: IngestResult, outgoing: Outgoing[], rejected: Set<number>) {
  // Numeric refs can match a different body after a lost receipt. A content
  // reference identifies this exact record even in a mixed duplicate response.
  return outgoing.flatMap(({ receipt }, index) =>
    receipt && !rejected.has(index) && (!result.duplicates || receipt.stableRef) ? [receipt] : []);
}

function isCorrupt(error: unknown) {
  if (!(error instanceof SQLiteError)) return false;
  const code = error.errno & 0xff;
  return code === 11 || code === 26; // SQLITE_CORRUPT or SQLITE_NOTADB.
}

function deliveryProgress(file: string) {
  const db = new Database(file);
  try {
    db.exec(`
      PRAGMA fullfsync = ON;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS cursor (batch TEXT PRIMARY KEY, frame INTEGER NOT NULL, offset INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS confirmed (hash TEXT PRIMARY KEY, hour INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS confirmed_hour ON confirmed (hour);
      CREATE TABLE IF NOT EXISTS recovery_window (start INTEGER PRIMARY KEY, end INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS rejected (
        id INTEGER PRIMARY KEY, time INTEGER NOT NULL, hour INTEGER NOT NULL, token TEXT NOT NULL, sealed TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rejected_hash (batch TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (batch, hash));
    `);
    const mark = db.query("INSERT OR IGNORE INTO confirmed (hash, hour) VALUES (?, ?)");
    const advance = db.query("INSERT OR REPLACE INTO cursor (batch, frame, offset) VALUES (?, ?, ?)");
    const enqueue = db.query("INSERT INTO rejected (time, hour, token, sealed) VALUES (?, ?, ?, ?)");
    const markRejected = db.query("INSERT OR IGNORE INTO rejected_hash (batch, hash) VALUES (?, ?)");
    const unconfirm = db.query("DELETE FROM confirmed WHERE hash = ?");
    const removeRejected = db.query("DELETE FROM rejected WHERE id = ?");
    const confirm = (receipts: SessionReceipt[]) => {
      for (const receipt of receipts) for (const hash of receipt.hashes) mark.run(hash, receipt.hour);
    };
    return {
      close: () => db.close(),
      cursor: (batch: string) => db.query<Cursor, [string]>("SELECT frame, offset FROM cursor WHERE batch = ?").get(batch),
      windows: () => db.query<RecoveryWindow, []>("SELECT start, end FROM recovery_window ORDER BY start").all(),
      saveWindows: db.transaction((windows: RecoveryWindow[]) => {
        db.exec("DELETE FROM recovery_window");
        const insert = db.query("INSERT INTO recovery_window (start, end) VALUES (?, ?)");
        for (const { start, end } of windows) insert.run(start, end);
      }),
      confirmed: (hour: number) => db.query<{ hash: string }, [number]>("SELECT hash FROM confirmed WHERE hour >= ?").all(hour).map(row => row.hash),
      rejectedHashes: (batch?: string) => {
        const rows = batch === undefined
          ? db.query<{ hash: string }, []>("SELECT hash FROM rejected_hash").all()
          : db.query<{ hash: string }, [string]>("SELECT hash FROM rejected_hash WHERE batch = ?").all(batch);
        return new Set(rows.map(row => row.hash));
      },
      queuedIn: ({ start, end }: RecoveryWindow) => !!db.query("SELECT 1 FROM rejected WHERE hour > ? AND hour <= ? LIMIT 1").get(start - HOUR, end),
      queued: () => db.query<SealedRejection & { id: number }, []>("SELECT id, token, sealed FROM rejected ORDER BY id").all(),
      expire: (now: number) => db.query("DELETE FROM rejected WHERE time <= ?").run(now - REJECTED_RETENTION).changes,
      commit: db.transaction((batch: string, cursor: Cursor, receipts: SessionReceipt[],
        rejected: (SealedRejection & { hour: number; receipt?: SessionReceipt })[], now: number) => {
        confirm(receipts);
        for (const item of rejected) {
          enqueue.run(now, item.hour, item.token, item.sealed);
          for (const hash of item.receipt?.hashes ?? []) {
            markRejected.run(batch, hash);
            unconfirm.run(hash);
          }
        }
        advance.run(batch, cursor.frame, cursor.offset);
        if (!rejected.length) return 0;
        // Base64 is ASCII, so its character length is the actual stored ciphertext size.
        return db.query(`DELETE FROM rejected WHERE id IN (
          SELECT id FROM (
            SELECT id, row_number() OVER latest AS amount, sum(length(sealed)) OVER latest AS bytes
            FROM rejected WINDOW latest AS (ORDER BY id DESC ROWS UNBOUNDED PRECEDING)
          ) WHERE amount > ? OR bytes > ?
        )`).run(PENDING_MESSAGES, PENDING_BYTES).changes;
      }),
      resolve: db.transaction((ids: number[], receipts: SessionReceipt[]) => {
        for (const id of ids) removeRejected.run(id);
        confirm(receipts);
      }),
      finish: db.transaction((cutoff?: number) => {
        db.exec("DELETE FROM cursor; DELETE FROM rejected_hash");
        // Hours inside a recovery window are renumbered by content on a later full import, so only
        // these receipts keep already delivered (and since deleted) messages from coming back.
        if (cutoff !== undefined) db.query(`DELETE FROM confirmed WHERE hour < ?1 AND NOT EXISTS (
          SELECT 1 FROM recovery_window WHERE confirmed.hour <= recovery_window.end AND confirmed.hour + ?2 > recovery_window.start
        )`).run(cutoff, HOUR);
      }),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export class SessionCheckpointError extends Error {
  constructor(readonly code: "session_state_key" | "session_state_format" | "session_state_storage") {
    super(code);
  }
}

function seal(key: Buffer, aad: string, value: unknown): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad));
  const body = cipher.update(JSON.stringify(value), "utf8");
  return Buffer.concat([nonce, body, cipher.final(), cipher.getAuthTag()]).toString("base64");
}

function unseal(key: Buffer, aad: string, encoded: string): unknown {
  let plain: Buffer;
  try {
    const blob = Buffer.from(encoded, "base64");
    const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, NONCE_BYTES));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(blob.subarray(-TAG_BYTES));
    plain = Buffer.concat([decipher.update(blob.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]);
  } catch { throw new SessionCheckpointError("session_state_key"); }
  try { return parse(plain.toString("utf8")); }
  finally { plain.fill(0); }
}

function parse(text: string): unknown {
  try { return JSON.parse(text); }
  catch { throw new SessionCheckpointError("session_state_format"); }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validWindow(value: unknown): value is RecoveryWindow {
  return object(value) && typeof value.start === "number" && typeof value.end === "number"
    && Number.isSafeInteger(value.start) && Number.isSafeInteger(value.end) && value.start <= value.end;
}

function checkpoint(value: unknown): State {
  if (!object(value) || (value.version !== 1 && value.version !== 2)
    || !Number.isFinite(value.since) || (value.version === 2 && !Number.isFinite(value.replaySince))
    || (value.recoveryNamespace !== undefined && (typeof value.recoveryNamespace !== "string" || !/^[0-9a-f]{32}$/.test(value.recoveryNamespace)))
    || (value.recoveryWindows !== undefined && (!Array.isArray(value.recoveryWindows)
      || value.recoveryWindows.length > MAX_RECOVERY_WINDOWS || !value.recoveryWindows.every(validWindow)))
    || (value.recovering !== undefined && !validWindow(value.recovering))
    || !object(value.files) || !object(value.sessions)) throw new SessionCheckpointError("session_state_format");
  return value as unknown as State;
}

function redactCheckpoint(state: State): State {
  for (const session of Object.values(state.sessions)) for (const bucket of Object.values(session.buckets)) {
    for (const message of bucket.messages) {
      const { text, count } = redactString(message.text);
      if (count) {
        message.text = text;
        message.redactions = (message.redactions ?? 0) + count;
      }
    }
  }
  return state;
}

function redactOutgoing(record: RecordV1): RecordV1 {
  const title = redactString(record.title);
  const body = redactString(record.body);
  const count = title.count + body.count;
  if (!count) return record;
  return {
    ...record, title: clampTitle(title.text), body: body.text,
    redactions: (record.redactions ?? 0) + count,
    sensitivity: record.sensitivity === "normal" ? "redacted" : record.sensitivity,
  };
}

function legacyCheckpoint(stateFile: string, disk: unknown, leftoverFiles: string[]): State | undefined {
  const current = disk !== undefined && !(object(disk) && disk.version === VERSION) ? checkpoint(disk) : undefined;
  const since = current ? statSync(stateFile).mtimeMs : -Infinity;
  // The old runner created these only after receiving all acknowledgements. A crash
  // before rename can leave a newer complete checkpoint, including the only pending copy.
  const candidates = leftoverFiles.map(file => ({ file, mtime: statSync(file).mtimeMs }))
    .filter(candidate => candidate.mtime > since)
    .sort((a, b) => b.mtime - a.mtime);
  for (const { file } of candidates) {
    try { return checkpoint(parse(readFileSync(file, "utf8"))); }
    catch (error) {
      if (!(error instanceof SessionCheckpointError) || error.code !== "session_state_format") throw error;
    }
  }
  return current;
}

/** `lost` means the store answered and has no key although ciphertext exists. A store that
 * cannot answer throws instead, so an outage never replaces a key.
 */
function readKey(options: OpenSecretStoreOptions, encrypted: boolean): { key: Buffer; lost: boolean } {
  try {
    const store = openSecretStore(options);
    let value = store.read(ACCOUNT);
    const lost = value === null && encrypted;
    if (value === null) {
      const candidate = randomBytes(32).toString("hex");
      value = store.create(ACCOUNT, candidate) ? candidate : store.read(ACCOUNT);
    }
    if (!value || !/^[0-9a-f]{64}$/.test(value)) throw new Error();
    return { key: Buffer.from(value, "hex"), lost };
  } catch { throw new SessionCheckpointError("session_state_key"); }
}

function stagingFile(dir: string): string {
  return join(dir, STAGING_PREFIX + randomBytes(16).toString("hex"));
}

function writeState(dir: string, value: DiskState): void {
  const temporary = stagingFile(dir);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try { writeFileSync(fd, JSON.stringify(value) + "\n"); fullSync(fd); }
    finally { closeSync(fd); }
    replaceFile(temporary, join(dir, "state.json"));
    syncDirectory(dir);
  } finally { removeFile(temporary, { force: true }); }
}

const rejectionAAD = (token: string) => `tacit/agent-sessions/rejected/v3/${token}`;
const frameAAD = (id: string, index: number) => `tacit/agent-sessions/outbox/v3/${id}/${index}`;

function confirmationFloor(state: State, since?: number) {
  let floor = since ?? Math.max(state.since, state.replaySince ?? state.since);
  for (const session of Object.values(state.sessions)) for (const [hour, bucket] of Object.entries(session.buckets)) {
    if (bucket.messages.length) floor = Math.min(floor, Number(hour));
  }
  return Math.floor(floor / HOUR) * HOUR;
}

function pendingHeader(file: string): { id: string; offset: number } {
  const fd = openSync(file, "r");
  const bytes = Buffer.alloc(128);
  let length: number;
  try { length = readSync(fd, bytes); }
  finally { closeSync(fd); }
  const end = bytes.subarray(0, length).indexOf(10);
  if (end < 0) throw new SessionCheckpointError("session_state_format");
  const meta = parse(bytes.toString("utf8", 0, end));
  if (!object(meta) || meta.version !== VERSION || typeof meta.id !== "string" || !/^[0-9a-f]{32}$/.test(meta.id)) {
    throw new SessionCheckpointError("session_state_format");
  }
  return { id: meta.id, offset: end + 1 };
}

function receiptOf(value: unknown): SessionReceipt | undefined {
  if (value === undefined) return undefined; // v3 batches written before per-record receipts.
  if (!object(value) || !Number.isSafeInteger(value.hour) || !Array.isArray(value.hashes)
    || (value.stableRef !== undefined && value.stableRef !== true)
    || !value.hashes.every(hash => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))) {
    throw new SessionCheckpointError("session_state_format");
  }
  return value as unknown as SessionReceipt;
}

interface Delivery {
  device: string; batchLimit: number; byteLimit?: number; running: () => boolean;
  paused?: (source: string) => boolean;
  send: (records: RecordV1[]) => Promise<IngestResult | undefined>;
  onDiscard: () => void;
}

function bytesOnWire(record: RecordV1, options: Delivery) {
  return options.byteLimit === undefined ? 0 : Buffer.byteLength(JSON.stringify(record)) + 1;
}

/** An OS-backed lock prevents two runners from publishing different bodies under the same batch key.
 * SQLite releases the lock after a crash; its lock database contains no capture data.
 */
export function openSessionCheckpoint(dir: string, secrets: OpenSecretStoreOptions, since?: number, onRestart?: () => void) {
  const lock = new Database(join(dir, "state.lock"));
  let key: Buffer | undefined;
  let progress: ReturnType<typeof deliveryProgress> | undefined;
  try {
    lock.exec("BEGIN IMMEDIATE");
    const stateFile = join(dir, "state.json");
    const pendingFile = join(dir, "pending.jsonl");
    const progressFile = join(dir, "delivery.sqlite");
    const corruptFile = progressFile + ".corrupt";
    const sidecars = ["-journal", "-wal", "-shm"];
    const hasState = existsSync(stateFile);
    const hasProgress = existsSync(progressFile);
    let recoverProgress = !hasProgress && existsSync(corruptFile);
    let quarantined = false;
    const moveSidecars = () => {
      for (const suffix of sidecars) {
        if (existsSync(progressFile + suffix)) replaceFile(progressFile + suffix, corruptFile + suffix);
      }
      syncDirectory(dir);
    };
    const quarantine = (error: unknown) => {
      if (!isCorrupt(error)) return false;
      progress?.close();
      progress = undefined;
      replaceFile(progressFile, corruptFile);
      moveSidecars();
      quarantined = true;
      return true;
    };
    let disk: unknown;
    let damagedState = false;
    if (hasState) {
      const raw = readFileSync(stateFile, "utf8");
      try { disk = parse(raw); }
      catch { damagedState = true; }
    }
    const encrypted = object(disk) && disk.version === VERSION && "sealed" in disk ? disk : undefined;
    const baseline = object(disk) && disk.version === VERSION && Number.isFinite(disk.since) ? disk.since as number : undefined;
    if (object(disk) && disk.version === VERSION && !encrypted && baseline === undefined) damagedState = true;
    const hasPending = existsSync(pendingFile);
    if (!hasState && !hasPending) {
      syncDirectory(dirname(dir));
      syncDirectory(dirname(dirname(dir)));
    }
    let lost = false;
    try { ({ key, lost } = readKey(secrets, !!encrypted || hasPending || damagedState || hasProgress)); }
    catch (error) {
      // Keep the initial window fixed even during a long outage. Later scans start at
      // offset zero here, or at the last durable offsets if the source already ran.
      if (!hasState && !hasPending && !hasProgress) writeState(dir, { version: VERSION, since: since ?? Date.now() - 7 * 86400_000 });
      throw error;
    }
    const activeKey = key;
    const getProgress = () => progress ??= deliveryProgress(progressFile);
    if (hasProgress) {
      try { getProgress(); }
      catch (error) {
        if (!quarantine(error)) throw error;
        recoverProgress = true;
      }
    } else if (recoverProgress) {
      moveSidecars(); // A prior process may have stopped between the renames.
    }
    const files = readdirSync(dir);
    const legacyFiles = files.filter(file => LEGACY_STAGING.test(file)).map(file => join(dir, file));
    const clearLegacy = () => {
      for (const file of legacyFiles) removeFile(file, { force: true });
      if (legacyFiles.length) { syncDirectory(dir); legacyFiles.length = 0; }
    };
    const save = (state: State) => {
      writeState(dir, { version: VERSION, sealed: seal(activeKey, STATE_AAD, state) });
      clearLegacy();
    };
    let state: State | undefined;
    const dropPending = () => {
      removeFile(pendingFile, { force: true });
      syncDirectory(dir);
    };
    const suppressed = new Set<string>();
    let restarted = false;
    const restart = (keepPending = false) => {
      const end = Date.now();
      const start = end - 7 * DAY;
      // An authenticated baseline may still hold the only copy of buffered messages,
      // and its offsets still point before this batch. Only reset unreadable offsets.
      const hadBaseline = !!state;
      state ??= { version: 2, since: start, replaySince: start, files: {}, sessions: {} };
      const window = { start: Math.min(hadBaseline ? confirmationFloor(state) : start, end), end };
      state.recoveryWindows = recoveryWindows([...(state.recoveryWindows ?? []), ...(progress?.windows() ?? []), window]);
      state.recovering = window;
      if (progress) withoutRejectedSeen(state, progress.rejectedHashes());
      // Windows reach the receipt store first: trimming reads only that copy, so a crash between the
      // two writes must leave it with the superset rather than without the new window.
      const delivery = getProgress();
      delivery.saveWindows(state.recoveryWindows);
      save(state);
      onRestart?.();
      if (!keepPending) { dropPending(); recoverProgress = false; }
      delivery.finish();
      restarted = true;
    };
    const settle = (next: State, batch?: string) => {
      if (batch) withoutRejectedSeen(next, progress!.rejectedHashes(batch));
      const recovering = state?.recovering;
      if (!next.recovering && recovering && recovering.end >= next.replaySince && progress?.queuedIn(recovering)) {
        next.recovering = recovering;
      }
      save(next);
      state = next;
      if (batch) dropPending();
      progress?.finish(since === undefined && !next.recovering ? confirmationFloor(next) : undefined);
    };
    if (damagedState || (!hasState && !hasPending && hasProgress && !recoverProgress)) restart();
    else if (encrypted) {
      if (lost || typeof encrypted.sealed !== "string") restart();
      else {
        try { state = checkpoint(unseal(activeKey, STATE_AAD, encrypted.sealed)); }
        catch (error) {
          if (!(error instanceof SessionCheckpointError) || error.code === "session_state_storage") throw error;
          restart();
        }
      }
      if (legacyFiles.length) { syncDirectory(dir); clearLegacy(); }
    } else {
      const legacy = legacyCheckpoint(stateFile, disk, legacyFiles);
      if (legacy) {
        state = redactCheckpoint(legacy);
        // The original remains in place until the entire replacement has been written and synced.
        save(state);
      } else if (baseline !== undefined) {
        state = { version: 2, since: baseline, replaySince: baseline, files: {}, sessions: {} };
      } else if (hasState) {
        throw new SessionCheckpointError("session_state_format");
      }
      if (lost) restart();
    }
    if (recoverProgress && !restarted) {
      if (state) {
        // Only the receipts were lost. Offsets and part counters are intact, so history keeps its
        // ordinary references and the receiver still recognises replays and deletions.
        getProgress().saveWindows(state.recoveryWindows ?? []);
        onRestart?.();
      } else restart(true);
    }
    for (const file of files) {
      if (/^\.session-stage-[0-9a-f]{32}$/.test(file)) removeFile(join(dir, file), { force: true });
    }
    return {
      input() {
        if (!state) return "null";
        const confirmed = progress?.confirmed(confirmationFloor(state, since)) ?? [];
        // Rejected messages are held for retry. They cannot attest to an original
        // being delivered when a different session refers back to it.
        return JSON.stringify({ ...state, confirmed, ...(suppressed.size ? { suppressed: [...suppressed] } : {}) });
      },
      quarantine,
      completeRun() {
        if (quarantined || !existsSync(corruptFile)) return;
        for (const suffix of sidecars) removeFile(corruptFile + suffix, { force: true });
        removeFile(corruptFile, { force: true });
        syncDirectory(dir);
      },
      close() {
        activeKey.fill(0);
        try { progress?.close(); } finally { lock.close(); }
      },
      stage() {
        const temporary = stagingFile(dir);
        const id = randomBytes(16).toString("hex");
        const fd = openSync(temporary, "wx", 0o600);
        let index = 0;
        let closed = false;
        const close = () => { if (!closed) { closed = true; closeSync(fd); } };
        const append = (frame: Frame) => writeFileSync(fd, seal(activeKey, frameAAD(id, index++), frame) + "\n");
        return {
          record(record: RecordV1, receipt?: unknown) {
            if (!index) writeFileSync(fd, JSON.stringify({ version: VERSION, id }) + "\n");
            append({ record: redactOutgoing(record), receipt: receiptOf(receipt) });
          },
          publish(value: unknown) {
            const next = redactCheckpoint(checkpoint(value));
            if (!index) {
              settle(next);
              return true;
            }
            append({ checkpoint: next });
            fullSync(fd);
            close();
            replaceFile(temporary, pendingFile);
            syncDirectory(dir);
            return false;
          },
          discard() {
            try { close(); }
            finally { removeFile(temporary, { force: true }); }
          },
        };
      },
      async retryRejected(options: Delivery) {
        if (!progress) return;
        if (progress.expire(Date.now())) options.onDiscard();
        let outgoing: (Outgoing & { id: number })[] = [];
        let bytes = 0;
        const flush = async () => {
          if (!options.running()) return false;
          if (!outgoing.length) return true;
          const result = await options.send(outgoing.map(item => item.record));
          if (!result) return false;
          const rejected = new Set(result.rejected.map(item => item.index));
          const delivered = outgoing.filter((_, index) => !rejected.has(index));
          // An accepted or duplicate retry is terminal for this exact queued record.
          progress!.resolve(delivered.map(item => item.id), delivered.flatMap(item => item.receipt ? [item.receipt] : []));
          for (const { receipt } of outgoing) for (const hash of receipt?.hashes ?? []) suppressed.add(hash);
          outgoing = [];
          bytes = 0;
          return options.running();
        };
        for (const item of progress.queued()) {
          let value: unknown;
          try {
            value = unseal(activeKey, rejectionAAD(item.token), item.sealed);
            if (!object(value) || !object(value.record)) throw new SessionCheckpointError("session_state_format");
          } catch (error) {
            if (!(error instanceof SessionCheckpointError)) throw error;
            progress.resolve([item.id], []);
            options.onDiscard();
            continue;
          }
          const frame = value as unknown as Outgoing;
          const record = { ...frame.record, device: options.device };
          if (options.paused?.(record.source)) continue;
          const size = bytesOnWire(record, options);
          if (options.byteLimit !== undefined && outgoing.length && bytes + size > options.byteLimit && !await flush()) return;
          outgoing.push({ record, id: item.id, receipt: receiptOf(frame.receipt) });
          bytes += size;
          if (outgoing.length === options.batchLimit && !await flush()) return;
        }
        await flush();
      },
      async deliver(options: Delivery) {
        if (!existsSync(pendingFile)) return false;
        let stream: ReturnType<typeof createReadStream> | undefined;
        try {
          const header = pendingHeader(pendingFile);
          let { frame: index, offset } = progress?.cursor(header.id) ?? { frame: 0, offset: header.offset };
          stream = createReadStream(pendingFile, { start: offset });
          const lines = jsonLines(stream);
          let outgoing: Outgoing[] = [];
          let bytes = 0;
          const flush = async () => {
            if (!options.running()) return false;
            if (!outgoing.length) return true;
            // A frozen batch can contain several sources. Hold disabled records in the
            // encrypted retry queue, advancing the cursor atomically with the other receipts.
            const sending = outgoing.filter(item => !options.paused?.(item.record.source));
            const result = sending.length ? await options.send(sending.map(item => item.record))
              : { accepted: 0, duplicates: 0, rejected: [] };
            if (!result) return false;
            const rejected = new Set(result.rejected.map(item => item.index));
            const sent = new Set(sending.filter((_, index) => !rejected.has(index)));
            const entries = outgoing.flatMap(item => {
              if (sent.has(item)) return [];
              const token = randomBytes(16).toString("hex");
              for (const hash of item.receipt?.hashes ?? []) suppressed.add(hash);
              const hour = item.receipt?.hour ?? Math.floor(Date.parse(item.record.t_start) / HOUR) * HOUR;
              return [{ token, hour, sealed: seal(activeKey, rejectionAAD(token), item), receipt: item.receipt }];
            });
            if (getProgress().commit(header.id, { frame: index, offset }, confirmedBy(result, sending, rejected),
              entries, Date.now())) options.onDiscard();
            outgoing = [];
            bytes = 0;
            return options.running();
          };
          for await (const line of lines) {
            if (!options.running()) return false;
            const value = unseal(activeKey, frameAAD(header.id, index), line);
            if (!object(value)) throw new SessionCheckpointError("session_state_format");
            const frame = value as Frame;
            if ("record" in frame) {
              const record = { ...frame.record, device: options.device };
              const size = bytesOnWire(record, options);
              if (options.byteLimit !== undefined && outgoing.length && bytes + size > options.byteLimit && !await flush()) return false;
              outgoing.push({ record, receipt: receiptOf(frame.receipt) });
              bytes += size;
              index++;
              offset += Buffer.byteLength(line) + 1;
              if (outgoing.length === options.batchLimit && !await flush()) return false;
              continue;
            }
            const next = checkpoint(frame.checkpoint);
            if (!(await lines.next()).done) throw new SessionCheckpointError("session_state_format");
            await finished(stream, { cleanup: true });
            if (!await flush()) return false;
            // A frozen batch can predate a confirmation DB reset even if another
            // process already rebuilt the DB before this one resumed delivery.
            const recovering = state?.recovering;
            if (recovering && !next.recoveryWindows?.some(window => window.start <= recovering.start && window.end >= recovering.end)) {
              next.recoveryWindows = state?.recoveryWindows;
              next.recovering = recovering;
            }
            settle(next, header.id);
            return true;
          }
          throw new SessionCheckpointError("session_state_format");
        } catch (error) {
          if (!(error instanceof SessionCheckpointError) || error.code === "session_state_storage") throw error;
          if (stream) {
            stream.destroy();
            await finished(stream, { cleanup: true }).catch(() => {});
          }
          restart();
          return false;
        } finally { stream?.destroy(); }
      },
    };
  } catch (error) {
    key?.fill(0);
    try { progress?.close(); } finally { lock.close(); }
    throw error;
  }
}
