import { dlopen, ptr, toBuffer, type Pointer } from "bun:ffi";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { openBytes, sealBytes, unsealBytes } from "./backup-envelope.ts";
import { isSafeWindowsChild } from "./file-operations.ts";
import { openHistoryReadOnly } from "./db.ts";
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

type Original = { name: string; bytes: Buffer };
export type MediaScope = "include" | "exclude" | "audio" | "frames";
export type MediaCounts = { recordings: number; frames: number; pending: number };
export type MediaObject = { name: string; hash: string; size: number; tag?: string };
export type Originals = { version: 1; files: MediaObject[]; counts: MediaCounts };
export const newOriginals = (): Originals => ({ version: 1, files: [], counts: { recordings: 0, frames: 0, pending: 0 } });

function document(bytes: Buffer, key: Buffer, name: string) {
  const data = bytes.subarray(0, header.length).equals(header) ? openBytes(bytes.subarray(header.length), key, name) : bytes;
  try { return JSON.parse(data.toString("utf8")); }
  finally { if (data !== bytes) data.fill(0); }
}

type Piece = { startFrame: number; count: number; generation: number; type: string; fileID?: string; ciphertext?: string };
type CutBlock = { file: string; generation: number; timing: { input: number; ciphertext: string }; track: string; parts: Piece[] };
type Manifest = { generation: number; blocks: Record<string, CutBlock>; timings: Record<string, { ciphertext: string }> };
function cutBox(id: string, key: Buffer, purpose: string, bytes: Buffer) {
  return JSON.parse(openBytes(bytes, key, "tacit/audio-cut/1/" + id + "/" + purpose).toString("utf8"));
}

// Use the active, authenticated cut manifest. The original segment may still
// exist during cleanup. It is never a fallback for a replaced recording.
function cutManifest(dir: string, id: string, key: Buffer, win: boolean): Manifest | { generation: number; hashes: number[][] } | null | "pending" {
  const marker = join(dir, ".cut-state");
  if (exists(join(dir, ".cut-journal"))) return "pending";
  if (!exists(marker)) return exists(join(dir, ".cut-fence")) ? "pending" : null;
  const bytes = file(marker);
  if (win) {
    check(bytes.subarray(0, header.length).equals(header));
    const state = document(bytes, key, ".cut-state");
    check(state.origin === id);
    return state.pending || (state.receipt && state.receipt[2] !== true) ? "pending" :
      state.generation ? { generation: state.generation, hashes: state.hashes } : null;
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
  return manifest;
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
type Session = { id: string; status: string; segments: Segment[]; t_start: string; t_end: string; removing_original_audio?: boolean };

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

function* recordings(dataDir: string, key: () => Buffer, win: boolean, generations: Map<string, number>,
  deleted: Set<string>, counts: MediaCounts): Generator<Original> {
  const root = join(dataDir, "audio");
  for (const date of entries(root).filter(name => day.test(name))) {
    for (const id of entries(join(root, date)).filter(name => ulid.test(name))) {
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
      const packPath = join(dir, "audio.pack");
      const pack = !win && exists(packPath);
      check(!pack || !manifest);
      const packed = pack ? unpackAudio(file(packPath), key(), meta) : null;
      const prefix = "audio/" + date + "/" + id + "/";
      const clips: Segment[] = [];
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
      if (!clips.length) continue;
      if (clips.length < meta.segments.length) counts.pending++;
      // Only timing and track information, never recorder state, speaker profiles or work queues.
      const info = { id, t_start: meta.t_start, t_end: meta.t_end, segments: clips };
      yield { name: prefix + "meta.json", bytes: Buffer.from(JSON.stringify(info)) };
      check(original.equals(file(metaPath)) && initial === stamp() && !exists(join(dir, ".cut-journal")));
      counts.recordings++;
    }
  }
}

function* originals(dataDir: string, snapshot: string, key: string, source: OriginalSource, counts: MediaCounts, scope: MediaScope) {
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
      yield* recordings(dataDir, audio, source.windows, generations, deleted, counts);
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
    if (counts.frames) yield { name: "visual-frames/times.json", bytes: Buffer.from(JSON.stringify(dates)) };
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
      index.files.push({ name: input.name, hash: objectID(key, store, input), size: input.bytes.length + 28 });
    } finally { input.bytes.fill(0); }
  }
  return index;
}

export function* archiveOriginals(dataDir: string, snapshot: string, key: string, store: string,
  index: Originals, scope: MediaScope, source = desktopOriginals(dataDir)) {
  for (const input of originals(dataDir, snapshot, key, source, index.counts, scope)) {
    try {
      check(input.bytes.length > 0 && input.bytes.length <= maxFile);
      const hash = objectID(key, store, input);
      const bytes = sealBytes(input.bytes, key, "media/" + store, hash);
      const item: MediaObject = { name: input.name, hash, size: bytes.length };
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
