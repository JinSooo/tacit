import { createHash } from "node:crypto";
import { openHistoryReadOnly, type HubDB } from "./db.ts";
import { archiveFrameTimes, archiveOriginals, liveCutPieces, sameCutPieces, newOriginals, originalsError, validateOriginals,
  type MediaScope, type ArchiveSelection, type MediaObject, type Originals, type OriginalSource } from "./backup-originals.ts";
import { backupRecordings } from "./backup-recordings.ts";
import { requireAncestor, unverified, type Revocations } from "./backup-revocations.ts";
import { committedCuts } from "./segment-cut-ledger-mirror.ts";

type SQL = HubDB["db"];
type Cuts = ReturnType<typeof committedCuts>;
type Proof = { origin: string; generation: number; roots: string[]; end: number };
export type ArchiveManifest = {
  version: 1;
  /** Authenticated predecessor. An interrupted publication can be recognized on retry. */
  previous: string | null;
  cuts: { seq: number; digest: string } | null;
  recordings: Proof[];
};
type Content = { media?: Originals; archive?: ArchiveManifest; revocations?: Revocations };

const id = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const hash = /^[a-f0-9]{64}$/;
const frameTimes = "visual-frames/times.json";
function check(ok: unknown): asserts ok {
  if (!ok) throw originalsError("backup_file_changed");
}
export function cutProof(cuts: Cuts, seq = cuts?.seq ?? 0) {
  if (!seq) return null;
  if (!cuts || seq > cuts.seq) throw originalsError("backup_cut_unverified");
  const digest = createHash("sha256").update(JSON.stringify([cuts.hub, cuts.ops.slice(0, seq)])).digest("hex");
  return { seq, digest };
}

export function verifyArchiveCuts(manifest: Pick<ArchiveManifest, "cuts">, actual: Cuts, ancestor = false) {
  const expected = manifest.cuts;
  const current = cutProof(actual, ancestor ? expected?.seq ?? 0 : undefined);
  if (current?.seq !== expected?.seq || current?.digest !== expected?.digest) throw originalsError("backup_cut_unverified");
}

// A v1 portable media list alone did not imply long-term consent. Only points
// with a complete proof for *every* recording are candidates for inheritance.
export function archiveContents(content: Content) {
  const { archive, revocations } = content;
  check(archive?.version === 1 && revocations && Array.isArray(archive.recordings) &&
    (archive.previous === null || hash.test(archive.previous)) &&
    (archive.cuts === null || (Number.isSafeInteger(archive.cuts?.seq) && archive.cuts.seq > 0 && hash.test(archive.cuts.digest))));
  const media = validateOriginals(content.media, false);
  const { files, counts } = media;
  const frames = files.filter(f => f.name.startsWith("visual-frames/") && f.name !== frameTimes);
  check(Number.isSafeInteger(counts.pending) && counts.pending >= 0 &&
    counts.frames === frames.length && files.some(f => f.name === frameTimes) === !!frames.length &&
    new Set(files.map(f => f.hash)).size === files.length);
  const groups = new Map<string, MediaObject[]>();
  for (const { files } of backupRecordings(media)) {
    const origin = files[0]!.name.split("/")[2]!;
    check(!groups.has(origin));
    groups.set(origin, files);
  }
  const proofs = new Map<string, Proof>();
  for (const proof of archive.recordings) {
    check(groups.has(proof.origin) && !proofs.has(proof.origin) && Number.isSafeInteger(proof.end) &&
      Number.isSafeInteger(proof.generation) &&
      proof.generation >= 0 && Array.isArray(proof.roots) && proof.roots.every(root => typeof root === "string" && id.test(root)) &&
      new Set(proof.roots).size === proof.roots.length && (!proof.generation || (archive.cuts && proof.roots.length)));
    proofs.set(proof.origin, proof);
  }
  check(groups.size === proofs.size);
  return { media, groups, proofs, frames, archive, revocations };
}

function recordingPolicy(db: SQL) {
  const cleared = db.prepare("SELECT v FROM audio_settings WHERE k='purge_before'").pluck().get();
  const purge = cleared === undefined ? -Infinity : Date.parse(JSON.parse(String(cleared)));
  check(!Number.isNaN(purge));
  const removed = new Set<string>();
  for (const row of db.prepare<[], { id: string; ref: string | null }>(`
    SELECT id,source_ref AS ref FROM tombstones
    WHERE source IN ('mac.audio','windows.audio') AND id NOT IN (SELECT root FROM cut_targets)
  `).iterate()) {
    removed.add(row.id);
    if (row.ref) removed.add(row.ref);
  }
  const pending = new Set(db.prepare("SELECT origin FROM cut_locks").pluck().all() as string[]);
  const deleting = new Set(db.prepare(`SELECT j.value FROM audio_settings a,json_each(a.v) j
    WHERE a.k LIKE 'delete:%'`).pluck().all() as string[]);
  const generations = new Map<string, number>();
  for (const row of db.prepare<[], { origin: string; generation: number }>(
    "SELECT origin,generation FROM cut_origins WHERE generation>0").iterate()) {
    check(!generations.has(row.origin) && Number.isSafeInteger(row.generation));
    generations.set(row.origin, row.generation);
  }
  for (const row of db.prepare<[], { origin: string; generation: number }>(
    "SELECT origin,max(generation)+1 generation FROM cut_targets GROUP BY origin").iterate()) {
    if (generations.get(row.origin) !== row.generation) throw originalsError("backup_cut_unverified");
  }
  const parts = liveCutPieces(db);
  const byReference = db.prepare<[string], { id: string }>(`SELECT id FROM records
    WHERE source IN ('mac.audio','windows.audio') AND source_ref=? ORDER BY id`);
  const byId = db.prepare("SELECT 1 FROM records WHERE id=? AND source IN ('mac.audio','windows.audio')");
  const current = (origin: string, end: number, transcript?: string): Proof | undefined => {
    const generation = generations.get(origin) ?? 0;
    if (end < purge || removed.has(origin) || deleting.has(origin)) return;
    if (generation) {
      const roots = [...(parts.get(origin)?.keys() ?? [])];
      if (roots.length) return { origin, generation, roots, end };
      return;
    }
    const roots = new Set(byReference.all(origin).map(row => row.id));
    if (byId.get(origin)) roots.add(origin);
    if (transcript) {
      check(id.test(transcript));
      if (removed.has(transcript)) return;
      roots.add(transcript);
    }
    return { origin, generation, roots: [...roots].sort(), end };
  };
  const incoming = new Map<string, Proof>();
  const allow: ArchiveSelection = (origin, transcript, cut, end) => {
    const proof = current(origin, end, transcript);
    if (!proof || pending.has(origin) || proof.roots.some(r => deleting.has(r))) return false;
    if (proof.generation || cut) {
      if (!cut || cut.generation < proof.generation || !sameCutPieces(cut, parts.get(origin), deleting)) return false;
    }
    check(!incoming.has(origin));
    incoming.set(origin, proof);
    return true;
  };
  return { allow, incoming, retain(proof: Proof) {
    const { origin, roots, generation } = proof;
    if (pending.has(origin)) throw originalsError("backup_cut_unverified");
    const valid = current(origin, proof.end);
    if (!valid || valid.generation !== generation || roots.some(root => removed.has(root) || deleting.has(root))) return;
    if (generation && JSON.stringify(roots) !== JSON.stringify(valid.roots)) return;
    // A closed recording can predate its transcript. Remember any roots
    // observed later so a future tombstone can revoke the correct original.
    valid.roots = [...new Set([...valid.roots, ...roots])].sort();
    return valid;
  } };
}

function mergeFrames(db: SQL, media: Originals, prior: MediaObject[]) {
  const frame = db.prepare<[string, string], { t_start: string }>(`
    SELECT t_start FROM records WHERE id=? AND source=? AND kind='event'
      AND json_extract(context,'$.extra.visual_frame')=1 AND NOT EXISTS (SELECT 1 FROM tombstones WHERE id=records.id)`);
  const dates: Record<string, string> = {};
  const add = (item: MediaObject, fresh: boolean) => {
    const name = item.name.split("/")[1]!;
    if (name in dates) return;
    const row = frame.get(name.slice(0, -4), name.endsWith(".png") ? "windows.screen" : "mac.screen");
    if (fresh) check(row);
    if (!row) return;
    dates[name] = row.t_start;
    if (!fresh) { media.files.push(item); media.counts.frames++; }
  };
  for (const item of media.files) if (item.name.startsWith("visual-frames/") && item.name !== frameTimes) add(item, true);
  for (const item of prior) add(item, false);
  return dates;
}

// Only for recovery. The daily point supplies the current withdrawal and cut
// evidence. Its pinned, stopped archive supplies old objects, never authority
// to publish, play in the background or retain a new day's ordinary material.
export function retainedMedia(file: string, key: string, store: string, content: Content,
  prior: Content, scope: MediaScope) {
  const today = validateOriginals(content.media, false);
  const media: Originals = { version: 1, files: today.files.slice(), counts: { ...today.counts } };
  const old = archiveContents(prior);
  const db = openHistoryReadOnly(file, key);
  try {
    requireAncestor(db, content.revocations ?? null, old.revocations);
    verifyArchiveCuts(old.archive, committedCuts(db), true);
    if (scope === "include" || scope === "audio") {
      const policy = recordingPolicy(db);
      const current = new Set(backupRecordings(today).map(row => row.files[0]!.name.split("/")[2]!));
      for (const [origin, proof] of old.proofs) {
        if (current.has(origin) || !policy.retain(proof)) continue;
        media.files.push(...old.groups.get(origin)!);
        media.counts.recordings++;
      }
    }
    if (old.frames.length && (scope === "include" || scope === "frames")) {
      const dates = mergeFrames(db, media, old.frames);
      if (media.counts.frames > today.counts.frames) {
        media.files = media.files.filter(item => item.name !== frameTimes);
        // Never copy an old timing list that may name a withdrawn screenshot.
        const [times] = archiveFrameTimes(dates, key, store, media);
        return { media, times };
      }
    }
    return { media };
  } finally { db.close(); }
}

// Build the ordinary, self-contained media index. Reuse only whole recording
// groups, never union the files of two generations. The screen time index is
// regenerated from the live rows, so it cannot retain a deleted screenshot.
export function* longTermOriginals(dataDir: string, file: string, key: string, store: string, content: Content,
  cuts: Cuts, previous: string | null, past?: Content, source?: OriginalSource) {
  if (!content.revocations) throw unverified();
  const db = openHistoryReadOnly(file, key);
  try {
    const policy = recordingPolicy(db);
    const old = past && archiveContents(past);
    if (old) {
      requireAncestor(db, content.revocations, old.revocations);
      verifyArchiveCuts(old.archive, cuts, true);
    }
    const media = content.media = newOriginals();
    yield* archiveOriginals(dataDir, file, key, store, media, "include", source, policy.allow);
    const groups = new Map(backupRecordings(media).map(({ files }) => [files[0]!.name.split("/")[2]!, files]));
    const proofs = new Map([...groups.keys()].map(origin => [origin, policy.incoming.get(origin)!]));
    if (old) for (const [origin, prior] of old.proofs) {
      const proof = policy.retain(prior);
      if (!proof) continue;
      const items = old.groups.get(origin)!;
      const current = groups.get(origin);
      if (current) {
        // A shrunken or substituted session isn't a new generation. A timing
        // metadata update is safe only if every original clip is unchanged.
        const same = new Map(current.map(item => [item.name, item.hash]));
        check(items.every(item => item.name.endsWith("/meta.json") || same.get(item.name) === item.hash));
        continue;
      }
      proofs.set(origin, proof);
      media.files.push(...items);
      media.counts.recordings++;
    }
    const dates = mergeFrames(db, media, old?.frames ?? []);
    if (media.counts.frames) {
      const ordered = Object.fromEntries(Object.keys(dates).sort().map(name => [name, dates[name]]));
      yield* archiveFrameTimes(ordered, key, store, media);
    }
    content.archive = { version: 1, previous, cuts: cutProof(cuts), recordings: [...proofs.values()] };
    archiveContents(content);
  } finally { db.close(); }
}

// Rotate on a stable object hash, not an array offset. Adding today's files
// or removing a recording should not restart verification at the first clip.
export function archiveBatch(media: Originals, cursor?: string) {
  const sorted = [...media.files].sort((a, b) => a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0);
  const start = cursor ? Math.max(0, sorted.findIndex(item => item.hash > cursor)) : 0;
  const batch: MediaObject[] = [];
  let size = 0;
  for (let i = 0; i < Math.min(64, sorted.length); i++) {
    const item = sorted[(start + i) % sorted.length]!;
    if (batch.length && size + item.size > 32 * 1024 * 1024) break;
    batch.push(item);
    size += item.size;
  }
  return batch;
}
