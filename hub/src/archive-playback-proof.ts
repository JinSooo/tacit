import { createHash } from "node:crypto";
import type { HubDB } from "./db.ts";
import { absolute } from "./segment-cut-marks.ts";
import { frames, type Span, type Track } from "./segment-cut-range.ts";

type Segment = { file: string; track: string; t_start: string; t_end: string; dbfs?: number; sample_start_us?: number };
type Session = {
  id: string; t_start: string; t_end: string; status: string; segments: Segment[];
  saved_transcript_id?: string; transcript_device?: string; manually_recovered?: boolean;
  meeting_periods?: { start: number; end: number }[];
};
type Locator = { file: string; frames: Span; index: number };
type WindowsLines = { origin: string; device: string; body_digest: number[]; lines: Locator[] };
type Timing = { configuration: string; input: number; startUs: number; endUs: number;
  leading: number; decoded: number; trailing: number; ciphertext: string };

export type Registration = {
  root: string; owner: string; origin: string; epoch: string; start_us: number; end_us: number;
  manifest: string; tracks: string; lines: string; body: string;
};

// Bind the authenticated media to the original accepted registration. The
// portable index needs neither a speaker list nor a copy of the transcript.
export function registration(db: HubDB["db"], root: string) {
  return db.prepare<[string], Registration>(`
    SELECT c.root,c.owner,c.origin,c.start_us,c.end_us,o.epoch,c.lines,t.tracks,t.manifest,r.body
    FROM cut_roots c JOIN cut_origins o USING(owner,origin) JOIN cut_tracks t USING(root) JOIN records r ON r.id=c.root
    WHERE c.root=? AND o.generation=0 AND o.ranges='[]' AND t.manifest<>''
      AND NOT EXISTS(SELECT 1 FROM cut_locks WHERE origin=c.origin)
      AND NOT EXISTS(SELECT 1 FROM cut_targets WHERE origin=c.origin OR root=c.root)
      AND NOT EXISTS(SELECT 1 FROM cut_fragments WHERE new_id=c.root)`).get(root);
}

export function registrationStamp(row: Registration) {
  return createHash("sha256").update(JSON.stringify(row)).digest("hex");
}

// The Windows recorder encrypts each FLAC with empty AAD. Merely decoding a
// valid FLAC of the right length cannot prove which block was registered.
// Recreate transcribe/registration.rs's sorted serde_json::Value manifest,
// including f64 levels (even whole-valued levels have a decimal point).
function matchesWindowsManifest(meta: Session, row: Registration, proof: WindowsLines, hashes: string[], tracks: Track[]) {
  if (proof.origin !== meta.id || proof.device !== row.owner || !Array.isArray(proof.body_digest) || proof.body_digest.length !== 32) return false;
  if (!Buffer.from(proof.body_digest).equals(createHash("sha256").update(row.body).digest())) return false;
  const blocks = meta.segments.map(({ dbfs, file, sample_start_us, t_end, t_start, track }, i) => {
    if (!Number.isFinite(dbfs)) throw new Error("invalid_level");
    return [{ dbfs, file, sample_start_us, t_end, t_start, track },
      Buffer.from(hashes[i]!, "base64").toString("base64url"), tracks[i]!.anchors[1]![1]];
  });
  const evidence = { body_digest: proof.body_digest, device: proof.device,
    lines: proof.lines.map(({ file, frames, index }) => ({ file, frames, index })), origin: proof.origin };
  const json = JSON.stringify([meta.id, meta.t_start, meta.t_end, 0, blocks, evidence])
    .replace(/"dbfs":-?\d+(?=,)/g, value => value + ".0");
  return createHash("sha256").update(json).digest("base64url") === row.manifest;
}

// Optional metadata for intact local originals only. Missing evidence never
// blocks a normal backup, and never promotes an old recovery point to playback.
export function playbackProof(db: HubDB["db"] | undefined, meta: Session, windows: boolean, hashes: string[],
  timing: (file: string) => Timing, locators: (root: string) => Locator[] | WindowsLines) {
  if (!db || meta.status !== "done" || meta.manually_recovered || hashes.length !== meta.segments.length) return;
  try {
    const root = windows ? meta.id : meta.saved_transcript_id;
    const row = root && registration(db, root);
    if (!row || row.origin !== meta.id || (windows && row.owner !== meta.transcript_device) ||
        BigInt(row.epoch) !== absolute(meta.t_start)) return;
    const tracks: Track[] = JSON.parse(row.tracks);
    if (tracks.length !== meta.segments.length) return;
    const epoch = Number(row.epoch);
    const byName = new Map<string, Track>();
    for (const [i, clip] of meta.segments.entries()) {
      const track = tracks[i]!;
      if (track.id !== clip.track + "-" + i || track.anchors.length !== 2) return;
      const [[a, zero], [b, count]] = track.anchors;
      if (zero !== 0 || !Number.isSafeInteger(count) || count < 1) return;
      if (windows) {
        if (epoch + a !== clip.sample_start_us || b !== a + Math.ceil(count * 125 / 2)) return;
      } else {
        const proof = timing(clip.file);
        if (!proof.configuration.startsWith("aac-lc-adts/16000/1/32000/") || proof.ciphertext !== hashes[i] ||
            proof.startUs !== epoch + a || proof.endUs !== epoch + b || proof.input !== count || proof.leading !== 2112 ||
            proof.trailing < 0 || proof.trailing >= 1024 || proof.decoded !== proof.input + proof.leading + proof.trailing) return;
      }
      byName.set(clip.file, track);
    }
    const original = locators(row.root);
    if (windows ? Array.isArray(original) || !matchesWindowsManifest(meta, row, original, hashes, tracks) : !Array.isArray(original)) return;
    const positions = Array.isArray(original) ? original : original.lines;
    const lines: { line: number; span: Span }[] = JSON.parse(row.lines);
    if (!lines.length || lines.length !== positions.length || !positions.every(({ file, frames: range, index }, i) => {
      const { line, span } = lines[i]!;
      const [first, limit] = frames(byName.get(file)!, span);
      return index === line && range.length === 2 && first === range[0] && limit === range[1];
    })) return;
    // Both desktop recorders encode Foundation dates. Keep only the allowed
    // intervals, rounded inward to microseconds. Never persist the app names.
    const meetings = meta.meeting_periods?.map(({ start, end }) => {
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= end) throw new Error("invalid_period");
      return [Math.ceil((start + 978307200) * 1e6), Math.floor((end + 978307200) * 1e6)];
    });
    return { stamp: registrationStamp(row), meetings: meetings ?? [] };
  } catch { return; }
}
