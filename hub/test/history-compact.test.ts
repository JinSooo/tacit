import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { readFileSync, readdirSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { HubDB, openExistingHistory, openHistoryReadOnly, operationOutboxKey } from "../src/db.ts";
import { compactHistory } from "../src/history-compact.ts";
import { OperationLog } from "../src/operation-log.ts";
import { pollRetentionMs, reclaimHistoryPages } from "../src/poll-retention.ts";
import { fixture, setup } from "./helpers.ts";

test("offline compaction preserves holes, search, encryption and non-poll traces", () => {
  const ctx = setup();
  try {
    const db = ctx.db.db;
    const old = new OperationLog(ctx.db);
    const query = old.start("records.get", {transport:"direct"}, {component:"device"});
    query.finishResponse(200);
    const failed = old.start("status.get", {}, {component:"device"});
    failed.finishResponse(503);
    const now = Date.now()+pollRetentionMs;
    const forgotten = fixture({source:"manual.note",body:"gonefirst"});
    const retained = fixture({source:"manual.note",body:"greenhouse 育苗 原文",sensitivity:"private"});
    expect(ctx.db.ingest([forgotten,retained]).accepted).toBe(2);
    ctx.db.delete(forgotten.id);
    // Old internal-content index and a database that cannot release free pages.
    db.exec(`DROP TABLE records_fts; DROP VIEW record_search_text;
      CREATE VIRTUAL TABLE records_fts USING fts5(title, body, tokenize='unicode61');
      INSERT INTO records_fts(records_fts,rank) VALUES('secure-delete',1);
      INSERT INTO records_fts(rowid,title,body) SELECT rowid,tacit_bigram(title),tacit_bigram(body) FROM records;
      PRAGMA auto_vacuum=NONE; VACUUM;
      CREATE TABLE removed(data BLOB); INSERT INTO removed VALUES(zeroblob(5242880)); DROP TABLE removed`);
    ctx.db.checkRecordSearchIndex();
    const row = db.prepare("SELECT rowid,id FROM records").get();
    expect(() => compactHistory(ctx.dir,ctx.config.dbKey,now)).toThrow("backup_database_in_use");
    ctx.db.close();
    const result = compactHistory(ctx.dir,ctx.config.dbKey,now);
    expect(result.polls).toBe(1);
    expect(result.after).toBeLessThan(result.before-4*1024**2);
    expect(readFileSync(ctx.file).includes(Buffer.from("greenhouse"))).toBe(false);
    expect(statSync(ctx.file).size).toBe(result.after);
    const read = openHistoryReadOnly(ctx.file,ctx.config.dbKey);
    try {
      expect(read.pragma("auto_vacuum",{simple:true})).toBe(2);
      expect(read.prepare("SELECT rowid,id FROM records").get()).toEqual(row);
      expect(read.prepare("SELECT 1 FROM sqlite_schema WHERE name='records_fts_content'").get()).toBeUndefined();
      expect(read.prepare("SELECT body FROM records_fts WHERE records_fts MATCH '育苗'").get()).toBeDefined();
    } finally { read.close(); }
    ctx.db = new HubDB(ctx.file,ctx.config.dbKey);
    const log = new OperationLog(ctx.db);
    expect(log.trace(query.span.trace_id).run).toBeNull();
    expect(log.trace(failed.span.trace_id).run?.status).toBe("failed");
    expect(ctx.db.get(retained.id)?.body).toBe(retained.body);
    expect(ctx.db.get(forgotten.id)).toBeNull();
    expect(ctx.db.ingest([forgotten]).accepted).toBe(0);
    ctx.db.delete(retained.id);
    ctx.db.checkRecordSearchIndex();
    expect(ctx.db.db.prepare("SELECT 1 FROM records_fts WHERE records_fts MATCH 'greenhouse'").get()).toBeUndefined();
  } finally { ctx.cleanup(); }
});

test("unreadable keys, pending journals and verification failures never replace the source", () => {
  const ctx = setup();
  try {
    ctx.db.db.exec("CREATE TABLE dead_space(x); INSERT INTO dead_space VALUES(zeroblob(2000000)); DROP TABLE dead_space; DROP TABLE summary_fts");
    ctx.db.close();
    const bytes = readFileSync(ctx.file);
    expect(() => compactHistory(ctx.dir,"wrong-test-key")).toThrow();
    writeFileSync(ctx.file+"-journal","in use");
    expect(() => compactHistory(ctx.dir,ctx.config.dbKey)).toThrow("history_unavailable");
    unlinkSync(ctx.file+"-journal");
    expect(() => compactHistory(ctx.dir,ctx.config.dbKey)).toThrow();
    expect(readFileSync(ctx.file).equals(bytes)).toBe(true);
    expect(readdirSync(ctx.dir).some(f=>f.startsWith(".incremental-backup-owned-"))).toBe(false);
  } finally { ctx.cleanup(); }
});

test("new encrypted databases incrementally release space within a page budget", () => {
  const ctx = setup();
  try {
    const db = ctx.db.db;
    db.exec("CREATE TABLE test_fill(x); INSERT INTO test_fill VALUES(zeroblob(8388608)); DROP TABLE test_fill");
    const before = statSync(ctx.file).size;
    const step = db.transaction(()=>reclaimHistoryPages(db));
    expect(step.immediate()).toBe(true);
    const reclaimed = before - statSync(ctx.file).size;
    expect(reclaimed).toBeGreaterThan(0);
    expect(reclaimed).toBeLessThanOrEqual(130*4096);
    for (let i=0;i<30 && step.immediate();i++);
    expect(step.immediate()).toBe(false);
    expect(before-statSync(ctx.file).size).toBeGreaterThan(5*1024**2);
    expect(db.pragma("integrity_check",{simple:true})).toBe("ok");
  } finally { ctx.cleanup(); }
});

test("offline maintenance refuses an undrained operation queue and the CLI reopens the compacted library", () => {
  const ctx = setup();
  try {
    ctx.db.db.exec("CREATE TABLE scratch(x); INSERT INTO scratch VALUES(zeroblob(4194304)); DROP TABLE scratch");
    ctx.db.close();
    const spool = ctx.file + ".operations-pending";
    writeFileSync(spool, "invalid");
    const before = readFileSync(ctx.file);
    expect(() => compactHistory(ctx.dir,ctx.config.dbKey)).toThrow();
    expect(readFileSync(ctx.file).equals(before)).toBe(true);
    writeFileSync(spool, "");
    const queue = openExistingHistory(spool, operationOutboxKey(ctx.config.dbKey), false);
    try {
      queue.exec("CREATE TABLE pending(batch TEXT); CREATE TABLE loss(id TEXT); INSERT INTO pending VALUES ('[]')");
      expect(() => compactHistory(ctx.dir,ctx.config.dbKey)).toThrow("history_operations_pending");
      expect(readFileSync(ctx.file).equals(before)).toBe(true);
      queue.exec("DELETE FROM pending");
    } finally { queue.close(); }
    const cmd = Bun.spawnSync([process.execPath,"hub/src/cli.ts","history-compact"], {
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env: { ...process.env, RA_DATA_DIR: ctx.dir, RA_DB_KEY: ctx.config.dbKey }
    });
    expect(cmd.exitCode).toBe(0);
    const result = JSON.parse(cmd.stdout.toString());
    expect(result.before).toBe(before.length);
    expect(result.after).toBeLessThan(result.before);
    ctx.db = new HubDB(ctx.file,ctx.config.dbKey);
    ctx.db.checkRecordSearchIndex();
  } finally { ctx.cleanup(); }
});
