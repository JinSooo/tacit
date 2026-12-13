import { receiptTransaction } from "../history-durability.ts";
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { validateRecord } from "../../../packages/record/index.ts";
import { HubDB, type StoredRecord } from "../db.ts";
import { bindCutVerifier, type CutVerifier } from "../segment-cut-replay.ts";
import { isDatabaseBusy } from "../db-busy.ts";
import { acquireHistoryAccess } from "../history-access.ts";
import { pluginRecordPolicy } from "../plugin-policy.ts";
import { redactString } from "../redact.ts";
import { importedScreenDigest, screenDigestMatches, screenTextExpired } from "../screen-text-retention.ts";
import { SCREEN_SOURCES } from "../record-sources.ts";
import { dayPath, exportError, manifestFile, readmeFile, recordsFile, type ExportManifest } from "./format.ts";

const recordId = "[0-9A-HJKMNP-TV-Z]{26}";
const withdrawalKey = new RegExp(`^history-private:${recordId}:(${recordId})$`);
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const validDate = (date: unknown): date is string => typeof date === "string" && datePattern.test(date) &&
  Number.isFinite(Date.parse(date)) && new Date(date).toISOString().slice(0, 10) === date;
const validTimestamp = (value: unknown): value is string => typeof value === "string" && value.length === 24 &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
type Counts = { imported: number; skipped: number; rejected: number };
type ImportedRecord = { record: StoredRecord; digest?: Buffer };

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

async function importVerified(hub: HubDB, file: string, manifest: ExportManifest): Promise<Counts> {
  const { db } = hub;
  db.pragma("busy_timeout=150");
  const received = db.prepare("UPDATE records SET t_received=?, source_ref=? WHERE id=?");
  const screenMatches = db.prepare<[string, string, string | null], { id: string; text_hash: Buffer | null }>(`
    SELECT r.id,c.text_hash FROM records r LEFT JOIN record_ingest_seq c ON c.record_id=r.id
    WHERE r.id=? OR (r.source=? AND r.source_ref=?)`);
  const duplicate = db.prepare(`SELECT 1 FROM records WHERE id=? OR (source='manual.correction' AND source_ref=?)
    UNION ALL SELECT 1 FROM tombstones WHERE id=? OR (source='manual.correction' AND source_ref=?) LIMIT 1`);
  const write = (records: (ImportedRecord | null)[]) => receiptTransaction(db, () => {
    const counts: Counts = { imported: 0, skipped: 0, rejected: 0 };
    for (const entry of records) {
      if (!entry) { counts.rejected++; continue; }
      const { t_received, ...record } = entry.record;
      if (SCREEN_SOURCES.has(record.source)) {
        const matches = screenMatches.all(record.id, record.source, record.source_ref ?? null);
        const conflict = matches.some(({id, text_hash}) => {
          const stored = hub.stored(id)!;
          return (stored.body_expired || screenTextExpired(record)) &&
            !screenDigestMatches(stored, text_hash, record, entry.digest);
        });
        if (conflict) { counts.rejected++; continue; }
      }
      const special = record.source === "manual.correction" && record.source_ref?.startsWith("history-private:");
      if (special) {
        // Only replay the precise reserved shape produced by a historical privacy withdrawal.
        // Ordinary ingest forbids minting this source ref, so validate via ingest without it.
        if (record.sensitivity !== "private" || record.kind !== "event" || record.capture.method !== "manual" ||
            withdrawalKey.exec(record.source_ref!)?.[1] !== record.id || !record.corrects) {
          counts.rejected++;
          continue;
        }
        if (duplicate.get(record.id, record.source_ref, record.id, record.source_ref)) { counts.skipped++; continue; }
      }
      const result = hub.ingest([special ? { ...record, source_ref: null } : record], undefined, undefined,
        { importedScreenDigest: entry.digest, cutImport: "file" });
      if (result.accepted) {
        received.run(t_received, record.source_ref ?? null, record.id);
      }
      counts.imported += result.accepted;
      counts.skipped += result.duplicates;
      counts.rejected += result.rejected.length;
    }
    return counts;
  });

  const totals: Counts = { imported: 0, skipped: 0, rejected: 0 };
  async function flush(batch: (ImportedRecord | null)[]) {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = write(batch);
        totals.imported += result.imported;
        totals.skipped += result.skipped;
        totals.rejected += result.rejected;
        return;
      } catch (error) {
        if (!isDatabaseBusy(error) || attempt >= 5) throw error;
        await Bun.sleep(50 * (attempt + 1));
      }
    }
  }
  let batch: (ImportedRecord | null)[] = [], bytes = 0;
  const input = createReadStream(file);
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      batch.push(recordForImport(line, manifest));
      bytes += Buffer.byteLength(line);
      if (batch.length < 32 && bytes < 1024 * 1024) continue;
      await flush(batch);
      batch = [];
      bytes = 0;
      // Give the live writer a chance to acquire its next lock between import batches.
      await Bun.sleep(0);
    }
    if (batch.length) await flush(batch);
  } finally { lines.close(); input.destroy(); }
  return totals;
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
