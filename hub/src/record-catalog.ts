import { createHash } from "node:crypto";
import type { HubDB } from "./db.ts";

const visibilityException = (row: string) => `(${row}sensitivity='private' OR ${row}source='manual.correction')`;

/** Hash the immutable text as a pair. Context, corrections and query projections may change independently. */
export function recordTextHash(title: string, body: string): Buffer {
  return createHash("sha256").update(JSON.stringify([title, body])).digest();
}

/** Records that name a repository or working directory. A covering index keeps project-name lookups
 * off the encrypted bodies: the known-names list scans these few rows instead of every record. */
export const projectPathsWhere = `source<>'manual.correction' AND (json_extract(context,'$.repo') IS NOT NULL OR json_extract(context,'$.cwd') IS NOT NULL)`;

/** Called inside the Hub migration transaction. Older writers also advance the sequence via the trigger. */
export function ensureRecordCatalog(db: HubDB["db"]) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='record_ingest_seq'").get()) {
    db.exec(`
      CREATE TABLE record_ingest_seq(seq INTEGER PRIMARY KEY AUTOINCREMENT, record_id TEXT NOT NULL UNIQUE, text_hash BLOB);
      INSERT INTO record_ingest_seq(seq,record_id) SELECT rowid,id FROM records;
      INSERT OR IGNORE INTO distill_state(k,v)
        SELECT CASE k WHEN 'correction_rowid' THEN 'correction_ingest_seq' ELSE 'last_ingest_seq' END,
          json(min(max(0,CAST(v AS INTEGER)),(SELECT coalesce(max(seq),0) FROM record_ingest_seq)))
        FROM distill_state WHERE k IN ('last_rowid','correction_rowid');
    `);
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('record_ingest_seq') WHERE name='history_seq'").get()) {
    db.exec(`
      ALTER TABLE record_ingest_seq ADD COLUMN history_seq INTEGER;
      CREATE UNIQUE INDEX record_history_reissued ON record_ingest_seq(history_seq) WHERE history_seq IS NOT NULL;
      -- Repair earlier withdrawals on upgrade while the notice still exists.
      ${reissueHistory("projection_changes c JOIN records root ON root.id=c.entity_id", "c.kind='record_gone'")}
    `);
  }
  db.exec(`
    -- The common case (an unedited, non-private original) needs no encrypted body page.
    CREATE INDEX IF NOT EXISTS records_visibility_exceptions ON records(id) WHERE ${visibilityException("")};
    CREATE INDEX IF NOT EXISTS records_project_paths ON records(json_extract(context,'$.repo'),json_extract(context,'$.cwd'),source,t_start_ms,id)
      WHERE ${projectPathsWhere};
    -- An earlier build copied only the correction checkpoint. Its saved sequence
    -- is a proven migration boundary even if new rows have since reused old rowids.
    INSERT OR IGNORE INTO distill_state(k,v)
      SELECT 'last_ingest_seq',json(max(0,min(CAST(s.v AS INTEGER),CAST(c.v AS INTEGER))))
      FROM distill_state s JOIN distill_state c ON c.k='correction_ingest_seq'
      WHERE s.k='last_rowid' AND NOT EXISTS(SELECT 1 FROM distill_state WHERE k='last_ingest_seq');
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

// Reserve a fresh AUTOINCREMENT position for the version a viewer must check
// again. Preserve the original seq and text_hash used by ingestion and slicing.
// A newly inserted effective correction already has a fresh position.
function reissueHistory(from: string, where: string) {
  return `INSERT INTO record_ingest_seq(record_id)
    SELECT coalesce(${newestCorrection("root.id")},root.id)
    FROM ${from} WHERE root.source<>'manual.correction' AND ${where}
    ON CONFLICT(record_id) DO UPDATE SET history_seq=excluded.seq;`;
}

export function refreshHistoryVersion(hub: HubDB, id: string) {
  if (!hub.frozen) hub.db.prepare(reissueHistory("records root", "root.id=?")).run(id);
}

/** A correction may target another correction in existing databases. UNION also terminates corrupt cycles. */
function lineage(start: string) {
  return `WITH RECURSIVE lineage(id,source,corrects,sensitivity) AS (
    ${start}
    UNION
    SELECT p.id,p.source,p.corrects,p.sensitivity FROM lineage l JOIN records p ON p.id=l.corrects
    WHERE l.source='manual.correction'
  )`;
}

// The caller already has a records row. Ordinary records need no ancestry lookup.
export function recordRoot(row: string) {
  return `CASE WHEN ${row}.source<>'manual.correction' THEN ${row}.id ELSE (
    ${lineage(`SELECT ${row}.id,${row}.source,${row}.corrects,${row}.sensitivity`)}
    SELECT id FROM lineage WHERE source<>'manual.correction'
  ) END`;
}

export function correctionFamily(root: string) {
  // Anchor each step on the parent key. The index also exists on frozen v19 snapshots.
  return `WITH RECURSIVE family(id,t_start_ms) AS (
    SELECT c.id,c.t_start_ms FROM records c INDEXED BY records_corrects
    WHERE c.corrects=(${root}) AND c.source='manual.correction'
    UNION
    SELECT c.id,c.t_start_ms FROM family f CROSS JOIN records c INDEXED BY records_corrects
    WHERE c.corrects=f.id AND c.source='manual.correction'
  )`;
}

export function newestCorrection(root: string) {
  return `(${correctionFamily(root)} SELECT id FROM family ORDER BY t_start_ms DESC,id DESC LIMIT 1)`;
}

export function privateLineage(id: string) {
  return `EXISTS (
    ${lineage(`SELECT p.id,p.source,p.corrects,p.sensitivity FROM records p WHERE p.id=${id}`)}
    SELECT 1 FROM lineage WHERE sensitivity='private'
  )`;
}

// A historical version must be public in its own right and cannot bypass a current privacy withdrawal.
function publicVersion(row: string, effective: string) {
  return `${row}.sensitivity<>'private'
    AND (${row}.source<>'manual.correction' OR NOT ${privateLineage(`${row}.id`)})
    AND NOT ${privateLineage(effective)}`;
}

export const publicRecord = `EXISTS (
  SELECT 1 FROM records root WHERE root.id=(${recordRoot("r")}) AND root.sensitivity<>'private'
    AND ${publicVersion("r", newestCorrection("root.id"))}
)`;

// IN can return NULL on a miss because many rows have no parent. Only a
// positive match proves that this version has a child.
const hasChild = "r.id IN (SELECT c.corrects FROM records c INDEXED BY records_corrects)";
// SQLite stores rowid alongside the indexed parent ID. Test both together,
// so we don't read a body page or enumerate every correction in the library.
const noParent = `EXISTS (SELECT 1 FROM records p INDEXED BY records_corrects
                         WHERE p.corrects IS NULL AND p.rowid=r.rowid)`;

/** Used on one thread's inputs, including IDs missing after a deletion.
 * Ordinary originals without a child are public. An exception with no
 * parent and no child is either private or an orphaned correction, both
 * hidden. Every possible lineage still goes through the full rule. */
export const publicThreadInput = `CASE WHEN r.id IS NULL THEN 0
  -- Check the sparse index once per statement. If empty, every existing
  -- input is an ordinary public original, even if its body isn't cached.
  WHEN NOT EXISTS (SELECT 1 FROM records x INDEXED BY records_visibility_exceptions
                   WHERE ${visibilityException("x.")}) THEN 1
  WHEN ${hasChild}
    OR EXISTS (SELECT 1 FROM records x INDEXED BY records_visibility_exceptions
               WHERE x.id=r.id AND ${visibilityException("x.")}) THEN
    CASE WHEN ${hasChild} OR NOT ${noParent} THEN ${publicRecord} ELSE 0 END
  ELSE 1 END`;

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
    WITH requested AS MATERIALIZED (
      SELECT r.id,${recordRoot("r")} AS root FROM json_each(?) ids CROSS JOIN records r ON r.id=ids.value
    ), roots AS MATERIALIZED (
      SELECT root FROM requested WHERE root IS NOT NULL GROUP BY root
    ), effective AS MATERIALIZED (
      SELECT root,${newestCorrection("roots.root")} AS correction FROM roots
    ), visibility AS MATERIALIZED (
      SELECT root, NOT ${privateLineage("e.correction")} AS visible FROM effective e
    )
    SELECT r.id,q.root, (v.visible AND r.sensitivity<>'private'
        AND (r.source<>'manual.correction' OR NOT ${privateLineage("r.id")})) AS visible, c.text_hash AS digest,
      CASE WHEN c.text_hash IS NULL THEN r.title END AS title, CASE WHEN c.text_hash IS NULL THEN r.body END AS body
    FROM requested q JOIN records r ON r.id=q.id LEFT JOIN visibility v ON v.root=q.root
    LEFT JOIN record_ingest_seq c ON c.record_id=r.id`).all(JSON.stringify([...new Set(ids)]));
  return new Map(rows.map(row => [row.id, { record_id: row.root ?? row.id, version_id: row.id,
    content_hash: (row.digest ?? recordTextHash(row.title, row.body)).toString("hex"), private: !row.visible }]));
}
