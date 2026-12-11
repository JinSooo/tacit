import type { RecordV1 } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";
import { tryWriteWithoutWaiting } from "./db-busy.ts";
import { recordTextHash } from "./record-catalog.ts";
import { SCREEN_SOURCES, sourceList } from "./record-sources.ts";

const retentionMs = 48 * 60 * 60_000;
const intervalMs = 15 * 60_000;
const batchSize = 200;
const screenBody = `source IN (${sourceList(SCREEN_SOURCES)}) AND body<>''`;
const endTime = "julianday(COALESCE(t_end,t_start))";
const expiryPath = "$.extra.body_expired_at";

export const screenTextRetentionIndex = `CREATE INDEX IF NOT EXISTS records_screen_text_end
  ON records(${endTime}) WHERE ${screenBody}`;

export function screenTextExpired(record: Pick<RecordV1, "source" | "body" | "context">): boolean {
  return record.body === "" && SCREEN_SOURCES.has(record.source) &&
    typeof record.context?.extra?.body_expired_at === "string";
}

/** A busy writer leaves this batch pending. Completed batches need no separate checkpoint. */
export function expireScreenTextBatch(hub: HubDB, now: number, limit = batchSize): number | null {
  const cutoff = new Date(now - retentionMs).toISOString();
  const expiredAt = new Date(now).toISOString();
  let changed = 0;
  const committed = tryWriteWithoutWaiting(hub, () => {
    const rows = hub.db.prepare<[string, number], {
      rowid: number; id: string; title: string; unhashed_body: string | null;
    }>(`
      SELECT r.rowid,r.id,r.title,CASE WHEN c.text_hash IS NULL THEN r.body END AS unhashed_body
      FROM records r LEFT JOIN record_ingest_seq c ON c.record_id=r.id
      WHERE ${screenBody} AND ${endTime}<julianday(?)
      ORDER BY ${endTime},r.rowid LIMIT ?
    `).all(cutoff, limit);
    if (!rows.length) return;
    const saveDigest = hub.db.prepare("UPDATE record_ingest_seq SET text_hash=? WHERE record_id=?");
    const clearText = hub.db.prepare(`UPDATE records SET body='',
      context=json_set(COALESCE(context,'{}'),'${expiryPath}',?) WHERE rowid=?`);
    const clearIndex = hub.db.prepare("UPDATE records_fts SET body='' WHERE rowid=?");
    const clearMarks = hub.db.prepare("DELETE FROM quote_marks WHERE version_id=?");
    for (const { rowid, id, title, unhashed_body } of rows) {
      // An older writer may have left the digest uncached. Preserve the original version hash.
      if (unhashed_body !== null) saveDigest.run(recordTextHash(title, unhashed_body), id);
      clearText.run(expiredAt, rowid);
      clearIndex.run(rowid);
      clearMarks.run(id);
    }
    changed = rows.length;
  });
  return committed ? changed : null;
}

export function startScreenTextRetention(hub: HubDB, onChange: () => void): () => void {
  let continuation: ReturnType<typeof setImmediate> | undefined;
  const batch = (now: number) => {
    continuation = undefined;
    try {
      const changed = expireScreenTextBatch(hub, now);
      if (changed) onChange();
      if (changed === batchSize) continuation = setImmediate(() => batch(now)).unref();
    } catch {
      console.error(JSON.stringify({ location: "screen_text.expire", category: "storage" }));
    }
  };
  const tick = () => { if (!continuation) batch(Date.now()); };
  const timer = setInterval(tick, intervalMs).unref();
  tick();
  return () => { clearInterval(timer); clearImmediate(continuation); };
}
