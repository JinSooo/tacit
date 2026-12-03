import { createHash } from "node:crypto";
import type { HubDB } from "./db.ts";

/** Hash the immutable text as a pair. Context, corrections and query projections may change independently. */
export function recordTextHash(title: string, body: string): Buffer {
  return createHash("sha256").update(JSON.stringify([title, body])).digest();
}

/** Called inside the Hub migration transaction. Older writers also advance the sequence via the trigger. */
export function ensureRecordCatalog(db: HubDB["db"]) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='record_ingest_seq'").get()) {
    db.exec(`
      CREATE TABLE record_ingest_seq(seq INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL UNIQUE, text_hash BLOB);
      INSERT INTO record_ingest_seq(seq,record_id) SELECT rowid,id FROM records;
      INSERT OR IGNORE INTO distill_state(k,v)
        SELECT 'correction_ingest_seq',json(min(CAST(v AS INTEGER),(SELECT coalesce(max(seq),0) FROM record_ingest_seq)))
        FROM distill_state WHERE k='correction_rowid';
    `);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_frame_records(record_id TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS pending_frame_record_delete AFTER DELETE ON records BEGIN
      DELETE FROM pending_frame_records WHERE record_id=old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS record_ingest_insert AFTER INSERT ON records BEGIN
      INSERT INTO record_ingest_seq(record_id) VALUES(new.id);
    END;
    CREATE TRIGGER IF NOT EXISTS record_ingest_delete AFTER DELETE ON records BEGIN
      DELETE FROM record_ingest_seq WHERE record_id=old.id;
    END;
  `);
}

// Fail closed on missing ancestry, cycles and any private original or latest correction.
export const publicRecord = `NOT EXISTS (
  WITH RECURSIVE lineage(id,sensitivity,source,corrects) AS (
    SELECT r.id,r.sensitivity,r.source,r.corrects
    UNION
    SELECT p.id,p.sensitivity,p.source,p.corrects FROM lineage l JOIN records p ON p.id=l.corrects
    WHERE l.source='manual.correction'
  )
  SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM lineage WHERE source<>'manual.correction')
  UNION ALL
  SELECT 1 FROM lineage l WHERE l.sensitivity='private' OR
    (SELECT c.sensitivity FROM records c WHERE c.corrects=l.id AND c.source='manual.correction'
      ORDER BY c.t_start_ms DESC,c.id DESC LIMIT 1)='private'
)`;

export interface VersionReference {
  record_id: string;
  version_id: string;
  content_hash: string;
  private: boolean;
}

/** Resolve only the returned page. An older Hub may have inserted a record without a cached digest. */
export function versionReferences(db: HubDB["db"], ids: string[]): Map<string, VersionReference> {
  if (!ids.length) return new Map();
  type Row = { id: string; root: string | null; visible: number; digest: Buffer | null; title: string; body: string };
  const rows = db.prepare<[string], Row>(`
    SELECT r.id, CASE WHEN r.source<>'manual.correction' THEN r.id ELSE (
      WITH RECURSIVE lineage(id,source,corrects) AS (
        SELECT r.id,r.source,r.corrects UNION
        SELECT p.id,p.source,p.corrects FROM lineage l JOIN records p ON p.id=l.corrects WHERE l.source='manual.correction'
      ) SELECT id FROM lineage WHERE source<>'manual.correction'
    ) END AS root, ${publicRecord} AS visible, c.text_hash AS digest,
      CASE WHEN c.text_hash IS NULL THEN r.title END AS title, CASE WHEN c.text_hash IS NULL THEN r.body END AS body
    FROM records r LEFT JOIN record_ingest_seq c ON c.record_id=r.id
    WHERE r.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids));
  return new Map(rows.map(row => [row.id, { record_id: row.root ?? row.id, version_id: row.id,
    content_hash: (row.digest ?? recordTextHash(row.title, row.body)).toString("hex"), private: !row.visible }]));
}
