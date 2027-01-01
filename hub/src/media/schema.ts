import type { HubDB } from "../db.ts";
import type { MediaVault } from "./vault.ts";

// The encrypted history holds searchable text and references. Original bytes live
// outside history.db and outside the recording and screenshot backup directories.
export const mediaSchema = `
  -- Only the content and external-reference indexes follow a restored library.
  -- A desktop restore rekeys history.db. Never use its new key for those indexes.
  CREATE TABLE IF NOT EXISTS media_library(
    id INTEGER PRIMARY KEY CHECK(id=1), namespace BLOB NOT NULL CHECK(length(namespace)=32)
  );
  INSERT INTO media_library SELECT 1,randomblob(32) WHERE NOT EXISTS(SELECT 1 FROM media_library);
  CREATE TABLE IF NOT EXISTS imported_media(
    id TEXT PRIMARY KEY, blob TEXT UNIQUE NOT NULL, group_id TEXT NOT NULL,
    kind TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, state TEXT NOT NULL,
    note TEXT NOT NULL, duration_ms INTEGER, cues TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS media_by_group ON imported_media(group_id);
  CREATE INDEX IF NOT EXISTS media_by_state ON imported_media(state) WHERE state='processing';
  CREATE TABLE IF NOT EXISTS media_links(
    media_id TEXT NOT NULL, relation TEXT NOT NULL, target TEXT NOT NULL,
    PRIMARY KEY(media_id,relation,target)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS media_by_target ON media_links(relation,target);
  CREATE TABLE IF NOT EXISTS retired_media(blob TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS pending_media(blob TEXT PRIMARY KEY);
  -- Temporary status only. Never persist paths, upload capabilities or unsaved notes.
  CREATE TABLE IF NOT EXISTS media_receipts(
    id TEXT PRIMARY KEY, actor TEXT NOT NULL, kind TEXT NOT NULL, started INTEGER NOT NULL,
    saved_id TEXT, error TEXT
  );
  CREATE INDEX IF NOT EXISTS media_receipt_target ON media_receipts(saved_id);
  CREATE TRIGGER IF NOT EXISTS retire_media AFTER DELETE ON records WHEN old.source='manual.media' BEGIN
    INSERT OR IGNORE INTO retired_media SELECT blob FROM imported_media WHERE id=old.id;
    DELETE FROM imported_media WHERE id=old.id;
    DELETE FROM media_links WHERE media_id=old.id;
  END;
  CREATE TRIGGER IF NOT EXISTS detach_media AFTER DELETE ON records BEGIN
    DELETE FROM media_links WHERE relation='record' AND target=old.id;
    DELETE FROM media_receipts WHERE saved_id=old.id;
  END;
`;

export function removeRetiredMedia(sql: HubDB["db"], vault: MediaVault) {
  if (sql.inTransaction) throw new Error("uncommitted_media_deletion");
  const rows = sql.prepare<[], { blob: string }>("SELECT blob FROM retired_media").all();
  for (const row of rows) {
    vault.remove(row.blob);
    sql.prepare("DELETE FROM retired_media WHERE blob=?").run(row.blob);
  }
}
