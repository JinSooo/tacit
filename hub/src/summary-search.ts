import type { HubDB } from "./db.ts";
import { contextFactSql } from "./distill/session-purpose.ts";

const sources = [
  { table: "threads", owner: "id", fields: ["title", "brief"], predicate: "", watched: ["id", "title", "brief"] },
  { table: "projects", owner: "id", fields: ["name", "brief"], predicate: "", watched: ["id", "name", "brief"] },
  { table: "facts", owner: "thread_id", fields: ["text"], predicate: "kind='open' AND invalid_at IS NULL AND thread_id IS NOT NULL",
    watched: ["id", "thread_id", "kind", "invalid_at", "text"] },
] as const;

function documentSelect({ table, owner, fields }: typeof sources[number]) {
  // The padding gives the last one or two Han characters of each field a full trigram.
  const text = fields.map(f => `coalesce(${f},'')`).join(" || char(10) || ") + " || '  '";
  return `SELECT '${table}',id,${owner},${text} FROM ${table}`;
}

/** Stable integer document IDs survive a VACUUM of the source tables. Only searchable text enters the projection. */
export function ensureSummarySearch(db: HubDB["db"]) {
  const exists = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='summary_documents'").get();
  if (!exists) db.exec(`
    CREATE TABLE summary_documents(seq INTEGER PRIMARY KEY, origin TEXT NOT NULL, source_id TEXT NOT NULL,
      owner_id TEXT NOT NULL, text TEXT NOT NULL, UNIQUE(origin,source_id));
    CREATE VIRTUAL TABLE summary_fts USING fts5(text,content='summary_documents',content_rowid='seq',tokenize='trigram');
    CREATE VIRTUAL TABLE summary_terms USING fts5vocab(summary_fts,'instance');
    INSERT INTO summary_fts(summary_fts,rank) VALUES('secure-delete',1);
    CREATE TRIGGER summary_document_insert AFTER INSERT ON summary_documents BEGIN
      INSERT INTO summary_fts(rowid,text) VALUES(new.seq,new.text);
    END;
    CREATE TRIGGER summary_document_delete AFTER DELETE ON summary_documents BEGIN
      INSERT INTO summary_fts(summary_fts,rowid,text) VALUES('delete',old.seq,old.text);
    END;
    CREATE TRIGGER summary_document_update AFTER UPDATE OF text ON summary_documents WHEN new.text IS NOT old.text BEGIN
      INSERT INTO summary_fts(summary_fts,rowid,text) VALUES('delete',old.seq,old.text);
      INSERT INTO summary_fts(rowid,text) VALUES(new.seq,new.text);
    END;
  `);
  for (const source of sources) {
    const { table, predicate, watched } = source;
    const select = documentSelect(source);
    const insert = "INSERT INTO summary_documents(origin,source_id,owner_id,text) ";
    if (!exists) db.exec(insert + select + (predicate ? " WHERE " + predicate : ""));
    const eligible = predicate ? " AND " + predicate : "";
    const upsert = `${insert}${select} WHERE id=new.id${eligible} ON CONFLICT(origin,source_id) DO UPDATE SET
      owner_id=excluded.owner_id,text=excluded.text`;
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS summary_${table}_insert AFTER INSERT ON ${table} BEGIN
        ${predicate ? `DELETE FROM summary_documents WHERE origin='${table}' AND source_id=new.id AND NOT EXISTS(
          SELECT 1 FROM ${table} WHERE id=new.id${eligible});` : ""}
        ${upsert};
      END;
      CREATE TRIGGER IF NOT EXISTS summary_${table}_update AFTER UPDATE OF ${watched.join(",")} ON ${table}
      WHEN ${watched.map(f => `old.${f} IS NOT new.${f}`).join(" OR ")} BEGIN
        DELETE FROM summary_documents WHERE origin='${table}' AND source_id=old.id
          AND (old.id<>new.id ${predicate ? `OR NOT EXISTS(SELECT 1 FROM ${table} WHERE id=new.id${eligible})` : ""});
        ${upsert};
      END;
      CREATE TRIGGER IF NOT EXISTS summary_${table}_delete AFTER DELETE ON ${table} BEGIN
        DELETE FROM summary_documents WHERE origin='${table}' AND source_id=old.id;
      END;
    `);
  }
}

export function summaryMatches(kind: "threads" | "projects", terms: string[]) {
  const where: string[] = [], args: string[] = [];
  for (const term of terms) {
    const points = Array.from(term);
    let candidates = "";
    if (points.length >= 3) {
      candidates = "seq IN (SELECT rowid FROM summary_fts WHERE summary_fts MATCH ?) AND ";
      args.push('"' + term.replaceAll('"', '""') + '"');
    } else if (/^\p{Script=Han}+$/u.test(term)) {
      // FTS5 MATCH needs three characters. Seek only the matching trigram prefix in the indexed vocabulary.
      candidates = "seq IN (SELECT doc FROM summary_terms WHERE term>=? AND term<?) AND ";
      args.push(term, points.slice(0, -1).join("") + String.fromCodePoint(points.at(-1)!.codePointAt(0)! + 1));
    }
    // Keep the index intact for human review. An open question must not bring
    // back a machine approval or a source removed from this task.
    // CASE instead of OR: with OR, SQLite scans by origin and checks the evidence
    // of every open fact before it has narrowed the candidates by text.
    const origin = kind === "threads"
      ? `CASE origin WHEN 'threads' THEN 1 WHEN 'facts' THEN EXISTS(
          SELECT 1 FROM facts f WHERE f.id=summary_documents.source_id AND ${contextFactSql}) ELSE 0 END`
      : "origin='projects'";
    where.push(`id IN (SELECT owner_id FROM summary_documents WHERE ${candidates}instr(lower(text),lower(?))>0 AND ${origin})`);
    args.push(term);
  }
  return { where, args: args as (string | number)[] };
}


export function checkSummarySearch(db: HubDB["db"]) {
  db.exec("INSERT INTO summary_fts(summary_fts,rank) VALUES('integrity-check',1)");
  for (const source of sources) {
    const expected = documentSelect(source) + (source.predicate ? " WHERE " + source.predicate : "");
    const actual = `SELECT origin,source_id,owner_id,text FROM summary_documents WHERE origin='${source.table}'`;
    if (db.prepare(`SELECT 1 FROM (${expected} EXCEPT ${actual}) LIMIT 1`).get() ||
        db.prepare(`SELECT 1 FROM (${actual} EXCEPT ${expected}) LIMIT 1`).get()) {
      throw new Error("Summary search index differs from stored summaries");
    }
  }
}

export function rebuildSummarySearch(db: HubDB["db"]) {
  for (const { table } of sources) for (const event of ["insert","update","delete"]) {
    db.exec(`DROP TRIGGER IF EXISTS summary_${table}_${event}`);
  }
  db.exec("DROP TABLE IF EXISTS summary_terms; DROP TABLE IF EXISTS summary_fts; DROP TABLE IF EXISTS summary_documents");
  ensureSummarySearch(db);
}
