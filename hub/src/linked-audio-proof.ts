import { createHash } from "node:crypto";
import type { ExplicitCleanup } from "./audio.ts";
import type { HubDB } from "./db.ts";

export type AudioReceipt = { id: string; root: string; start: number; end: number };
export type AudioProof = { revision: string; allowed: AudioReceipt[]; expired?: AudioReceipt[] };
export const limitReceipts = 25_000;

// The paired recorder has access only to receipts for its own source and
// device. No transcript, private content, speaker or other device is included.
export function linkedAudioProof(db: HubDB["db"], device: string, platform: string, cleanup: ExplicitCleanup,
  now: number, days: number, through?: number): AudioProof & { through: number } {
  if (!Number.isInteger(days) || days < 0 || days > 365 || !Number.isFinite(now)) throw Error("invalid audio retention");
  const expires = days ? now - days * 86_400_000 : -Infinity;
  // Keep the insertion boundary local. New records (including late arrivals
  // for an older day) belong to the next backup. Re-read all existing rows
  // and the current deletion/cut filters on each check.
  through ??= db.prepare<[], { last: number }>("SELECT coalesce(max(seq),0) AS last FROM record_ingest_seq").get()!.last;
  const denied = new Set(cleanup.delete_conversations);
  const cutoff = cleanup.purge_before === null ? -Infinity : Date.parse(cleanup.purge_before);
  const rows = db.prepare<[string, string, number, number], { id: string; root: string; start: string; end: string }>(`
    SELECT r.source_ref AS id,r.id AS root,r.t_start AS start,r.t_end AS end
    FROM records r CROSS JOIN record_ingest_seq s ON s.record_id=r.id
    WHERE r.device=? AND r.source=? AND s.seq<=? AND r.kind='span'
    AND r.corrects IS NULL AND r.t_end IS NOT NULL AND length(r.source_ref)=26
    AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.id=r.id)
    AND NOT EXISTS (SELECT 1 FROM tombstones t WHERE t.source=r.source AND t.source_ref=r.source_ref)
    AND r.source_ref NOT IN (SELECT origin FROM cut_locks UNION SELECT origin FROM cut_origins WHERE generation>0
      UNION SELECT origin FROM cut_targets)
    AND NOT EXISTS (SELECT 1 FROM cut_fragments WHERE new_id=r.id)
    ORDER BY r.t_start_ms DESC,r.id DESC LIMIT ?`).all(device, platform + ".audio", through, limitReceipts);
  const allowed: AudioReceipt[] = [], expired: AudioReceipt[] = [];
  const valid = /^[0-9A-HJKMNP-TV-Z]{26}$/;
  for (const row of rows) {
    if (!valid.test(row.id) || !valid.test(row.root) || denied.has(row.id) || denied.has(row.root)) continue;
    const start = Date.parse(row.start), end = Date.parse(row.end);
    if (start > cutoff && end >= start) (end < expires ? expired : allowed).push({ id: row.id, root: row.root, start, end });
  }
  // Local retention exceptions never grant new upload authority. An earlier
  // receipt can still be audited until an explicit withdrawal or deletion.
  const revision = createHash("sha256").update(JSON.stringify([allowed, expired])).digest("hex");
  return { revision, allowed, through, ...(expired.length ? { expired } : {}) };
}
