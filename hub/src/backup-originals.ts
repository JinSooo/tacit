import { dlopen, ptr, toBuffer, type Pointer } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openBytes, sealBytes, unsealBytes } from "./backup-envelope.ts";
import { isSafeWindowsChild } from "./file-operations.ts";
import { openHistoryReadOnly } from "./db.ts";
import { playbackProof } from "./archive-playback-proof.ts";
import type { AudioReceipt } from "./linked-audio-proof.ts";
import { openSecretStore, secretBackendOf } from "./secrets/index.ts";
import { readDpapiAudioKey } from "./secrets/dpapi.ts";

const ulid = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const day = /^\d{4}-\d\d-\d\d$/;
const segment = /^(mic|sys)-\d{4,12}\.enc$/;
const hex = /^[0-9a-f]{64}$/;
const maxFile = 64 * 1024 * 1024;
const header = Buffer.from("RAAE1");
export const originalsError = (code: "backup_media_unavailable" | "backup_media_missing" |
  "backup_file_changed" | "backup_source_unsafe" | "backup_bundle_invalid" | "backup_cut_unverified") =>
  Object.assign(new Error(code), { code });
function check(ok: unknown): asserts ok {
  if (!ok) throw originalsError("backup_media_unavailable");
}
const exists = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("base64");

function checked(path: string, folder: boolean) {
  const stat = lstatSync(path);
  if (!(folder ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
      (process.platform === "win32" && !isSafeWindowsChild(dirname(path), path))) throw originalsError("backup_source_unsafe");
  return stat;
}
function entries(path: string) {
  if (!exists(path)) return [];
  checked(path, true);
  return readdirSync(path).sort();
}
function file(path: string, limit = maxFile) {
  const before = checked(path, false);
  check(before.size > 0 && before.size <= limit);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bytes = readFileSync(fd), after = fstatSync(fd);
    check(after.isFile() && after.ino === before.ino && after.dev === before.dev && after.nlink === 1 &&
      bytes.length === before.size && after.size === before.size && after.mtimeMs === before.mtimeMs);
    return bytes;
  } finally { closeSync(fd); }
}

// Windows frames use per-user DPAPI, not the recorder key. Convert only a
// locally registered frame, in memory, with the same record binding as capture.rs.
function frameAPI() {
  const crypt = dlopen("crypt32.dll", {
    CryptUnprotectData: { args: ["ptr", "ptr", "ptr", "ptr", "ptr", "u32", "ptr"], returns: "i32" },
  });
  const kernel = dlopen("kernel32.dll", { LocalFree: { args: ["ptr"], returns: "ptr" } });
  return { crypt, kernel };
}
let windows: ReturnType<typeof frameAPI> | undefined;
function unprotectFrame(data: Buffer, id: string) {
  check(process.platform === "win32");
  const { crypt, kernel } = windows ??= frameAPI();
  const entropy = Buffer.from("tacit/visual-frame/v1/" + id);
  const blob = (buf: Buffer) => {
    const result = Buffer.alloc(16);
    result.writeUInt32LE(buf.length);
    result.writeBigUInt64LE(BigInt(ptr(buf)), 8);
    return result;
  };
  const out = Buffer.alloc(16), input = blob(data), binding = blob(entropy);
  check(crypt.symbols.CryptUnprotectData(input, null, binding, null, null, 1, out));
  const pointer = Number(out.readBigUInt64LE(8)) as Pointer;
  try {
    const length = out.readUInt32LE();
    check(pointer && length && length <= 6_000_000);
    const plain = toBuffer(pointer, 0, length);
    const result = Buffer.from(plain);
    plain.fill(0);
    return result;
  } finally { kernel.symbols.LocalFree(pointer); }
}

// An expired screenshot can remain on disk until the next purge. Follow
// FrameVault and visual::expired even when the capture process isn't running.
function frameRetention(directory: string, windows: boolean) {
  if (windows) {
    const path = join(directory, "visual-settings.json");
    if (!exists(path)) return 30;
    const days = JSON.parse(file(path, 64 * 1024).toString("utf8")).days;
    check(Number.isSafeInteger(days) && days >= 0);
    return days as number;
  }
  check(process.platform === "darwin");
  const setting = spawnSync("/usr/bin/defaults", ["read", "top.jinso.tacit", "visualFrames.days"],
    { encoding: "utf8", timeout: 4000, maxBuffer: 4096, env: { LANG: "C", LC_ALL: "C" } });
  if (setting.status === 1 && /does not exist|Could not find key|Domain .* not found/.test(setting.stderr)) return 30;
  check(setting.status === 0 && /^-?\d+$/.test(setting.stdout.trim()));
  return Math.max(0, Number(setting.stdout.trim()));
}

export type OriginalSource = { audioKey: () => Buffer; windows: boolean; frameDays?: () => number };
export function desktopOriginals(directory: string): OriginalSource {
  const backend = secretBackendOf();
  return {
    windows: backend === "dpapi",
    frameDays() {
      check(backend === "dpapi" || backend === "keychain");
      return frameRetention(directory, backend === "dpapi");
    },
    audioKey() {
      if (backend === "dpapi") {
        const key = readDpapiAudioKey(directory);
        check(key?.length === 32);
        return key;
      }
      check(backend === "keychain");
      const value = openSecretStore({ dataDir: directory }).read("audio-key-hex");
      check(value && hex.test(value));
      return Buffer.from(value, "hex");
    },
  };
}

type Original = { name: string; bytes: Buffer; time?: string };
export type MediaScope = "include" | "exclude" | "audio" | "frames";
export type MediaCounts = { recordings: number; frames: number; pending: number };
export type MediaObject = { name: string; hash: string; size: number; tag?: string; time?: string };
export type Originals = { version: 1; files: MediaObject[]; counts: MediaCounts };
export const newOriginals = (): Originals => ({ version: 1, files: [], counts: { recordings: 0, frames: 0, pending: 0 } });

function document(bytes: Buffer, key: Buffer, name: string) {
  const data = bytes.subarray(0, header.length).equals(header) ? openBytes(bytes.subarray(header.length), key, name) : bytes;
  try { return JSON.parse(data.toString("utf8")); }
  finally { if (data !== bytes) data.fill(0); }
}

type Piece = { startFrame: number; count: number; generation: number; type: string; fileID?: string; ciphertext?: string };
type CutBlock = { file: string; generation: number; timing: { input: number; ciphertext: string }; track: string; parts: Piece[] };
type CutInfo = { generation: number; pieces?: [string, string][]; kept?: boolean };
// Removing a surviving piece does not advance the cut generation. Do
// not copy a track until its authenticated references match the snapshot.
export function liveCutPieces(db: ReturnType<typeof openHistoryReadOnly>) {
  const parts = new Map<string, Map<string, string>>();
  for (const { origin, root, ref } of db.prepare<[], { origin: string; root: string; ref: string }>(`
    SELECT t.origin,f.new_id root,f.new_ref ref FROM cut_targets t
      JOIN cut_fragments f ON f.op=t.op AND f.root=t.root
      JOIN cut_roots r ON r.origin=t.origin AND r.owner=t.owner AND r.root=f.new_id
      JOIN records a ON a.id=r.root AND a.source_ref=f.new_ref
    ORDER BY f.new_id
  `).iterate()) {
    if (!parts.has(origin)) parts.set(origin, new Map());
    parts.get(origin)!.set(root, ref);
  }
  return parts;
}

export function sameCutPieces(cut: CutInfo | null, pieces: Map<string, string> | undefined, deleted: Set<string>) {
  return !!pieces && !!cut?.pieces && cut.pieces.length === pieces.size &&
    new Set(cut.pieces.map(([root]) => root)).size === pieces.size &&
    cut.pieces.every(([root, ref]) => pieces.get(root) === ref && !deleted.has(ref));
}

type Manifest = CutInfo & { blocks: Record<string, CutBlock>; timings: Record<string, { ciphertext: string }> };
export type ArchiveSelection = (id: string, transcript: string | undefined, cut: CutInfo | null, end: number) => boolean;
function cutBox(id: string, key: Buffer, purpose: string, bytes: Buffer) {
  const plain = openBytes(bytes, key, "tacit/audio-cut/1/" + id + "/" + purpose);
  try { return JSON.parse(plain.toString("utf8")); }
  finally { plain.fill(0); }
}

// Use the active, authenticated cut manifest. The original segment may still
// exist during cleanup. It is never a fallback for a replaced recording.
function cutManifest(dir: string, id: string, key: Buffer, win: boolean): Manifest | (CutInfo & { hashes: number[][] }) | null | "pending" {
  const marker = join(dir, ".cut-state");
  if (exists(join(dir, ".cut-journal"))) return "pending";
  if (!exists(marker)) return exists(join(dir, ".cut-fence")) ? "pending" : null;
  const bytes = file(marker);
  if (win) {
    check(bytes.subarray(0, header.length).equals(header));
    const state = document(bytes, key, ".cut-state");
    check(state.origin === id);
    return state.pending || (state.receipt && state.receipt[2] !== true) ? "pending" :
      state.generation ? { generation: state.generation, hashes: state.hashes, kept: !!state.kept_remainder,
        pieces: state.fragments?.map((f: { record: string; reference: string }) => [f.record, f.reference]) } : null;
  }
  const state = cutBox(id, key, "state", bytes);
  if (state.removing || state.plan || state.candidate || (state.progress && state.progress.phase !== "cleaned")) return "pending";
  if (!state.active) return null;
  const { generation, digest: expected } = state.active;
  check(Number.isSafeInteger(generation) && generation > 0);
  const folder = join(dir, ".cut-" + generation);
  checked(folder, true);
  const sealed = file(join(folder, "manifest"));
  check(digest(sealed) === expected);
  const manifest = cutBox(id, key, "manifest/" + generation, sealed);
  check(manifest.generation === generation && manifest.blocks && manifest.timings);
  return { ...manifest, kept: !!state.keptRemainder,
    pieces: state.playback?.map((f: { recordID: string; sourceRef: string }) => [f.recordID, f.sourceRef]) };
}

// A partially deleted Mac segment consists of retained 16 kHz float samples
// and holes. Preserve the samples without re-encoding and leave the holes silent.
function wave(dir: string, id: string, key: Buffer, name: string, block: CutBlock) {
  const frames = block.timing.input;
  check(block.file === name && name.startsWith(block.track + "-") && Number.isSafeInteger(block.generation) &&
    block.generation > 0 && Number.isSafeInteger(frames) && frames > 0 && frames <= (maxFile - 44) / 4);
  const path = join(dir, ".cut-" + block.generation);
  const result = Buffer.alloc(44 + frames * 4);
  result.write("RIFF"); result.writeUInt32LE(result.length - 8, 4); result.write("WAVEfmt ", 8);
  result.writeUInt32LE(16, 16); result.writeUInt16LE(3, 20); result.writeUInt16LE(1, 22);
  result.writeUInt32LE(16000, 24); result.writeUInt32LE(64000, 28); result.writeUInt16LE(4, 32);
  result.writeUInt16LE(32, 34); result.write("data", 36); result.writeUInt32LE(frames * 4, 40);
  let cursor = 0;
  for (const part of block.parts) {
    check(part.startFrame === cursor && part.generation === block.generation &&
      Number.isSafeInteger(part.count) && part.count > 0 && cursor + part.count <= frames);
    if (part.type === "f32le") {
      check(part.fileID && /^[a-f0-9-]{36}$/i.test(part.fileID));
      checked(path, true); // All-silent blocks may legitimately have no folder.
      const encrypted = file(join(path, part.fileID));
      check(digest(encrypted) === part.ciphertext);
      const purpose = [id, "f32le", name, block.track, block.generation, cursor, part.count, part.fileID].join("/");
      const samples = openBytes(encrypted, key, "tacit/audio-cut/1/" + purpose);
      check(samples.length === part.count * 4);
      samples.copy(result, 44 + cursor * 4);
      samples.fill(0);
    } else check(part.type === "zero" && !part.fileID && !part.ciphertext);
    cursor += part.count;
  }
  check(cursor === frames);
  return result;
}

type Segment = { file: string; track: string; t_start: string; t_end: string };
type Session = { id: string; status: string; segments: Segment[]; t_start: string; t_end: string; removing_original_audio?: boolean;
  transcript_device?: string; saved_transcript_id?: string };

// Mac audio.pack is only a local container. Keep backing up the same portable
// AAC objects so a layout change neither re-uploads nor renames any originals.
function unpackAudio(bytes: Buffer, key: Buffer, meta: Session) {
  check(bytes.length > 4);
  const end = bytes.length - 4, length = bytes.readUInt32BE(end);
  check(length >= 28 && length <= 4 * 1024 * 1024 && length < end);
  const entries = cutBox(meta.id, key, "pack-v1", bytes.subarray(end - length, end));
  check(Array.isArray(entries));
  const expected = new Set(meta.segments.map(item => item.file)), found = new Map<string, Buffer>();
  let offset = 0;
  for (const {name, bytes: size, digest: hash} of entries) {
    check(typeof name === "string" && !found.has(name) && Number.isSafeInteger(size) && size >= 28 && size <= end - length - offset);
    const clip = name.endsWith(".timing") ? name.slice(0, -7) : name;
    check(segment.test(clip) && expected.has(clip));
    const data = bytes.subarray(offset, offset + size);
    check(digest(data) === hash);
    found.set(name, data);
    offset += size;
  }
  check(offset === end - length && expected.size === meta.segments.length);
  for (const name of expected) check(found.has(name));
  return found;
}

type LinkedSource = {
  root: string; device: string; receipts: Map<string, AudioReceipt>; expired?: Set<string>;
  only?: { date: string; id: string };
  rechecks: (() => void)[];
};

// Locate each recording once, without opening clips already archived. An
// ambiguous local folder or receipt is never a basis for long-term storage.
export function linkedRecordingLocations(root: string, proof: AudioReceipt[], includeExpired: boolean) {
  const found = new Map<string, string | null>(), unique = new Set<string>();
  for (const date of entries(root).filter(name => day.test(name))) {
    for (const id of entries(join(root, date)).filter(name => ulid.test(name))) {
      found.set(id, found.has(id) ? null : date);
    }
  }
  for (const { id } of proof) {
    if (unique.has(id)) found.set(id, null);
    unique.add(id);
  }
  return proof.flatMap(receipt => {
    const date = found.get(receipt.id);
    return date || (includeExpired && date === undefined) ? [{ date, receipt }] : [];
  });
}

function* recordings(dataDir: string, key: () => Buffer, win: boolean, generations: Map<string, number>,
  deleted: Set<string>, counts: MediaCounts, linked?: LinkedSource, policy?: {
    days: number; purge: number; archive?: ArchiveSelection; pieces?: ReturnType<typeof liveCutPieces>;
  }, history?: ReturnType<typeof openHistoryReadOnly>): Generator<Original> {
  const root = linked?.root ?? join(dataDir, "audio");
  const only = linked?.only;
  if (only) {
    check(day.test(only.date) && ulid.test(only.id));
    checked(root, true);
    checked(join(root, only.date), true);
  }
  for (const date of only ? [only.date] : entries(root).filter(name => day.test(name))) {
    for (const id of only ? [only.id] : entries(join(root, date)).filter(name => ulid.test(name))) {
      if (linked?.expired?.has(id)) continue;
      const dir = join(root, date, id);
      checked(dir, true);
      const metaPath = join(dir, "meta.json");
      if (!exists(metaPath)) {
        // Audio may have landed just before the first metadata write was
        // interrupted. Report the gap without reading or exporting those bytes.
        if (!deleted.has(id) && entries(dir).some(name => name === "audio.pack" || segment.test(name))) counts.pending++;
        continue;
      }
      const original = file(metaPath, 4 * 1024 * 1024);
      if (linked && !original.subarray(0, header.length).equals(header)) { counts.pending++; continue; }
      const meta: Session = document(original, key(), "meta.json");
      check(meta.id === id && meta.t_start.startsWith(date) && Array.isArray(meta.segments));
      if (meta.removing_original_audio) continue;
      if (meta.status === "open" || !meta.t_end) { counts.pending++; continue; }
      check(["done", "skipped", "failed", "closed", "waiting_me"].includes(meta.status));
      const statePath = join(dir, ".cut-state");
      const stamp = () => exists(statePath) ? digest(file(statePath)) : null;
      const initial = stamp(), manifest = cutManifest(dir, id, key(), win);
      const generation = generations.get(id) ?? 0;
      if (manifest === "pending" || (manifest?.generation ?? 0) < generation) { counts.pending++; continue; }
      if (deleted.has(id) && !manifest) continue;
      if (!linked && !policy?.archive && (generation || manifest?.pieces) &&
          !sameCutPieces(manifest, policy?.pieces?.get(id), deleted)) {
        counts.pending++;
        continue;
      }
      // A per-recording extension (also inherited by surviving cut pieces)
      // is only for local playback. Never use its presence to extend upload
      // authority. Long-term storage also excludes stale, not-yet-purged files.
      const end = Date.parse(meta.t_end);
      if (policy) {
        const checkExpiry = policy.archive || manifest?.kept || exists(join(dir, "retention.enc"));
        if (checkExpiry || policy.purge !== -Infinity) check(Number.isFinite(end));
        if (end < policy.purge || (checkExpiry && policy.days && end < Date.now() - policy.days * 86_400_000)) continue;
      }
      const packPath = join(dir, "audio.pack");
      const pack = !win && exists(packPath);
      check(!pack || !manifest);
      if (policy?.archive) {
        if (!policy.archive(id, meta.saved_transcript_id, manifest, end)) { counts.pending++; continue; }
        if (!pack) {
          const missing = meta.segments.filter(({ file }) => {
            check(typeof file === "string" && segment.test(file));
            return !(manifest && "blocks" in manifest && manifest.blocks[file]) && !exists(join(dir, file));
          }).length;
          if (missing) {
            if (missing !== meta.segments.length) counts.pending++;
            continue;
          }
        }
      }
      if (linked) {
        // A retained directory or a matching time alone isn't a receipt. Only
        // current, signed-in recordings with complete, uncut tracks qualify.
        const ref = linked.receipts.get(id);
        if (!ref || meta.status !== "done" || manifest || exists(join(dir, ".cut-fence")) ||
            (win ? meta.transcript_device !== linked.device || ref.root !== id : meta.saved_transcript_id !== ref.root) ||
            Date.parse(meta.t_start) !== ref.start || Date.parse(meta.t_end) !== ref.end ||
            !meta.segments.length || (!pack && meta.segments.some(s => !segment.test(s.file) || !exists(join(dir, s.file))))) {
          counts.pending++;
          continue;
        }
        const files = [metaPath, ...(pack ? [packPath] : meta.segments.map(s => join(dir, s.file)))];
        const previous = files.map(path => checked(path, false));
        linked.rechecks.push(() => {
          checked(root, true);
          checked(join(root, date), true);
          checked(dir, true);
          check(initial === stamp() && !exists(join(dir, ".cut-journal")) && !exists(join(dir, ".cut-fence")));
          for (const [i, path] of files.entries()) {
            const stat = checked(path, false), old = previous[i]!;
            check(stat.dev === old.dev && stat.ino === old.ino && stat.size === old.size &&
              stat.mtimeMs === old.mtimeMs && stat.ctimeMs === old.ctimeMs);
          }
        });
      }
      const packed = pack ? unpackAudio(file(packPath), key(), meta) : null;
      const prefix = "audio/" + date + "/" + id + "/";
      const clips: Segment[] = [];
      const hashes: string[] = [];
      const seen = new Set<string>();
      for (const [i, part] of meta.segments.entries()) {
        const name = part.file;
        check(typeof name === "string" && segment.test(name) && name.startsWith(part.track + "-") && ["mic", "sys"].includes(part.track) && !seen.has(name));
        seen.add(name);
        let bytes: Buffer, ext: string;
        const mac = manifest && "blocks" in manifest ? manifest : null;
        const block = mac?.blocks[name];
        if (block && mac) {
          check(block.generation <= mac.generation && mac.timings[name]?.ciphertext === block.timing.ciphertext);
          bytes = wave(dir, id, key(), name, block);
          ext = ".wav";
        } else {
          const path = join(dir, name);
          if (!packed && !exists(path)) continue; // Local retention may have removed the audio.
          const encrypted = packed ? packed.get(name)! : file(path);
          if (mac) check(mac.timings[name]?.ciphertext === digest(encrypted));
          if (manifest && "hashes" in manifest) {
            const hash = manifest.hashes[i];
            check(hash && Buffer.from(hash).toString("base64") === digest(encrypted));
          }
          if (history && !manifest) hashes.push(digest(encrypted));
          bytes = openBytes(encrypted, key(), "");
          check(win ? bytes.toString("ascii", 0, 4) === "fLaC" : bytes[0] === 255 && (bytes[1]! & 0xf6) === 0xf0);
          ext = win ? ".flac" : ".aac";
        }
        const output = name.slice(0, -4) + ext;
        clips.push({ file: output, track: part.track, t_start: part.t_start, t_end: part.t_end });
        yield { name: prefix + output, bytes };
      }
      // Publication may have removed the very last loose clip while enumerating.
      if (!win && exists(packPath) !== pack) throw originalsError("backup_file_changed");
      if (linked || policy?.archive) check(clips.length === meta.segments.length);
      if (!clips.length) continue;
      if (clips.length < meta.segments.length) counts.pending++;
      // Only timing and track information, never recorder state, speaker profiles or work queues.
      const playback = original.subarray(0, header.length).equals(header) && !manifest
        ? playbackProof(history, meta, win, hashes, name => cutBox(id, key(), "timing/" + name,
            packed ? packed.get(name + ".timing")! : file(join(dir, name + ".timing"), 16 * 1024)), root => {
            const lines = file(join(dir, ".cut-lines"), 4 * 1024 * 1024);
            if (!win) return cutBox(id, key(), "locators/" + root, lines);
            check(lines.subarray(0, header.length).equals(header));
            return document(lines, key(), ".cut-lines");
          }) : undefined;
      const info = { id, t_start: meta.t_start, t_end: meta.t_end, segments: clips, playback };
      // Keep the recording clock in the encrypted index. A picker must not
      // have to download every session's metadata just to show its start.
      const time = meta.t_start.slice(11, 19);
      yield { name: prefix + "meta.json", bytes: Buffer.from(JSON.stringify(info)),
        ...(/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(time) ? { time } : {}) };
      check(original.equals(file(metaPath)) && initial === stamp() && !exists(join(dir, ".cut-journal")));
      counts.recordings++;
    }
  }
}

function* originals(dataDir: string, snapshot: string, key: string, source: OriginalSource, counts: MediaCounts, scope: MediaScope,
  archive?: ArchiveSelection) {
  const db = openHistoryReadOnly(snapshot, key);
  let audioKey: Buffer | undefined;
  const audio = () => audioKey ??= source.audioKey();
  try {
    if (scope === "include" || scope === "audio") {
      const generations = new Map<string, number>(), deleted = new Set<string>();
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='cut_origins'").get()) {
        for (const row of db.prepare<[], { origin: string; generation: number }>(
          "SELECT origin, max(generation) AS generation FROM cut_origins WHERE generation>0 GROUP BY origin").all()) {
          generations.set(row.origin, row.generation);
        }
      }
      for (const row of db.prepare<[], { ref: string }>("SELECT source_ref AS ref FROM tombstones WHERE source_ref IS NOT NULL").all()) {
        deleted.add(row.ref);
      }
      const settings = db.prepare<[string], { v: string }>("SELECT v FROM audio_settings WHERE k=?");
      const days = JSON.parse(settings.get("retention_days")?.v ?? "7");
      const cleared = settings.get("purge_before");
      const purge = cleared ? Date.parse(JSON.parse(cleared.v)) : -Infinity;
      check(Number.isInteger(days) && days >= 0 && days <= 365 && !Number.isNaN(purge));
      const pieces = !archive && generations.size ? liveCutPieces(db) : undefined;
      yield* recordings(dataDir, audio, source.windows, generations, deleted, counts, undefined,
        { days, purge, archive, pieces }, archive ? db : undefined);
    }
    if (scope !== "include" && scope !== "frames") return;
    const root = join(dataDir, "visual-frames");
    if (!exists(root)) return;
    checked(root, true);
    const frames = db.prepare<[string], { id: string; t_start: string }>(
      "SELECT id,t_start FROM records WHERE source=? AND kind='event' AND json_extract(context,'$.extra.visual_frame')=1 ORDER BY id");
    const dates: Record<string, string> = {};
    let days: number | undefined;
    for (const { id, t_start } of frames.iterate(source.windows ? "windows.screen" : "mac.screen")) {
      if (!ulid.test(id)) continue;
      const path = join(root, id + ".frame");
      if (!exists(path)) continue;
      days ??= source.frameDays?.() ?? 30;
      if (days > 0 && Date.now() - checked(path, false).mtimeMs >= days * 86_400_000) continue;
      const sealed = file(path, 8 * 1024 * 1024);
      const bytes = source.windows ? unprotectFrame(sealed, id) : openBytes(sealed, audio(), id);
      check(source.windows ? bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" :
        bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255);
      const name = id + (source.windows ? ".png" : ".jpg");
      dates[name] = t_start;
      yield { name: "visual-frames/" + name, bytes };
      counts.frames++;
    }
    if (counts.frames && !archive) yield { name: "visual-frames/times.json", bytes: Buffer.from(JSON.stringify(dates)) };
  } finally {
    audioKey?.fill(0);
    db.close();
  }
}

function objectID(key: string, store: string, input: Original) {
  return createHmac("sha256", key).update("tacit-incremental/media/" + store + "/" + input.name + "\0")
    .update(input.bytes).digest("hex");
}

// Use the actual selection, including cut audio and the time index. No extra
// encryption pass or output files are needed to count the v1 nonce and tag.
export function estimateOriginals(dataDir: string, snapshot: string, key: string, store: string,
  scope: MediaScope, source = desktopOriginals(dataDir)) {
  const index = newOriginals();
  for (const input of originals(dataDir, snapshot, key, source, index.counts, scope)) {
    try {
      check(input.bytes.length > 0 && input.bytes.length <= maxFile);
      index.files.push({ name: input.name, hash: objectID(key, store, input), size: input.bytes.length + 28, time: input.time });
    } finally { input.bytes.fill(0); }
  }
  return index;
}

export function* archiveOriginals(dataDir: string, snapshot: string, key: string, store: string,
  index: Originals, scope: MediaScope, source = desktopOriginals(dataDir), archive?: ArchiveSelection) {
  yield* encryptedInputs(originals(dataDir, snapshot, key, source, index.counts, scope, archive), key, store, index);
}

export function archiveFrameTimes(dates: Record<string, string>, key: string, store: string, index: Originals) {
  return encryptedInputs([{ name: "visual-frames/times.json", bytes: Buffer.from(JSON.stringify(dates)) }], key, store, index);
}

export function linkedRecordings(root: string, device: string, proof: AudioReceipt[], audio: Buffer, windows: boolean,
  key: string, store: string, index: Originals, date?: string, expired?: Set<string>) {
  const receipts = new Map(proof.map(entry => [entry.id, entry]));
  const rechecks: (() => void)[] = [];
  if (date !== undefined) check(proof.length === 1);
  const only = date === undefined ? undefined : { date, id: proof[0]!.id };
  const inputs = recordings(root, () => audio, windows, new Map(), new Set(), index.counts, { root, receipts, device, rechecks, only, expired });
  return { blocks: encryptedInputs(inputs, key, store, index), check: () => rechecks.forEach(recheck => recheck()) };
}

function* encryptedInputs(inputs: Iterable<Original>, key: string, store: string, index: Originals) {
  for (const input of inputs) {
    try {
      check(input.bytes.length > 0 && input.bytes.length <= maxFile);
      const hash = objectID(key, store, input);
      const bytes = sealBytes(input.bytes, key, "media/" + store, hash);
      const item: MediaObject = { name: input.name, hash, size: bytes.length, time: input.time };
      index.files.push(item);
      input.bytes.fill(0);
      yield { item, bytes };
    } catch (error) { input.bytes.fill(0); throw error; }
  }
}

function validName(name: string) {
  const p = name.split("/");
  if (p.length === 2 && p[0] === "visual-frames") {
    return p[1] === "times.json" || (ulid.test(p[1]!.slice(0, -4)) && /\.(jpg|png)$/.test(p[1]!));
  }
  return p.length === 4 && p[0] === "audio" && day.test(p[1]!) && ulid.test(p[2]!) &&
    (p[3] === "meta.json" || /^(mic|sys)-\d{4,12}\.(aac|flac|wav)$/.test(p[3]!));
}

export function validateOriginals(index?: Originals, requireFiles = true) {
  if (!index) throw originalsError("backup_media_missing");
  check(index.version === 1 && Array.isArray(index.files));
  const names = new Set<string>();
  for (const item of index.files) {
    check(typeof item.name === "string" && validName(item.name) && !names.has(item.name) &&
      typeof item.hash === "string" && hex.test(item.hash) && Number.isSafeInteger(item.size) && item.size > 28 && item.size <= maxFile + 28);
    names.add(item.name);
  }
  if (requireFiles && !names.size) throw originalsError("backup_media_missing");
  return index;
}
export function recoverOriginal(item: MediaObject, bytes: Buffer, key: string, store: string) {
  if (bytes.length !== item.size) throw originalsError("backup_file_changed");
  const plain = unsealBytes(bytes, key, "media/" + store, item.hash);
  if (objectID(key, store, { name: item.name, bytes: plain }) !== item.hash) {
    plain.fill(0);
    throw originalsError("backup_file_changed");
  }
  return plain;
}
export function matchesOriginal(item: MediaObject, bytes: Buffer, key: string, store: string) {
  try { recoverOriginal(item, bytes, key, store).fill(0); return true; }
  catch { return false; }
}
