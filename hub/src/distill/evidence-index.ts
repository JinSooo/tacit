import type { HubDB } from "../db.ts";

// json_tree quotes keys containing underscores, unlike the JSON paths passed to json_each.
const path = "replace(ref.path, '\"', '')";
const quote = "ref.key='record_id' AND ref.path GLOB '$.quotes[[][0-9]*]' AND instr(ref.path, '].')=0 AND instr(ref.path, '][')=0";
export const legacyDayFilter = "json_type(CASE WHEN json_valid(detail) THEN detail END,'$.polished_segments') IS NULL";
const sources = [
  { kind: "fact", table: "facts", key: "id", column: "evidence", match: "ref.path='$'" },
  { kind: "thread", table: "threads", key: "id", column: "detail", match: quote },
  { kind: "project", table: "projects", key: "id", column: "detail", match: quote },
  { kind: "day", table: "days", key: "date", column: "detail", match: `
    ref.key='id' OR ${path} IN ('$.record_ids','$.omitted_record_ids')
    OR ${path} GLOB '$.items[[]*].record_ids'
    OR ${path} GLOB '$.polished_segments[[]*].record_ids'
    OR ${path} GLOB '$.polished_segments[[]*].dependencies'
    OR ${path} GLOB '$.polished_segments[[]*].model_dependencies'` },
  { kind: "timeline_correction", table: "distill_state", key: "k", column: "v", match: `${path} GLOB '$.*.record_ids'` },
] as const;

export type EvidenceOwner = typeof sources[number]["kind"];

/** The JSON remains authoritative. SQLite also maintains this index for older hub binaries. */
export function ensureEvidenceIndex(sql: HubDB["db"], temporary = false) {
  const schema = temporary ? "temp" : "main", temp = temporary ? "TEMP" : "";
  const exists = sql.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type='table' AND name='derived_record_refs'`).get();
  sql.exec(`CREATE ${temp} TABLE IF NOT EXISTS derived_record_refs (
    record_id TEXT NOT NULL, kind TEXT NOT NULL, owner_id TEXT NOT NULL,
    PRIMARY KEY(record_id, kind, owner_id)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS ${schema}.derived_record_refs_owner ON derived_record_refs(kind, owner_id);`);
  if (!temporary) sql.exec(`CREATE INDEX IF NOT EXISTS facts_superseded_by ON facts(superseded_by) WHERE superseded_by IS NOT NULL;
  CREATE INDEX IF NOT EXISTS days_legacy_evidence ON days(date) WHERE ${legacyDayFilter};`);

  for (const { kind, table, key, column, match } of sources) {
    const eligible = (alias: string) => kind === "timeline_correction"
      ? `${alias}.${key} GLOB 'timeline_corrections:*'` : "1";
    const insertRefs = (alias: string, from: string) => {
      const doc = `${alias}.${column}`;
      return `INSERT INTO derived_record_refs(record_id,kind,owner_id)
        SELECT DISTINCT ref.atom,'${kind}',${alias}.${key} FROM ${from}json_tree(CASE WHEN json_valid(${doc}) THEN ${doc} END) ref
        WHERE ${eligible(alias)} AND ${alias}.${key} IS NOT NULL AND ref.type='text' AND (${match});`;
    };
    const removeRefs = (alias: string) => `DELETE FROM derived_record_refs WHERE kind='${kind}' AND owner_id=${alias}.${key};`;
    sql.exec(`
      CREATE ${temp} TRIGGER IF NOT EXISTS derived_refs_${kind}_insert AFTER INSERT ON ${table}
      WHEN ${eligible("NEW")} BEGIN
        ${removeRefs("NEW")}
        ${insertRefs("NEW", "")}
      END;
      CREATE ${temp} TRIGGER IF NOT EXISTS derived_refs_${kind}_update AFTER UPDATE OF ${key},${column} ON ${table}
      WHEN (${eligible("OLD")} OR ${eligible("NEW")}) AND (OLD.${key} IS NOT NEW.${key} OR OLD.${column} IS NOT NEW.${column}) BEGIN
        ${removeRefs("OLD")}
        DELETE FROM derived_record_refs WHERE kind='${kind}' AND owner_id=NEW.${key} AND NEW.${key} IS NOT OLD.${key};
        ${insertRefs("NEW", "")}
      END;
      CREATE ${temp} TRIGGER IF NOT EXISTS derived_refs_${kind}_delete AFTER DELETE ON ${table}
      WHEN ${eligible("OLD")} BEGIN
        ${removeRefs("OLD")}
      END;`);
    if (!exists) sql.exec(insertRefs("owner", `${table} owner CROSS JOIN `));
  }
}

/** Keep record IDs as the outer loop, so even empty or small batches avoid scanning owners. */
export const referencedOwners = `SELECT refs.owner_id FROM json_each(?) changed
  CROSS JOIN derived_record_refs refs ON refs.record_id=changed.value AND refs.kind=?`;
