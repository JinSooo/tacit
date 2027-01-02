import { createHmac, timingSafeEqual } from "node:crypto";
import { fstatSync, lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { timedTranscriptRows } from "../../packages/record/conversation-transcript.ts";
import { registration, registrationStamp, type Registration } from "./archive-playback-proof.ts";
import { readSecretFile } from "./backup.ts";
import { desktopOriginals, type MediaObject } from "./backup-originals.ts";
import { readRegular } from "./backup-archive.ts";
import { openBytes } from "./backup-envelope.ts";
import { lineEditApplies, lineEditMetadata } from "./conversation-line-correction.ts";
import { openHistoryReadOnly, type HubDB, type StoredRecord } from "./db.ts";
import { deviceID, object } from "./devices/envelope.ts";
import { isSafeWindowsChild } from "./file-operations.ts";
import { acquireHistoryAccess, requireWritableHistory, restoreDirectory } from "./history-access.ts";
import { readBindingFile, readHubBinding } from "./hub-binding.ts";
import { hubModeOf } from "./hub-json.ts";
import { correctionFamily } from "./record-catalog.ts";
import { absolute, recordingEndMatches } from "./segment-cut-marks.ts";
import { contains, frames, intersects, valid, type Span, type Track } from "./segment-cut-range.ts";

type SQL = HubDB["db"];
type Version = { id: string; revision: string };
type Selection = Version & { line: number; grant: string };
type Request = { generation: number; token: string; devices: string[]; records: Version[]; selection?: Selection };
type Block = { track: string; span: Span; count: number; index: number };
type Cue = { selection: Selection; stamp: string; origin: string; start: string; end: string; block: Block;
  span: Span; first: number; limit: number; total: number };
type Media = { files: MediaObject[]; read: (item: MediaObject) => Promise<Buffer> };
export type PlaybackArchive = {
  desktopArchiveActivation: (directory: string, key: string) => string | undefined;
  localArchivedOrigins: (directory: string, origins: string[]) => string[];
  withArchivedAudio: <T>(directory: string, origin: string, use: (input: Media) => Promise<T>) => Promise<T>;
};

const ulid = (s: unknown): s is string => typeof s === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(s);
const hex = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const masked = /\[(?:已脱敏|redacted)/iu;
const maxClip = 8 * 1024 * 1024;
const maxFrames = 180 * 16000;
const unavailable = () => new Error("playback_unavailable");
function requireValue(value: unknown): asserts value { if (!value) throw unavailable(); }

function parseRequest(raw: unknown): Request {
  const row = object(raw);
  requireValue(row && Object.keys(row).length === 4 && hex(row.token) &&
    Number.isSafeInteger(row.generation) && Number(row.generation) >= 0 &&
    Array.isArray(row.devices) && row.devices.length >= 1 && row.devices.length <= 2 &&
    row.devices.every(device => typeof device === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(device)));
  const version = (input: unknown): Version => {
    const ref = object(input);
    requireValue(ref && ulid(ref.id) && ulid(ref.revision));
    return { id: ref.id, revision: ref.revision };
  };
  const access = { token: row.token, devices: row.devices, generation: Number(row.generation) };
  if (Array.isArray(row.records)) {
    requireValue(row.records.length && row.records.length <= 512 && row.records.every(v => object(v) && Object.keys(v).length === 2));
    const records = row.records.map(version);
    requireValue(new Set(records.map(ref => ref.id)).size === records.length);
    return { ...access, records };
  }
  const s = object(row.selection);
  requireValue(s && Object.keys(s).length === 4 && Number.isSafeInteger(s.line) && Number(s.line) >= 0 && hex(s.grant));
  const ref = version(s);
  return { ...access, records: [ref], selection: { ...ref, grant: s.grant, line: Number(s.line) } };
}

function checkHost(directory: string, request: Request) {
  requireValue(isAbsolute(directory) && readHubBinding(directory, true).generation === request.generation);
  requireWritableHistory(directory);
  requireValue(!lstatSync(join(directory, restoreDirectory), { throwIfNoEntry: false }));
  const token = readBindingFile(join(directory, "token"))?.trim();
  requireValue(hex(token) && timingSafeEqual(Buffer.from(token), Buffer.from(request.token)));
}

// Space reclamation marks the encrypted metadata before unlinking files.
// It is safe to fetch only after the last local block is gone. A cut, kept
// recording, half-cleaned directory or unverifiable metadata blocks fallback.
function localGone(directory: string, day: string, proof: Registration, row: StoredRecord,
  expired: boolean, previouslyExpired: boolean, windows: boolean, audioKey: () => Buffer) {
  let path = directory;
  for (const part of ["audio", day, proof.origin]) {
    const next = join(path, part);
    const stat = lstatSync(next, { throwIfNoEntry: false });
    // Both desktop cleanup workers remove the entire directory. A longer
    // retention setting must not mask the old eligibility for a missing
    // original, or take priority over a still-present file.
    if (!stat) return expired || previouslyExpired;
    if (!stat.isDirectory() || (process.platform === "win32" && !isSafeWindowsChild(path, next))) return false;
    path = next;
  }
  const names = new Set(readdirSync(path));
  if (!names.size) return true;
  if ([...names].some(name => ["retention.enc", ".cut-fence", ".cut-journal", ".cut-state"].includes(name) ||
      /^\.cut-\d/.test(name))) return false;
  const packed = names.has("audio.pack");
  const loose = [...names].filter(name => /^(mic|sys)-\d+\.enc$/i.test(name));
  if (!expired && (packed || loose.length)) return false;
  const file = join(path, "meta.json");
  if (!names.has("meta.json") || lstatSync(file).nlink !== 1 ||
      (process.platform === "win32" && !isSafeWindowsChild(path, file))) return false;
  const sealed = readRegular(file, 4 * 1024 * 1024);
  if (!sealed.subarray(0, 5).equals(Buffer.from("RAAE1"))) return false;
  const key = audioKey();
  let plain;
  try {
    plain = openBytes(sealed.subarray(5), key, "meta.json");
    const meta = JSON.parse(plain.toString("utf8"));
    if (meta.id !== proof.origin || meta.status !== "done" || meta.manually_recovered ||
        meta.t_start !== row.t_start || meta.t_end !== row.t_end ||
        (windows ? meta.transcript_device !== proof.owner : meta.saved_transcript_id !== proof.root)) return false;
    if (meta.removing_original_audio === true) return !packed && !loose.length;
    return expired && (packed ? !windows && !loose.length :
      loose.length === meta.segments.length && meta.segments.every(({ file }: { file: string }) => names.has(file)));
  } finally { plain?.fill(0); }
}

function currentBody(sql: SQL, row: StoredRecord, revision: string) {
  const edits = sql.prepare<[string], StoredRecord>(`${correctionFamily("?")}
    SELECT r.* FROM family JOIN records r USING(id) ORDER BY family.t_start_ms,family.id`).all(row.id);
  let previous = row;
  for (const edit of edits) {
    if (edit.sensitivity !== "normal" || edit.corrects !== row.id || edit.redactions || masked.test(edit.body)) return;
    const metadata = lineEditMetadata({ ...edit, context: JSON.parse(String(edit.context)) });
    if (!metadata || metadata.expected_revision_id !== previous.id || !lineEditApplies(previous, metadata, edit.body)) return;
    previous = edit;
  }
  return previous.id === revision ? previous.body : undefined;
}

function allowedLines(row: StoredRecord, body: string, proof: Registration, stamp: string, grant: string, revision: string): Cue[] {
  const lines: { line: number; span: Span }[] = JSON.parse(proof.lines);
  const tracks: Track[] = JSON.parse(proof.tracks);
  const epoch = Number(proof.epoch);
  requireValue(Number.isSafeInteger(epoch) && BigInt(proof.epoch) === absolute(row.t_start) && proof.start_us === 0 &&
    row.t_end && Array.isArray(tracks) && tracks.length && Array.isArray(lines) && lines.length && lines.length <= 20000 &&
    recordingEndMatches(row, BigInt(proof.epoch), proof.end_us, tracks, 0));
  // recordingEndMatches already authenticated the final anchor. A whole-
  // second transcript clock may be earlier than its last recorded sample.
  const words = timedTranscriptRows(body, row.t_start, row.source);
  requireValue(lines.length === words.length && lines.length === body.split("\n").filter(s => s.trim()).length);
  const blocks = tracks.map((track, index): Block => {
    requireValue(track.anchors.length === 2 && !track.uncertainty && /^(mic|sys)-\d+$/.test(track.id));
    const [[a, zero], [b, count]] = track.anchors;
    requireValue(zero === 0 && Number.isSafeInteger(count) && count > 0 && valid([a, b]) && b <= proof.end_us &&
      track.id === track.id.slice(0, 4) + index && Math.abs((b - a) * 2 - count * 125) <= 2);
    return { track: track.id.slice(0, 3), span: [a, b], index, count };
  }).sort((a, b) => a.span[0] - b.span[0]);
  let cursor = 0;
  const cues: Cue[] = [];
  for (const [i, { line, span }] of lines.entries()) {
    const word = words[i]!;
    requireValue(word.line_index === line && word.clock && word.text.trim() && /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(word.clock) &&
      span.length === 2 && valid(span) && (!i || span[0] >= lines[i - 1]!.span[0]));
    const firstUs = epoch + span[0], limitUs = epoch + span[1];
    const next = words[i + 1];
    // A displayed second can only narrow access. It never supplies sample boundaries.
    if (firstUs < word.at_ms * 1000 || firstUs >= (word.at_ms + 1000) * 1000 || span[1] > proof.end_us ||
        (i && (words[i - 1]!.at_ms >= word.at_ms || lines[i - 1]!.span[1] > span[0])) ||
        (next && (limitUs > next.at_ms * 1000 || lines[i + 1]!.span[0] < span[1]))) continue;
    while (cursor < blocks.length && blocks[cursor]!.span[1] <= span[0]) cursor++;
    const block = blocks[cursor];
    if (!block || block.count > maxFrames || !contains(block.span, span) ||
        (blocks[cursor + 1] && intersects(blocks[cursor + 1]!.span, span))) continue;
    const [first, limit] = frames(tracks[block.index]!, span);
    if (!valid([first, limit]) || limit > block.count) continue;
    const selection = { id: row.id, revision, line, grant: createHmac("sha256", grant).update(String(line)).digest("hex") };
    cues.push({ selection, origin: proof.origin, start: row.t_start, end: row.t_end, stamp, block,
      span: [firstUs, limitUs], first, limit, total: blocks.length });
  }
  return cues;
}

function candidates(sql: SQL, directory: string, request: Request, windows: boolean, activation: string, audioKey: () => Buffer) {
  const installed = createHmac("sha256", request.token).update("tacit.local-audio-capture.v1").digest();
  const pastRetention = sql.prepare("SELECT 1 FROM local_audio_past_retention WHERE record_id=?");
  const find = sql.prepare<[string, string, Buffer], StoredRecord>(`
    SELECT r.* FROM records r JOIN local_audio_capture c ON r.id=c.record_id
    WHERE r.id=? AND r.source=? AND c.installation=? AND r.kind='span' AND r.corrects IS NULL
      AND r.sensitivity='normal' AND r.redactions=0 AND json_extract(r.capture,'$.method')='asr'
      AND NOT EXISTS (SELECT 1 FROM tombstones WHERE id=r.id OR (source=r.source AND source_ref=r.source_ref))
      AND NOT EXISTS (SELECT 1 FROM conversation_lines WHERE conversation_ref=r.source_ref AND hidden<>0)`);
  const settings = sql.prepare<[], { k: string; v: string }>(
    "SELECT k,v FROM audio_settings WHERE k IN ('retention_days','purge_before') OR k LIKE 'delete:%'").all();
  const denied = new Set<string>();
  let days = 7, purge = -Infinity;
  for (const { k, v } of settings) {
    const value = JSON.parse(v);
    if (k === "purge_before") { requireValue(typeof value === "string"); purge = Number(absolute(value)); }
    else if (k === "retention_days") { requireValue(Number.isSafeInteger(value) && value >= 0 && value <= 365); days = value; }
    else { requireValue(Array.isArray(value)); for (const ref of value) { requireValue(typeof ref === "string"); denied.add(ref); } }
  }
  const cues: Cue[] = [];
  for (const ref of request.records) {
    const row = find.get(ref.id, windows ? "windows.audio" : "mac.audio", installed);
    if (!row || !row.t_end || !ulid(row.source_ref) || !request.devices.includes(row.device) ||
        (windows && (row.id !== row.source_ref || !row.device.startsWith("win-") || !deviceID.test(row.device))) || denied.has(row.source_ref) || denied.has(row.id) ||
        Number(absolute(row.t_start)) <= purge || masked.test(row.body)) continue;
    if (!windows && row.device !== "mac" &&
        !sql.prepare("SELECT 1 FROM devices WHERE id=? AND platform='mac' AND local_only=1").get(row.device)) continue;
    const body = currentBody(sql, row, ref.revision);
    if (!body || sql.prepare("SELECT 1 FROM conversation_relisten WHERE record_id=? AND revision_id=? AND lines IS NOT NULL")
      .get(ref.id, ref.revision)) continue;
    const proof = registration(sql, row.id);
    if (!proof || proof.origin !== row.source_ref || proof.owner !== row.device) continue;
    const day = row.t_start.slice(0, 10);
    const expired = days > 0 && Date.parse(row.t_end) < Date.now() - days * 86_400_000;
    if (!/^\d{4}-\d\d-\d\d$/.test(day) || !localGone(directory, day, proof, row, expired, !!pastRetention.get(row.id), windows, audioKey)) continue;
    const stamp = registrationStamp(proof);
    const grant = createHmac("sha256", request.token).update(JSON.stringify([
      "tacit.archive-audio.v1", request.generation, activation, ref.id, ref.revision, stamp, row.t_start, row.t_end, row.body, body,
    ])).digest("hex");
    for (const cue of allowedLines(row, body, proof, stamp, grant, ref.revision)) {
      if (!request.selection || cue.selection.line === request.selection.line) cues.push(cue);
      requireValue(cues.length <= 32_768);
    }
  }
  return cues;
}

// Only encrypted metadata can name a media object, and only the matching
// registered block is read. Never assemble or return the entire recording.
async function clip(media: Media, cue: Cue, windows: boolean) {
  const prefix = "audio/" + cue.start.slice(0, 10) + "/" + cue.origin + "/";
  const files = new Map(media.files.map(item => [item.name, item]));
  const info = files.get(prefix + "meta.json");
  requireValue(files.size === media.files.length && files.size === cue.total + 1 && info && info.size <= 4 * 1024 * 1024 + 28);
  const encoded = await media.read(info);
  let meta;
  try {
    requireValue(encoded.length === info.size - 28);
    meta = JSON.parse(encoded.toString("utf8"));
  } finally { encoded.fill(0); }
  requireValue(meta.id === cue.origin && meta.t_start === cue.start && meta.t_end === cue.end &&
    meta.playback?.stamp === cue.stamp && Array.isArray(meta.segments) && meta.segments.length === cue.total);
  const { block } = cue;
  const clip = meta.segments[block.index];
  const codec = windows ? "flac" : "aac";
  requireValue(clip.track === block.track && typeof clip.file === "string" && /^(mic|sys)-\d{4,12}\.(aac|flac)$/.test(clip.file) &&
    clip.file.startsWith(block.track + "-") && clip.file.endsWith("." + codec));
  const epoch = Number(absolute(cue.start));
  requireValue(Math.abs(Number(absolute(clip.t_start)) - epoch - block.span[0]) <= 1000 &&
    Math.abs(Number(absolute(clip.t_end)) - epoch - block.span[1]) <= 1000);
  if (block.track === "sys") {
    const periods = meta.playback.meetings;
    requireValue(Array.isArray(periods) && periods.some((p: Span) => Array.isArray(p) && p.length === 2 && valid(p) && contains(p, cue.span)));
  }
  const item = files.get(prefix + clip.file);
  requireValue(item && item.size > 28 && item.size <= maxClip + 28);
  const data = await media.read(item);
  try {
    requireValue(data.length === item.size - 28 && (windows ? data.toString("ascii", 0, 4) === "fLaC" :
      data[0] === 255 && (data[1]! & 0xf6) === 0xf0));
    const header = { codec, bytes: data.length, count: block.count, first: cue.first, limit: cue.limit, grant: cue.selection.grant };
    return Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), data]);
  } finally { data.fill(0); }
}

export async function archivePlayback(directory: string, input: unknown, archive: PlaybackArchive, windows: boolean,
  keyOf: (directory: string) => string = readSecretFile, audioKey = () => desktopOriginals(directory).audioKey()) {
  const request = parseRequest(input);
  checkHost(directory, request);
  const key = keyOf(directory);
  const release = acquireHistoryAccess(directory, false, ".history-access", false);
  try {
    function local() {
      checkHost(directory, request);
      const activation = archive.desktopArchiveActivation(directory, key);
      if (!activation) return [];
      const file = join(directory, "history.db");
      const stat = lstatSync(file);
      requireValue(stat.isFile() && stat.nlink === 1 && (process.platform !== "win32" || isSafeWindowsChild(directory, file)));
      const db = openHistoryReadOnly(file, key);
      let cues: Cue[], secret: Buffer | undefined;
      // At most one protected audio-key read for a whole local query. Drop it
      // before attempting any network I/O, including for an expired original.
      const currentKey = () => secret ??= audioKey();
      try { cues = db.transaction(() => candidates(db, directory, request, windows, activation, currentKey))(); }
      finally { secret?.fill(0); db.close(); }
      if (!cues.length) return [];
      const here = new Set(archive.localArchivedOrigins(directory, [...new Set(cues.map(cue => cue.origin))]));
      return cues.filter(cue => here.has(cue.origin));
    }
    const { selection } = request;
    if (!selection) return Buffer.from(JSON.stringify(local().map(cue => cue.selection)));
    const resolve = () => {
      const match = local().find(cue => cue.selection.line === selection.line && cue.selection.grant === selection.grant);
      requireValue(match);
      return match;
    };
    const before = resolve();
    let response: Buffer | undefined;
    try {
      await archive.withArchivedAudio(directory, before.origin, async media => { response = await clip(media, before, windows); });
      // The archive rechecked the committed point and target. Independently
      // read the live installation, transcript, deletion ledger and clocks again.
      resolve();
      requireValue(response);
      return response;
    } catch (error) { response?.fill(0); throw error; }
  } finally { release(); }
}

export async function runArchivePlaybackCLI(args: string[]) {
  let result: Buffer | undefined;
  try {
    requireValue(args.length === 2 && args[0] === "--data-dir" && isAbsolute(args[1]!) &&
      (process.platform === "darwin" || process.platform === "win32") && hubModeOf() === "mac");
    // This internal command speaks only to the two native hosts. Reject
    // terminals and file redirection, and never include input in diagnostics.
    for (const fd of [0, 1]) {
      const descriptor = fstatSync(fd);
      requireValue(descriptor.isFIFO() || descriptor.isSocket());
    }
    const input = Buffer.alloc(64 * 1024);
    let bytes = 0, request: unknown;
    try {
      for await (const part of process.stdin) {
        requireValue(bytes + part.length <= input.length);
        input.set(part, bytes);
        bytes += part.length;
        part.fill(0);
      }
      request = JSON.parse(input.toString("utf8", 0, bytes));
    } finally { input.fill(0); }
    const archive = await import("./incremental-backup.ts") as unknown as PlaybackArchive;
    result = await archivePlayback(args[1]!, request, archive, process.platform === "win32");
    await new Promise<void>((resolve, reject) => process.stdout.write(result!, error => error ? reject(error) : resolve()));
  } catch { process.exitCode = 1; }
  finally { result?.fill(0); }
}
