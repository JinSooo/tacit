import type { HubDB } from "./db.ts";
import { tryWriteWithoutWaiting } from "./db-busy.ts";
import { bigram } from "./record-search.ts";

export const recordFtsSchema = `
  CREATE VIEW record_search_text AS
    SELECT rowid AS rid,tacit_bigram(title) AS title,tacit_bigram(body) AS body FROM records;
  CREATE VIRTUAL TABLE records_fts USING fts5(title, body, tokenize='unicode61', content='record_search_text', content_rowid='rid');
  INSERT INTO records_fts(records_fts, rank) VALUES('secure-delete', 1);
`;
export const insertRecordFts = "INSERT INTO records_fts(rowid,title,body) VALUES(?,?,?)";

type IndexedText = { rowid: number; title: string; body: string };

// SQLite's native driver cannot write while a statement is being iterated.
function* storedTexts(hub: HubDB) {
  const first = hub.db.prepare<[], IndexedText>("SELECT rowid,title,body FROM records ORDER BY rowid LIMIT 128");
  const next = hub.db.prepare<[number], IndexedText>("SELECT rowid,title,body FROM records WHERE rowid>? ORDER BY rowid LIMIT 128");
  for (let batch = first.all(); batch.length; batch = next.all(batch.at(-1)!.rowid)) yield* batch;
}

/** Explicit maintenance. Checking all records is deliberately separate from opening the database. */
export function checkRecordFts(hub: HubDB): void {
  hub.db.transaction(() => {
    if (!hub.db.prepare("SELECT 1 FROM records_fts_config WHERE k='secure-delete' AND v=1").get()) {
      throw new Error("Record search index does not securely delete entries");
    }
    // External-content reads return the view, even if a posting is missing.
    // rank=1 makes FTS5 compare every indexed token and position with that view.
    if (hub.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name='record_search_text'").get()) {
      try { hub.db.exec("INSERT INTO records_fts(records_fts,rank) VALUES('integrity-check',1)"); }
      catch (cause) { throw new Error("Record search index differs from stored records", { cause }); }
      return;
    }
    hub.db.exec("INSERT INTO records_fts(records_fts) VALUES('integrity-check')");
    const indexed = hub.db.prepare<[number], IndexedText>("SELECT rowid,title,body FROM records_fts WHERE rowid=?");
    for (const row of storedTexts(hub)) {
      const match = indexed.get(row.rowid);
      if (!match || match.title !== bigram(row.title) || match.body !== bigram(row.body)) {
        throw new Error("Record search index differs from stored records");
      }
    }
    if (hub.db.prepare(`SELECT 1 FROM records_fts f WHERE NOT EXISTS
      (SELECT 1 FROM records r WHERE r.rowid=f.rowid) LIMIT 1`).get()) {
      throw new Error("Record search index has orphaned entries");
    }
  }).immediate();
}

/** Rebuild from canonical records, including missing FTS rows, in one rollback-journal transaction. */
export function rebuildRecordFts(hub: Pick<HubDB, "db">): void {
  hub.db.transaction(() => {
    hub.db.exec("DROP TABLE IF EXISTS records_fts; DROP VIEW IF EXISTS record_search_text");
    hub.db.exec(recordFtsSchema);
    hub.db.exec("INSERT INTO records_fts(records_fts) VALUES('rebuild')");
    hub.db.exec("INSERT INTO records_fts(records_fts,rank) VALUES('integrity-check',1)");
  }).immediate();
}

const holdOff = 60_000;
const interval = 5 * 60_000;
const mergePages = 32;

export function startRecordFtsMaintenance(hub: HubDB) {
  let lastActivity = Date.now();
  let dataVersion = hub.db.pragma("data_version", { simple: true });
  let pending = true;
  let merging = false;
  const markActivity = (changed = false) => {
    lastActivity = Date.now();
    pending ||= changed;
  };
  const timer = setInterval(() => {
    try {
      const version = hub.db.pragma("data_version", { simple: true });
      if (version !== dataVersion) {
        dataVersion = version;
        pending = true;
      }
      if (!pending || Date.now() - lastActivity < holdOff) return;
      let merged = false;
      if (tryWriteWithoutWaiting(hub, () => {
        const total = hub.db.prepare<[], { changes: number }>("SELECT total_changes() changes");
        const before = total.get()!.changes;
        hub.db.prepare("INSERT INTO records_fts(records_fts,rank) VALUES('merge',?)").run(merging ? mergePages : -mergePages);
        merged = total.get()!.changes - before >= 2;
      })) {
        // A final fresh pass also picks up segments written while a merge was running.
        pending = merged || merging;
        merging = merged;
      }
    } catch {
      // Keep the index available and leave diagnosis/rebuild to explicit maintenance.
      pending = false;
      merging = false;
    }
  }, interval);
  timer.unref();
  return { markActivity, close: () => clearInterval(timer) };
}
