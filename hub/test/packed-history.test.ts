import { expect, test } from "bun:test";
import { HubDB, openHistoryReadOnly } from "../src/db.ts";
import { checkRecordFts, rebuildRecordFts } from "../src/record-fts.ts";
import { expireScreenTextBatch } from "../src/screen-text-retention.ts";
import { fixture, setup } from "./helpers.ts";

test("reopen a compact index, expire only old screen text and remove the original postings", () => {
  const ctx = setup();
  try {
    const old = fixture({ title: "Cedar", body: "sunflower" });
    const now = Date.parse(old.t_start) + 49 * 3600_000;
    const fresh = fixture({ t_start: new Date(now - 3600_000).toISOString(), body: "orchard" });
    // Reproduce the existing on-disk layout without invoking a migration on open.
    ctx.db.db.exec(`
      DROP TABLE records_fts;
      DROP VIEW IF EXISTS record_search_text;
      CREATE VIEW record_search_text AS
        SELECT rowid AS rid,tacit_bigram(title) AS title,tacit_bigram(body) AS body FROM records;
      CREATE VIRTUAL TABLE records_fts USING fts5(title, body, tokenize='unicode61', content='record_search_text', content_rowid='rid');
      INSERT INTO records_fts(records_fts,rank) VALUES('secure-delete',1);
    `);
    expect(ctx.db.ingest([old, fresh]).accepted).toBe(2);
    ctx.db.close();
    ctx.db = new HubDB(ctx.file, ctx.config.dbKey, { screenTextClock: () => 0 });
    const reader = openHistoryReadOnly(ctx.file, ctx.config.dbKey);
    try {
      expect(reader.prepare("SELECT count(*) FROM records_fts WHERE body<>''").pluck().get()).toBe(2);
    } finally { reader.close(); }
    const hits = (word: string) => ctx.db.db.prepare("SELECT count(*) FROM records_fts WHERE records_fts MATCH ?").pluck().get(word);
    expect(hits("sunflower")).toBe(1);
    expect(expireScreenTextBatch(ctx.db, now)).toBe(1);
    expect(ctx.db.get(old.id)?.body).toBe("");
    expect(ctx.db.get(fresh.id)?.body).toBe(fresh.body);
    expect(hits("sunflower")).toBe(0);
    expect(hits("Cedar")).toBe(1);
    expect(hits("orchard")).toBe(1);
    checkRecordFts(ctx.db);
    expect(ctx.db.delete(fresh.id)).toBe(true);
    expect(hits("orchard")).toBe(0);
    checkRecordFts(ctx.db);
    // A view still returns the underlying text when the index has lost postings.
    ctx.db.db.exec("DELETE FROM records_fts WHERE rowid = (SELECT rowid FROM records LIMIT 1)");
    expect(() => checkRecordFts(ctx.db)).toThrow("differs from stored records");
    rebuildRecordFts(ctx.db);
    checkRecordFts(ctx.db);
    expect(hits("Cedar")).toBe(1);
    expect(hits("sunflower")).toBe(0);
  } finally { ctx.cleanup(); }
});
