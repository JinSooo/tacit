import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { openArchive, writeArchive, type Archive } from "./backup-archive.ts";
import { backupError } from "./backup.ts";
import { seal, unseal } from "./backup-envelope.ts";
import { linkedRecordings, newOriginals, validateOriginals, type MediaObject, type Originals } from "./backup-originals.ts";
import { backupRecordings } from "./backup-recordings.ts";
import type { AudioReceipt } from "./linked-audio-proof.ts";

export const recordingPoint = "recordings";
export const validSlot = (id: unknown): id is string => typeof id === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
export const recordingFile = (slot: string) => "Computer-" + slot.slice(0, 8) + ".tacit-backup";
export function recordingArchiveName(key: string, slot: string, receipt: AudioReceipt) {
  // Proof revisions also change for unrelated arrivals. Bind this object's
  // name to its own receipt and grant, never the whole batch or its title.
  const { id, root, start, end } = receipt;
  return createHmac("sha256", key).update(JSON.stringify(["linked-archive/v1", slot, id, root, start, end]))
    .digest("hex") + ".tacit-backup";
}
export const recordingSecret = () => "TACIT_RECORDINGS_V1_SECRET=" + randomBytes(32).toString("base64url");
export function validRecordingSecret(value: unknown): value is string {
  return typeof value === "string" && /^TACIT_RECORDINGS_V1_SECRET=[a-zA-Z0-9_-]{43}$/.test(value);
}

const format = "tacit-recordings";
const purpose = "linked-recordings/v1";
type Index = { format: typeof format; version: 1; store: string; created_at: string; metadata: string };
const aad = (row: Omit<Index, "metadata">) => JSON.stringify([row.format, row.version, row.store, row.created_at]);
const invalid = () => backupError("backup_bundle_invalid");

export function recordingIndex(archive: Archive) {
  const row = archive.index as Index | null;
  if (row?.format !== format) return;
  if (row.version !== 1 || !validSlot(row.store) || typeof row.created_at !== "string" ||
      !Number.isFinite(Date.parse(row.created_at)) || new Date(row.created_at).toISOString() !== row.created_at ||
      typeof row.metadata !== "string" || row.metadata.length < 40 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(row.metadata) || Object.keys(row).length !== 5) throw invalid();
  return row;
}

// Linked backups have no history.db, local hub keys, user settings or speaker
// data. The encrypted media index is independent of the receiving machine.
export function writeRecordings(scratch: string, root: string, device: string, proof: AudioReceipt[], audio: Buffer,
  windows: boolean, key: string, active: () => void, date?: string, expired?: Set<string>) {
  const store = randomUUID(), media = newOriginals();
  const source = linkedRecordings(root, device, proof, audio, windows, key, store, media, date, expired);
  const beforePublish = () => { active(); source.check(); };
  const archive = writeArchive(scratch, append => {
    for (const { bytes } of source.blocks) append(bytes);
    if (!media.counts.recordings) throw Object.assign(new Error("empty"), { code: "empty", pending: media.counts.pending });
    backupRecordings(validateOriginals(media));
    const row = { format, version: 1, store, created_at: new Date().toISOString() } as const;
    return { index: { ...row, metadata: seal(media, key, purpose, aad(row)) }, beforePublish };
  });
  return { ...archive, check: beforePublish, ...media.counts };
}

export function openRecordings(path: string, key: string) {
  if (!validRecordingSecret(key)) throw backupError("backup_key_invalid");
  const archive = openArchive(path);
  try {
    const row = recordingIndex(archive);
    if (!row) throw invalid();
    let index: unknown;
    try { index = unseal(row.metadata, key, purpose, aad(row)); }
    catch { throw backupError("backup_key_invalid"); }
    const media = validateOriginals(index as Originals);
    if (!media.counts || media.counts.frames !== 0 || !Number.isSafeInteger(media.counts.pending) || media.counts.pending < 0 ||
        media.files.some(item => !item.name.startsWith("audio/"))) throw invalid();
    backupRecordings(media);
    const offsets = new Map<MediaObject, number>();
    let pos = 0;
    for (const item of media.files) { offsets.set(item, pos); pos += item.size; }
    if (pos !== archive.bodyLength) throw backupError("backup_file_changed");
    return { media, store: { id: row.store }, check: archive.check, close: archive.close,
      read: (item: MediaObject) => archive.read(offsets.get(item)!, item.size) };
  } catch (error) { archive.close(); throw error; }
}
