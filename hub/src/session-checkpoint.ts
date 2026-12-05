import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { closeSync, createReadStream, existsSync, fsyncSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { clampTitle, type RecordV1 } from "../../packages/record/index.ts";
import type { State } from "../../plugins/agent-sessions/main.ts";
import { removeFile, replaceFile, syncDirectory } from "./file-operations.ts";
import { jsonLines } from "./jsonl.ts";
import { openSecretStore, type OpenSecretStoreOptions } from "./secrets/index.ts";
import { redactString } from "./redact.ts";

const VERSION = 3;
const ACCOUNT = "session-checkpoint-key";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const STATE_AAD = "tacit/agent-sessions/state/v3";
const STAGING_PREFIX = ".session-stage-";
const LEGACY_STAGING = /^\.state-\d+-[0-9a-f]{16}\.tmp$/;

type DiskState = { version: typeof VERSION; sealed: string } | { version: typeof VERSION; since: number };
type Frame = { record: RecordV1 } | { checkpoint: State };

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

/** An OS-backed lock prevents two runners from publishing different bodies under the same batch key.
 * SQLite releases the lock after a crash; its lock database contains no capture data.
 */
export function openSessionCheckpoint(dir: string, secrets: OpenSecretStoreOptions, since?: number) {
  const lock = new Database(join(dir, "state.lock"));
  let key: Buffer | undefined;
  try {
    lock.exec("BEGIN IMMEDIATE");
    const stateFile = join(dir, "state.json");
    const pendingFile = join(dir, "pending.jsonl");
    const hasState = existsSync(stateFile);
    const disk = hasState ? parse(readFileSync(stateFile, "utf8")) : undefined;
    const encrypted = object(disk) && disk.version === VERSION && "sealed" in disk;
    const hasPending = existsSync(pendingFile);
    if (!hasState && !hasPending) {
      syncDirectory(dirname(dir));
      syncDirectory(dirname(dirname(dir)));
    }
    let lost = false;
    try { ({ key, lost } = readKey(secrets, encrypted || hasPending)); }
    catch (error) {
      // Keep the initial window fixed even during a long outage. Later scans start at
      // offset zero here, or at the last durable offsets if the source already ran.
      if (!hasState && !hasPending) writeState(dir, { version: VERSION, since: since ?? Date.now() - 7 * 86400_000 });
      throw error;
    }
    const activeKey = key;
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
    let restarted = false;
    // Progress that can never be decrypted again (the key is gone, or the file no longer
    // authenticates) would stop session capture for good. The session files are still on
    // disk, so drop the unreadable progress and read the first-run window again; the
    // receiver drops records it already has by source_ref.
    const restart = () => {
      removeFile(pendingFile, { force: true });
      const start = since ?? Date.now() - 7 * 86400_000;
      state = { version: 2, since: start, replaySince: start, files: {}, sessions: {} };
      save(state);
      restarted = true;
    };
    if (encrypted) {
      if (typeof disk.sealed !== "string") throw new SessionCheckpointError("session_state_format");
      if (lost) restart();
      else {
        try { state = checkpoint(unseal(activeKey, STATE_AAD, disk.sealed)); }
        catch (error) {
          if (!(error instanceof SessionCheckpointError) || error.code === "session_state_storage") throw error;
          restart();
        }
      }
      if (legacyFiles.length) { syncDirectory(dir); clearLegacy(); }
    } else {
      if (lost) removeFile(pendingFile, { force: true });
      const legacy = legacyCheckpoint(stateFile, disk, legacyFiles);
      if (legacy) {
        state = redactCheckpoint(legacy);
        // The original remains in place until the entire replacement has been written and synced.
        save(state);
      } else if (object(disk) && disk.version === VERSION && Number.isFinite(disk.since)) {
        const start = disk.since as number;
        state = { version: 2, since: start, replaySince: start, files: {}, sessions: {} };
      } else if (hasState) {
        throw new SessionCheckpointError("session_state_format");
      }
    }
    for (const file of files) {
      if (/^\.session-stage-[0-9a-f]{32}$/.test(file)) removeFile(join(dir, file), { force: true });
    }
    return {
      input: () => JSON.stringify(state ?? null),
      /** True when unreadable progress was dropped on open or during delivery. */
      restarted: () => restarted,
      close() { activeKey.fill(0); lock.close(); },
      stage() {
        const temporary = stagingFile(dir);
        const id = randomBytes(16).toString("hex");
        const fd = openSync(temporary, "wx", 0o600);
        let index = 0;
        let closed = false;
        const close = () => { if (!closed) { closed = true; closeSync(fd); } };
        const append = (frame: Frame) => writeFileSync(fd, seal(activeKey, frameAAD(id, index++), frame) + "\n");
        return {
          record(record: RecordV1) {
            if (!index) writeFileSync(fd, JSON.stringify({ version: VERSION, id }) + "\n");
            append({ record: redactOutgoing(record) });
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
      async deliver(send: (record: RecordV1) => Promise<boolean>, acknowledged: () => Promise<boolean>) {
        if (!existsSync(pendingFile)) return false;
        const stream = createReadStream(pendingFile);
        try {
          const lines = jsonLines(stream);
          const header = await lines.next();
          const meta = header.done ? null : parse(header.value);
          if (!object(meta) || meta.version !== VERSION || typeof meta.id !== "string" || !/^[0-9a-f]{32}$/.test(meta.id)) {
            throw new SessionCheckpointError("session_state_format");
          }
          let index = 0;
          for await (const line of lines) {
            const frame = unseal(activeKey, frameAAD(meta.id, index++), line) as Frame;
            if ("record" in frame) {
              if (!await send(frame.record)) return false;
              continue;
            }
            const next = checkpoint(frame.checkpoint);
            if (!(await lines.next()).done) throw new SessionCheckpointError("session_state_format");
            await finished(stream, { cleanup: true });
            if (!await acknowledged()) return false;
            save(next);
            state = next;
            removeFile(pendingFile, { force: true });
            return true;
          }
          throw new SessionCheckpointError("session_state_format");
        } catch (error) {
          if (!(error instanceof SessionCheckpointError) || error.code === "session_state_storage") throw error;
          // A damaged batch cannot be delivered. The saved progress still points before it,
          // so the next scan reads the same messages from the session files.
          stream.destroy();
          removeFile(pendingFile, { force: true });
          restarted = true;
          return false;
        } finally { stream.destroy(); }
      },
    };
  } catch (error) {
    key?.fill(0);
    lock.close();
    throw error;
  }
}
