import type { RecordV1 } from "../../packages/record/index.ts";
import { screenTextRetentionMs } from "../../packages/record/desktop-sources.ts";
import type { HubDB } from "./db.ts";
import { tryWriteWithoutWaiting } from "./db-busy.ts";
import { recordTextHash } from "./record-catalog.ts";
import { SCREEN_SOURCES, sourceList } from "./record-sources.ts";

export { screenTextRetentionMs };
const intervalMs = 15 * 60_000;
const batchSize = 20;
const batchBudgetMs = 100; // Leave time for the index writes and the commit.
const betweenBatchesMs = 1_000;
const busyRetryMs = 5_000;
const screenBody = `source IN (${sourceList(SCREEN_SOURCES)}) AND body<>''`;
const endTime = "COALESCE(round(unixepoch(t_end,'subsec')*1000),t_start_ms)";
const expiryPath = "$.extra.body_expired_at";

export const screenTextRetentionIndex = `DROP INDEX IF EXISTS records_screen_text_end;
  CREATE INDEX IF NOT EXISTS records_screen_text_end_ms ON records(${endTime}) WHERE ${screenBody}`;

export function screenTextExpired(record: Pick<RecordV1, "source" | "body" | "context">): boolean {
  return record.body === "" && SCREEN_SOURCES.has(record.source) &&
    typeof record.context?.extra?.body_expired_at === "string";
}

/** A legacy portable file may contain the expiry marker without the original digest. */
export function portableScreenDigest(record: RecordV1, digest: Buffer | null | undefined): string | undefined {
  if (!screenTextExpired(record) || !digest || digest.equals(recordTextHash(record.title, ""))) return undefined;
  return digest.toString("hex");
}

export function importedScreenDigest(record: RecordV1, hash: unknown): Buffer | null | undefined {
  if (hash === undefined) return undefined;
  if (!screenTextExpired(record) || typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) return null;
  const digest = Buffer.from(hash, "hex");
  return portableScreenDigest(record, digest) ? digest : null;
}

export function screenDigestMatches(stored: RecordV1, hash: Buffer | null | undefined, incoming: RecordV1, supplied?: Buffer): boolean {
  const before = screenTextExpired(stored)
    ? portableScreenDigest(stored, hash) : recordTextHash(stored.title, stored.body).toString("hex");
  const after = screenTextExpired(incoming) ? supplied?.toString("hex") : recordTextHash(incoming.title, incoming.body).toString("hex");
  return before !== undefined && before === after;
}

/** A busy writer leaves this batch pending. Completed batches need no separate checkpoint. */
export function expireScreenTextBatch(hub: HubDB, now: number, limit = batchSize): number | null {
  const cutoff = now - screenTextRetentionMs;
  const expiredAt = new Date(now).toISOString();
  let changed = 0;
  const committed = tryWriteWithoutWaiting(hub, () => {
    const deadline = performance.now() + batchBudgetMs;
    const rows = hub.db.prepare<[number, number], {
      rowid: number; id: string; title: string; unhashed_body: string | null;
    }>(`
      SELECT r.rowid,r.id,r.title,CASE WHEN c.text_hash IS NULL THEN r.body END AS unhashed_body
      FROM records r INDEXED BY records_screen_text_end_ms LEFT JOIN record_ingest_seq c ON c.record_id=r.id
      WHERE ${screenBody} AND ${endTime}<?
      ORDER BY ${endTime},r.rowid LIMIT ?
    `).all(cutoff, Math.min(limit, batchSize));
    if (!rows.length) return;
    const saveDigest = hub.db.prepare("UPDATE record_ingest_seq SET text_hash=? WHERE record_id=?");
    const clearText = hub.db.prepare(`UPDATE records SET body='',
      context=json_set(COALESCE(context,'{}'),'${expiryPath}',?) WHERE rowid=?`);
    const clearIndex = hub.db.prepare("UPDATE records_fts SET body='' WHERE rowid=?");
    const clearMarks = hub.db.prepare("DELETE FROM quote_marks WHERE version_id=?");
    // Group writes to each B-tree. Alternating record updates with FTS updates
    // was substantially slower on a large encrypted database.
    for (const { rowid, id, title, unhashed_body } of rows) {
      // An older writer may have left the digest uncached. Preserve the original version hash.
      if (unhashed_body !== null) saveDigest.run(recordTextHash(title, unhashed_body), id);
      // The external-content FTS index needs the old text to remove its postings.
      clearIndex.run(rowid);
      changed++;
      if (performance.now() >= deadline) break;
    }
    for (const { rowid, id } of rows.slice(0, changed)) {
      clearText.run(expiredAt, rowid);
      clearMarks.run(id);
    }
  });
  return committed ? changed : null;
}

export function startScreenTextRetention(hub: HubDB, onChange: () => void): () => void {
  let continuation: ReturnType<typeof setTimeout> | undefined;
  const schedule = (delay: number) => { continuation = setTimeout(batch, delay).unref(); };
  const batch = () => {
    continuation = undefined;
    try {
      const changed = expireScreenTextBatch(hub, Date.now());
      if (changed) onChange();
      if (changed === null) schedule(busyRetryMs);
      else if (changed > 0) schedule(betweenBatchesMs);
    } catch {
      console.error(JSON.stringify({ location: "screen_text.expire", category: "storage" }));
    }
  };
  const tick = () => { if (!continuation) schedule(0); };
  const timer = setInterval(tick, intervalMs).unref();
  tick();
  return () => { clearInterval(timer); clearTimeout(continuation); };
}
