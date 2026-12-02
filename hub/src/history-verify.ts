import { constants, copyFileSync, lstatSync, mkdtempSync, openSync, closeSync, readSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { dataDirOf, legacyDataDirOf, repositoryPathKey } from "../../packages/platform/paths.ts";
import { openHistoryReadOnly } from "./db.ts";
import { parseHistoryBackupKey, readHistoryBackupDbKey } from "./keys.ts";
import { SecretError } from "./secrets/errors.ts";
import { SECRETS_FILE } from "./secrets/sealed-file.ts";

type Request = { file: string; format: "database" | "sealed"; secret: string };
type Failure = "live_database" | "incomplete" | "not_history" | "missing_secrets" | "invalid_key"
  | "wrong_key" | "root_or_secrets" | "unreadable" | "unavailable";
type Result = { status: "ok"; count: number; first: string | null; last: string | null }
  | { status: Failure };

const fail = (status: Failure): Result => ({ status });
const stat = (file: string) => lstatSync(file, { bigint: true, throwIfNoEntry: false });
const sidecars = ["-journal", "-wal", "-shm"];
// All Tacit history files use SQLCipher 4 defaults (4096-byte encrypted pages).
const pageSize = 4096n;

function changed(file: string, before: NonNullable<ReturnType<typeof stat>>) {
  const after = stat(file);
  return !after?.isFile() || after.dev !== before.dev || after.ino !== before.ino
    || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs;
}

function livePath(file: string, source: NonNullable<ReturnType<typeof stat>>, name: string) {
  const defaultEnv = { ...process.env, RA_DATA_DIR: undefined };
  const candidates = [dataDirOf(), dataDirOf(defaultEnv), legacyDataDirOf(defaultEnv)];
  return candidates.some(dir => {
    if (!dir) return false;
    const path = join(resolve(dir), name);
    if (repositoryPathKey(file) === repositoryPathKey(path)) return true;
    try {
      const real = realpathSync.native(path);
      if (repositoryPathKey(file) === repositoryPathKey(real)) return true;
      const live = statSync(real, { bigint: true });
      return source.ino !== 0n && live.ino === source.ino && live.dev === source.dev;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return false;
    }
  });
}

function recognizableOtherFile(file: string) {
  if (/\.(?:enc|zip|tar|wav|flac|m4a|mp3|opus|ogg|aac|pcm)$/i.test(file)) return true;
  const header = Buffer.alloc(32);
  const fd = openSync(file, "r");
  try {
    const bytes = readSync(fd, header, 0, header.length, 0);
    const text = header.subarray(0, bytes).toString("utf8").trimStart();
    return /^(?:SQLite format 3\0|RIFF|RF64|fLaC|OggS|ID3|caff|#!AMR|TSE1|PK\x03\x04|PK\x05\x06)/.test(text)
      || header.subarray(4, 8).toString("ascii") === "ftyp"
      || header[0] === 0x1f && header[1] === 0x8b
      || (text.startsWith("{") || text.startsWith("[")) && /^[\x09\x0a\x0d\x20-\x7e]+$/.test(text);
  } finally { closeSync(fd); }
}

function inspect(copy: string, key: string, size: bigint): Result {
  let decrypted = false;
  try {
    const db = openHistoryReadOnly(copy, key);
    try {
      db.pragma("query_only=ON");
      db.pragma("temp_store=MEMORY");
      return db.transaction((): Result => {
        db.pragma("user_version", { simple: true }); // Authenticate the first page.
        decrypted = true;
        if (db.pragma("journal_mode", { simple: true }) === "wal"
          || BigInt(db.pragma("page_count", { simple: true }) as number) * pageSize !== size
          || db.pragma("integrity_check(1)", { simple: true }) !== "ok") return fail("incomplete");
        const records = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='records' AND rootpage>0").get();
        const columns = new Set((db.pragma("table_info(records)") as { name: string }[]).map(c => c.name));
        if (!records || !["id", "schema", "t_start", "t_start_ms", "body", "source", "device"].every(column => columns.has(column))) {
          return fail("not_history");
        }
        const { count, first, last } = db.prepare<[], { count: number; first: number | null; last: number | null }>(
          "SELECT COUNT(*) count, MIN(t_start_ms) first, MAX(t_start_ms) last FROM records",
        ).get()!;
        if (count === 0) return { status: "ok", count, first: null, last: null };
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return fail("incomplete");
        return { status: "ok", count, first: new Date(first!).toISOString(), last: new Date(last!).toISOString() };
      })();
    } finally { db.close(); }
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (!decrypted && code === "SQLITE_NOTADB") return fail("wrong_key");
    if (decrypted || code?.startsWith("SQLITE_CORRUPT") || code?.startsWith("SQLITE_READONLY")) return fail("incomplete");
    return fail("unreadable");
  }
}

function verifyHistoryBackup({ file, format, secret }: Request): Result {
  if (!isAbsolute(file)) return fail("unreadable");
  // Use the canonical path so symlinks cannot hide the source's SQLite sidecars or the live DB.
  const source = realpathSync.native(file);
  const before = stat(source);
  if (!before?.isFile()) return fail("not_history");
  if (livePath(source, before, "history.db")) return fail("live_database");
  const hasSidecars = () => sidecars.some(suffix => stat(source + suffix) || stat(file + suffix));
  // A journal or any WAL sidecar calls for an offline copy made after closing the source.
  // Even a clean WAL-mode header without its sidecars cannot establish backup completeness.
  if (before.nlink > 1n || hasSidecars()) return fail("incomplete");
  if (recognizableOtherFile(source)) return fail("not_history");
  if (before.size < pageSize || before.size % pageSize) return fail("incomplete");

  const sealed = join(dirname(source), SECRETS_FILE);
  const sealedBefore = format === "sealed" ? stat(sealed) : undefined;
  if (format === "sealed" && !sealedBefore) return fail("missing_secrets");
  if (sealedBefore) {
    if (!sealedBefore.isFile() || sealedBefore.nlink > 1n || sealedBefore.size > 1_048_576n) return fail("incomplete");
    if (livePath(sealed, sealedBefore, SECRETS_FILE)) return fail("live_database");
    if (stat(sealed + ".lock")) return fail("incomplete");
  }
  const key = parseHistoryBackupKey(secret, format);
  if (!key) return fail("invalid_key");

  const sourceChanged = () => changed(source, before) || hasSidecars()
    || !!sealedBefore && (changed(sealed, sealedBefore) || !!stat(sealed + ".lock"));
  const dir = mkdtempSync(join(tmpdir(), "tacit-history-verify-"));
  try {
    // Only ciphertext enters the temporary directory. SQLite never opens the original or
    // creates sidecars beside it. Reject a changed file before and after reading the snapshot.
    const copy = join(dir, "history.db");
    copyFileSync(source, copy, constants.COPYFILE_EXCL);
    if (sealedBefore) copyFileSync(sealed, join(dir, SECRETS_FILE), constants.COPYFILE_EXCL);
    if (sourceChanged()) return fail("incomplete");
    let dbKey = key;
    if (sealedBefore) {
      try {
        const recovered = readHistoryBackupDbKey(dir, key);
        if (!recovered) return fail("missing_secrets");
        dbKey = recovered;
      } catch (error) {
        if (error instanceof SecretError && error.reason === "secrets_undecryptable") return fail("root_or_secrets");
        return fail("incomplete");
      }
    }
    const result = inspect(copy, dbKey, before.size);
    return sourceChanged() ? fail("incomplete") : result;
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

/** stdin is the only input channel. Never print the request, path, key, or underlying errors. */
export async function runHistoryVerify(args: string[]) {
  let result = fail("invalid_key");
  if (!args.length && !process.stdin.isTTY) {
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of process.stdin) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(buffer);
        size += buffer.length;
        if (size > 32_768) break;
      }
      try {
        if (size <= 32_768) {
          let request: Partial<Request> | undefined;
          const payload = Buffer.concat(chunks);
          try { request = JSON.parse(payload.toString("utf8")); }
          catch { /* Only a bounded JSON object is accepted. */ }
          finally { payload.fill(0); }
          if (typeof request?.file === "string" && typeof request.secret === "string"
            && (request.format === "database" || request.format === "sealed")) {
            result = verifyHistoryBackup({ file: request.file, secret: request.secret, format: request.format });
          }
        }
      } finally { for (const chunk of chunks) chunk.fill(0); }
    } catch { result = fail("unreadable"); }
  }
  console.log(JSON.stringify(result));
}
