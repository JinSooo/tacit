import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, createReadStream, existsSync, fsyncSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { clampTitle, type RecordV1 } from "../../packages/record/index.ts";
import type { SessionReceipt, State } from "../../plugins/agent-sessions/main.ts";
import type { IngestResult } from "./db.ts";
import { removeFile, replaceFile, syncDirectory } from "./file-operations.ts";
import { jsonLines } from "./jsonl.ts";
import { openSecretStore, type OpenSecretStoreOptions } from "./secrets/index.ts";
import { redactString } from "./redact.ts";

const VERSION = 3;
const ACCOUNT = "session-checkpoint-key";
const HOUR = 3_600_000;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const STATE_AAD = "tacit/agent-sessions/state/v3";
const STAGING_PREFIX = ".session-stage-";
const LEGACY_STAGING = /^\.state-\d+-[0-9a-f]{16}\.tmp$/;

type DiskState = { version: typeof VERSION; sealed: string } | { version: typeof VERSION; since: number };
type Frame = { record: RecordV1; receipt?: SessionReceipt } | { checkpoint: State };
type Cursor = { frame: number; offset: number };

function deliveryProgress(file: string) {
  const db = new Database(file);
  try {
    db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS cursor (batch TEXT PRIMARY KEY, frame INTEGER NOT NULL, offset INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS confirmed (hash TEXT PRIMARY KEY, hour INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS confirmed_hour ON confirmed (hour);
    `);
    const mark = db.query("INSERT OR IGNORE INTO confirmed (hash, hour) VALUES (?, ?)");
    const advance = db.query("INSERT OR REPLACE INTO cursor (batch, frame, offset) VALUES (?, ?, ?)");
    return {
      close: () => db.close(),
      cursor: (batch: string) => db.query<Cursor, [string]>("SELECT frame, offset FROM cursor WHERE batch = ?").get(batch),
      confirmed: (hour: number) => db.query<{ hash: string }, [number]>("SELECT hash FROM confirmed WHERE hour >= ?").all(hour).map(row => row.hash),
      commit: db.transaction((batch: string, cursor: Cursor, receipts: SessionReceipt[]) => {
        for (const receipt of receipts) for (const hash of receipt.hashes) mark.run(hash, receipt.hour);
        advance.run(batch, cursor.frame, cursor.offset);
      }),
      finish: db.transaction((cutoff?: number) => {
        db.exec("DELETE FROM cursor");
        if (cutoff !== undefined) db.query("DELETE FROM confirmed WHERE hour < ?").run(cutoff);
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

function checkpoint(value: unknown): State {
  if (!object(value) || (value.version !== 1 && value.version !== 2)
    || !Number.isFinite(value.since) || (value.version === 2 && !Number.isFinite(value.replaySince))
    || (value.recoveryNamespace !== undefined && (typeof value.recoveryNamespace !== "string" || !/^[0-9a-f]{32}$/.test(value.recoveryNamespace)))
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
    try { writeFileSync(fd, JSON.stringify(value) + "\n"); fsyncSync(fd); }
    finally { closeSync(fd); }
    replaceFile(temporary, join(dir, "state.json"));
    syncDirectory(dir);
  } finally { removeFile(temporary, { force: true }); }
}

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
    || !value.hashes.every(hash => typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash))) {
    throw new SessionCheckpointError("session_state_format");
  }
  return value as unknown as SessionReceipt;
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
    const hasState = existsSync(stateFile);
    const hasProgress = existsSync(progressFile);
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
    if (hasProgress) getProgress();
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
    const restart = () => {
      const start = since ?? Date.now() - 7 * 86400_000;
      // An authenticated baseline may still hold the only copy of buffered messages,
      // and its offsets still point before this batch. Only reset unreadable offsets.
      state ??= { version: 2, since: start, replaySince: start, files: {}, sessions: {} };
      state.recoveryNamespace = randomBytes(16).toString("hex");
      save(state);
      onRestart?.();
      dropPending();
      progress?.finish(); // Keep every confirmed message while rebuilding this batch.
    };
    if (damagedState || (!hasState && !hasPending && hasProgress)) restart();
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
    for (const file of files) {
      if (/^\.session-stage-[0-9a-f]{32}$/.test(file)) removeFile(join(dir, file), { force: true });
    }
    return {
      input: () => JSON.stringify(state?.recoveryNamespace && progress
        ? { ...state, confirmed: progress.confirmed(confirmationFloor(state, since)) }
        : state ?? null),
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
              save(next);
              return true;
            }
            append({ checkpoint: next });
            fsyncSync(fd);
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
      async deliver(options: {
        device: string; batchLimit: number; byteLimit?: number; running: () => boolean;
        send: (records: RecordV1[]) => Promise<IngestResult | undefined>;
      }) {
        if (!existsSync(pendingFile)) return false;
        let stream: ReturnType<typeof createReadStream> | undefined;
        try {
          const header = pendingHeader(pendingFile);
          let { frame: index, offset } = progress?.cursor(header.id) ?? { frame: 0, offset: header.offset };
          stream = createReadStream(pendingFile, { start: offset });
          const lines = jsonLines(stream);
          let records: RecordV1[] = [];
          let receipts: (SessionReceipt | undefined)[] = [];
          let bytes = 0;
          const flush = async () => {
            if (!options.running()) return false;
            if (!records.length) return true;
            const result = await options.send(records);
            if (!result) return false;
            const rejected = new Set(result.rejected.map(item => item.index));
            // A response containing duplicates does not identify which records were
            // accepted. Old numeric refs can match a different body, so don't use
            // ambiguous acknowledgements to suppress messages after a reset.
            const confirmed = result.duplicates ? [] : receipts.filter((receipt, index): receipt is SessionReceipt => !!receipt && !rejected.has(index));
            getProgress().commit(header.id, { frame: index, offset }, confirmed);
            records = []; receipts = []; bytes = 0;
            return options.running();
          };
          for await (const line of lines) {
            if (!options.running()) return false;
            const value = unseal(activeKey, frameAAD(header.id, index), line);
            if (!object(value)) throw new SessionCheckpointError("session_state_format");
            const frame = value as Frame;
            if ("record" in frame) {
              const record = { ...frame.record, device: options.device };
              const size = options.byteLimit === undefined ? 0 : Buffer.byteLength(JSON.stringify(record)) + 1;
              if (options.byteLimit !== undefined && records.length && bytes + size > options.byteLimit && !await flush()) return false;
              receipts.push(receiptOf(frame.receipt));
              records.push(record);
              bytes += size;
              index++;
              offset += Buffer.byteLength(line) + 1;
              if (records.length === options.batchLimit && !await flush()) return false;
              continue;
            }
            const next = checkpoint(frame.checkpoint);
            if (!(await lines.next()).done) throw new SessionCheckpointError("session_state_format");
            await finished(stream, { cleanup: true });
            if (!await flush()) return false;
            save(next);
            state = next;
            dropPending();
            progress?.finish(since === undefined && !next.recoveryNamespace ? confirmationFloor(next) : undefined);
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
