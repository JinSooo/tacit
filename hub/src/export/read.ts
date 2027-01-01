import { receiptTransaction } from "../history-durability.ts";
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateRecord, type RecordV1 } from "../../../packages/record/index.ts";
import { lineEditMetadata } from "../conversation-line-correction.ts";
import { HubDB, type StoredRecord } from "../db.ts";
import { bindCutVerifier, type CutVerifier } from "../segment-cut-replay.ts";
import { isDatabaseBusy } from "../db-busy.ts";
import { acquireHistoryAccess } from "../history-access.ts";
import { pluginRecordPolicy } from "../plugin-policy.ts";
import { redactRecord, redactString } from "../redact.ts";
import { importedScreenDigest, screenDigestMatches, screenTextExpired } from "../screen-text-retention.ts";
import { SCREEN_SOURCES } from "../record-sources.ts";
import { MEDIA_SOURCE } from "../media/types.ts";
import { importTextDescriptor } from "../media/text-export.ts";
import { dayPath, exportError, manifestFile, readmeFile, recordsFile, type ExportManifest } from "./format.ts";

const recordId = "[0-9A-HJKMNP-TV-Z]{26}";
const withdrawalKey = new RegExp(`^history-private:(${recordId}):(${recordId})$`);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (date: unknown): date is string => typeof date === "string" && datePattern.test(date) &&
  Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
const validTimestamp = (value: unknown): value is string => typeof value === "string" && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
type Counts = { imported: number; skipped: number; rejected: number };
type ImportedRecord = { record: StoredRecord; digest?: Buffer };
type LineRange = { offset: number; size: number };
type ImportLine = LineRange & { entry: ImportedRecord | null };
const batchRows = 32, batchBytes = 1024 * 1024;

function directory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw exportError("import_invalid_directory");
}

function openFile(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw exportError("import_invalid_file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  if (fstatSync(fd).isFile()) return fd;
  closeSync(fd);
  throw exportError("import_invalid_file");
}

function readManifest(root: string): ExportManifest {
  const fd = openFile(join(root, manifestFile));
  try {
    // The exhaustive per-day checksum index is the only file loaded in full.
    if (fstatSync(fd).size > 32 * 1024 * 1024) throw exportError("import_invalid_manifest");
    let raw: Partial<ExportManifest> | null;
    try { raw = JSON.parse(readFileSync(fd, "utf8")); }
    catch { throw exportError("import_invalid_manifest"); }
    if (!raw || raw.format !== "tacit-export" || raw.version !== 1) throw exportError("import_unsupported_format");
    const { record_count: count, date_range: range, sha256, exported_at, include_private } = raw;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 ||
        typeof include_private !== "boolean" || !validTimestamp(exported_at) ||
        (count === 0 ? range !== null : !range || !validDate(range.from) || !validDate(range.to) || range.from > range.to) ||
        !sha256 || typeof sha256 !== "object" || Array.isArray(sha256) ||
        !Object.hasOwn(sha256, recordsFile) || !Object.hasOwn(sha256, readmeFile)) {
      throw exportError("import_invalid_manifest");
    }
    for (const [path, hash] of Object.entries(sha256)) {
      if (path !== recordsFile && path !== readmeFile && !validDate(dayPath.exec(path)?.[1]) ||
          typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) throw exportError("import_invalid_manifest");
    }
    return raw as ExportManifest;
  } finally { closeSync(fd); }
}

async function verifyFiles(root: string, manifest: ExportManifest, verifiedRecords: string) {
  directory(join(root, "days"));
  for (const [path, digest] of Object.entries(manifest.sha256)) {
    const hash = createHash("sha256");
    const records = path === recordsFile;
    const output = records ? openSync(verifiedRecords, "wx", 0o600) : undefined;
    try {
      const input = createReadStream(join(root, path), { fd: openFile(join(root, path)) });
      let lines = 0, last = 10;
      for await (const chunk of input) {
        const bytes = chunk as Buffer;
        hash.update(bytes);
        if (output === undefined) continue;
        writeFileSync(output, bytes);
        for (let pos = bytes.indexOf(10); pos !== -1; pos = bytes.indexOf(10, pos + 1)) lines++;
        last = bytes.at(-1) ?? last;
      }
      if (hash.digest("hex") !== digest || records && (lines !== manifest.record_count || last !== 10)) {
        throw exportError("import_checksum_mismatch");
      }
    } finally { if (output !== undefined) closeSync(output); }
  }
}

function recordForImport(line: string, manifest: ExportManifest): ImportedRecord | null {
  let raw: unknown;
  try { raw = JSON.parse(line); }
  catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { t_received, content_hash, ...record } = raw as StoredRecord & { content_hash?: unknown };
  if (!validTimestamp(t_received) || record.media !== undefined ||
      !manifest.include_private && record.sensitivity === "private" || !validateRecord(record).ok) return null;
  const digest = importedScreenDigest(record, content_hash);
  if (digest === null) return null;
  // CapturePolicy is implemented on collectors and in pluginRecordPolicy on the hub.
  // The policy's source-ref requirement for plugins is separate from the capture blacklist.
  if (pluginRecordPolicy({ ...record, source_ref: record.source_ref || "import" }, record.source) === "blocked") return null;
  // Ingest checks the natural key before its own redaction pass. Use the stored form for that lookup.
  const source_ref = record.source_ref == null ? record.source_ref : redactString(record.source_ref).text;
  return { record: { ...record, source_ref, t_received }, digest };
}

// Split on the bytes counted by verifyFiles. CRLF, multibyte text and JSON strings containing
// Unicode line separators must not shift the byte range of a deferred correction.
async function* importLines(file: string, manifest: ExportManifest): AsyncGenerator<ImportLine> {
  const parts: Buffer[] = [];
  let offset = 0;
  for await (const chunk of createReadStream(file)) {
    const bytes = chunk as Buffer;
    let start = 0;
    for (let end = bytes.indexOf(10); end !== -1; end = bytes.indexOf(10, start)) {
      const tail = bytes.subarray(start, end);
      const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
      parts.length = 0;
      yield { offset, size: line.length, entry: recordForImport(line.toString(), manifest) };
      offset += line.length + 1;
      start = end + 1;
    }
    if (start < bytes.length) parts.push(bytes.subarray(start));
  }
  if (parts.length) throw exportError("import_checksum_mismatch");
}

function readDeferred(fd: number, { offset, size }: LineRange, manifest: ExportManifest): ImportLine {
  const bytes = Buffer.allocUnsafe(size);
  for (let at = 0; at < size;) {
    const count = readSync(fd, bytes, at, size - at, offset + at);
    if (!count) throw exportError("import_invalid_file");
    at += count;
  }
  return { offset, size, entry: recordForImport(bytes.toString(), manifest) };
}

// A duplicate may be a tombstone, a replay, or another device's record with the same key.
// Only a matching version under the exported ID can serve as a parent on retry. Media and
// receipt times are local. Expired screen text has already passed the digest comparison.
function sameVersion(hub: HubDB, incoming: RecordV1) {
  const stored = hub.stored(incoming.id);
  if (!stored) return false;
  const { media, t_received, body_expired, ...original } = stored;
  const record = redactRecord(incoming);
  if (body_expired || screenTextExpired(record)) {
    for (const version of [original, record]) {
      const { extra, ...context } = version.context ?? {};
      const { body_expired_at, ...retained } = extra ?? {};
      version.body = "";
      version.context = Object.keys(retained).length ? { ...context, extra: retained }
        : Object.keys(context).length ? context : undefined;
    }
  }
  // Stored rows return null for optional fields omitted on the wire.
  return isDeepStrictEqual(original, { ...record, source_ref: record.source_ref ?? null,
    t_end: record.t_end ?? null, corrects: record.corrects ?? null });
}

async function importVerified(hub: HubDB, file: string, manifest: ExportManifest): Promise<Counts> {
  const { db } = hub;
  db.pragma("busy_timeout=150");
  // Connection-local, transactional state: a busy commit rolls back both the admission
  // and its dependents. Only IDs, outcomes and positions in the private verified file can spill.
  db.exec(`
    CREATE TEMP TABLE import_versions(id TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID;
    CREATE TEMP TABLE import_pending(offset INTEGER PRIMARY KEY, size INTEGER NOT NULL, parent TEXT);
    CREATE INDEX import_pending_parent ON import_pending(parent);
  `);
  type State = "available" | "skipped" | "rejected";
  const version = db.prepare<[string], State>("SELECT state FROM import_versions WHERE id=?").pluck();
  const remember = db.prepare("INSERT OR IGNORE INTO import_versions VALUES(?,?)");
  const defer = db.prepare("INSERT INTO import_pending VALUES(?,?,?)");
  const wake = db.prepare("UPDATE import_pending SET parent=NULL WHERE parent=?");
  const ready = db.prepare<[], LineRange>("SELECT offset,size FROM import_pending WHERE parent IS NULL ORDER BY offset LIMIT 1");
  const remove = db.prepare("DELETE FROM import_pending WHERE offset=?");
  const deleted = db.prepare("SELECT 1 FROM tombstones WHERE id=?");
  const received = db.prepare("UPDATE records SET t_received=?, source_ref=? WHERE id=?");
  const screenMatches = db.prepare<[string, string, string | null], { id: string; text_hash: Buffer | null }>(`
    SELECT r.id,c.text_hash FROM records r LEFT JOIN record_ingest_seq c ON c.record_id=r.id
    WHERE r.id=? OR (r.source=? AND r.source_ref=?)`);
  const duplicate = db.prepare(`SELECT 1 FROM records WHERE id=? OR (source='manual.correction' AND source_ref=?)
    UNION ALL SELECT 1 FROM tombstones WHERE id=? OR (source='manual.correction' AND source_ref=?) LIMIT 1`);

  function admit({ entry, offset, size }: ImportLine): keyof Counts | "existing" | undefined {
    if (!entry) return "rejected";
    const { t_received, ...record } = entry.record;
    if (SCREEN_SOURCES.has(record.source)) {
      const matches = screenMatches.all(record.id, record.source, record.source_ref ?? null);
      const conflict = matches.some(({id, text_hash}) => {
        const stored = hub.stored(id)!;
        return (stored.body_expired || screenTextExpired(record)) &&
          !screenDigestMatches(stored, text_hash, record, entry.digest);
      });
      if (conflict) return "rejected";
    }
    const special = record.source === "manual.correction" && record.source_ref?.startsWith("history-private:");
    if (record.source === "manual.correction") {
      if (!record.corrects) return "rejected";
      // A withdrawal copies the previous version, and a sentence edit names it in metadata.
      // Both still point corrects at the root, unlike a nested ordinary correction.
      const withdrawal = special ? withdrawalKey.exec(record.source_ref!) : null;
      if (special && (record.sensitivity !== "private" || record.kind !== "event" ||
          record.capture.method !== "manual" || withdrawal?.[2] !== record.id)) return "rejected";
      const revision = withdrawal?.[1] ?? lineEditMetadata(record)?.expected_revision_id;
      const parent = revision ?? record.corrects;
      const state = version.get(parent);
      if (!state) {
        if (deleted.get(parent)) return "skipped";
        defer.run(offset, size, parent);
        return;
      }
      if (state !== "available") return state;
      // A live writer may have removed the family since its batch committed.
      const root = hub.rootId(parent);
      if (!root) return "skipped";
      if (revision && root !== record.corrects) return "rejected";
      if (special && duplicate.get(record.id, record.source_ref, record.id, record.source_ref)) {
        return sameVersion(hub, record) ? "existing" : "skipped";
      }
    }
    const media = record.source === MEDIA_SOURCE ? importTextDescriptor(record) : undefined;
    if (record.source === MEDIA_SOURCE && !media) return "rejected";
    // Ordinary ingest forbids minting the reserved withdrawal key. Validate without it.
    const result = hub.ingest([special ? { ...record, source_ref: null } : record], undefined, undefined,
      { importedScreenDigest: entry.digest, cutImport: "file", trustedMedia: !!media });
    if (result.accepted) {
      media?.(hub);
      received.run(t_received, record.source_ref ?? null, record.id);
      return "imported";
    }
    if (result.duplicates) return sameVersion(hub, record) ? "existing" : "skipped";
    return "rejected";
  }

  const fd = openFile(file);
  const write = (batch: ImportLine[]) => receiptTransaction(db, () => {
    const counts: Counts = { imported: 0, skipped: 0, rejected: 0 };
    let consumed = 0, bytes = 0;
    for (let n = 0; n < batchRows && bytes < batchBytes; n++) {
      const waiting = ready.get();
      if (!waiting && consumed === batch.length) break;
      const line = waiting ? readDeferred(fd, waiting, manifest) : batch[consumed++]!;
      if (waiting) remove.run(waiting.offset);
      bytes += line.size;
      const outcome = admit(line);
      if (!outcome) continue;
      counts[outcome === "existing" ? "skipped" : outcome]++;
      if (!line.entry) continue;
      const id = line.entry.record.id;
      remember.run(id, outcome === "existing" || outcome === "imported" ? "available" : outcome);
      wake.run(id);
    }
    return { counts, consumed, more: !!ready.get() };
  });

  const totals: Counts = { imported: 0, skipped: 0, rejected: 0 };
  async function flush(batch: ImportLine[]) {
    for (let attempt = 0; ; ) {
      try {
        const { counts, consumed, more } = write(batch);
        totals.imported += counts.imported;
        totals.skipped += counts.skipped;
        totals.rejected += counts.rejected;
        batch.splice(0, consumed);
        if (!batch.length && !more) return;
        attempt = 0;
        await Bun.sleep(0);
      } catch (error) {
        if (!isDatabaseBusy(error) || attempt >= 5) throw error;
        await Bun.sleep(50 * ++attempt);
      }
    }
  }
  const batch: ImportLine[] = [];
  let bytes = 0;
  try {
    for await (const line of importLines(file, manifest)) {
      batch.push(line);
      bytes += line.size;
      if (batch.length < batchRows && bytes < batchBytes) continue;
      await flush(batch);
      bytes = 0;
      // Give the live writer a chance to acquire its next lock between import batches.
      await Bun.sleep(0);
    }
    if (batch.length) await flush(batch);
    // Only missing/invalid targets and cycles are still waiting. Each line counts once.
    totals.rejected += db.prepare<[], number>("SELECT count(*) FROM import_pending").pluck().get()!;
    return totals;
  } finally { closeSync(fd); }
}

export async function readUserExport(directoryPath: string, dataDir: string, key: string, verifier?: CutVerifier) {
  const root = resolve(directoryPath);
  directory(root);
  const manifest = readManifest(root);
  const temp = mkdtempSync(join(tmpdir(), "tacit-import-"));
  try {
    const records = join(temp, recordsFile);
    // Verify everything before touching the target. Keep the verified bytes private and immune
    // to removable storage being disconnected or an editor changing the file during import.
    await verifyFiles(root, manifest, records);
    const release = acquireHistoryAccess(dataDir);
    try {
      // The existing-schema mode avoids migrations, maintenance timers and other startup writes.
      // The short IMMEDIATE transactions share the database safely with the running service.
      const hub = new HubDB(join(dataDir, "history.db"), key, { fileMustExist: true, frozen: true });
      try {
        if (verifier) bindCutVerifier(hub,verifier);
        return await importVerified(hub, records, manifest);
      }
      finally { hub.close(); }
    } finally { release(); }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
