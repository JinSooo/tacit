import { AgentReads } from "../src/agent.ts";
import { agentOperation } from "../src/agent-device.ts";
import { expect, spyOn, test } from "bun:test";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { type HubDB, openExistingHistory } from "../src/db.ts";
import * as files from "../src/file-operations.ts";
import { receiptTransaction, receiptWritten } from "../src/history-durability.ts";
import { exportHistory } from "../src/history-export.ts";
import { reconcileHistory } from "../src/history-reconcile.ts";
import { ingestLocalAudio, isLocalAudio } from "../src/record-sources.ts";
import { fixture, ingestMacCapture, setup } from "./helpers.ts";

// Windows cannot flush a removed journal. SQLite flushes a truncated one itself.
const rollbackJournal = process.platform === "win32" ? "truncate" : "delete";

test("every history writer flushes its commits and ends them the same way", () => {
  const ctx = setup();
  try {
    const other = openExistingHistory(ctx.file, ctx.config.dbKey, false);
    try {
      for (const db of [ctx.db.db, other]) {
        expect(db.pragma("fullfsync", { simple: true })).toBe(1);
        expect(db.pragma("journal_mode", { simple: true })).toBe(rollbackJournal);
      }
      // Windows would refuse to delete a journal that the other connection keeps open.
      for (const db of [ctx.db.db, other, ctx.db.db, other]) {
        db.exec("INSERT INTO distill_state(k,v) VALUES('fixture','1') ON CONFLICT(k) DO UPDATE SET v=v+1");
      }
      expect(ctx.db.db.prepare("SELECT v FROM distill_state WHERE k='fixture'").pluck().get()).toBe("4");
    } finally { other.close(); }
  } finally { ctx.cleanup(); }
});

test("an empty journal beside a closed library does not block exporting or checking it", () => {
  const ctx = setup();
  try {
    ctx.db.ingest([fixture()]);
    ctx.db.close();
    closeSync(openSync(ctx.file + "-journal", "a"));
    expect(files.hasOpenJournal(ctx.file)).toBe(false);
    expect(exportHistory(ctx.file, ctx.config.dbKey, undefined, 1).records).toHaveLength(1);
    for (const suffix of ["-wal", "-shm"]) {
      closeSync(openSync(ctx.file + suffix, "a"));
      expect(files.hasOpenJournal(ctx.file)).toBe(true);
      files.removeFile(ctx.file + suffix);
    }
    writeFileSync(ctx.file + "-journal", "unfinished");
    expect(files.hasOpenJournal(ctx.file)).toBe(true);
  } finally { ctx.cleanup(); }
});

test("fullSync requests Darwin F_FULLFSYNC and falls back only when needed", () => {
  const calls: number[][] = [];
  const fallback = (fd: number) => { calls.push([fd]); };
  const sync = (fd: number, command: number) => { calls.push([fd, command]); return fd === 1 ? 0 : -1; };
  files.fullSync(1, "darwin", sync, fallback);
  files.fullSync(2, "darwin", sync, fallback);
  files.fullSync(3, "linux", sync, fallback);
  expect(calls).toEqual([[1, 51], [2, 51], [2], [3]]);
});

const mac = test.skipIf(process.platform !== "darwin");

for (const device of ["mac", "windows"] as const) {
  test(`${device} capture receipts start at the new ingest range, even when retrying an older recording`, () => {
    const ctx = setup();
    const sql = ctx.db.db;
    const prepare = spyOn(sql, "prepare");
    try {
      const voice = (ref: string, origin = String(device)) => fixture({
        source: `${device}.audio`, device: origin, source_ref: ref, capture: { method: "asr" },
        kind: "span", t_end: "2026-11-08T10:01:00+08:00", body: "合成的布样检查记录",
      });
      const old = voice("older"), local = voice("local"), remote = voice("remote", "another-host");
      const note = fixture({ source: "manual.note", device, capture: { method: "manual" } });
      expect(ctx.db.ingest([old]).accepted).toBe(1);
      const batch = [old, local, remote, note];
      const write = () => ingestLocalAudio(ctx.db, device, () => ctx.db.ingest(batch));
      expect(write()).toMatchObject({ accepted: 3, duplicates: 1 });
      expect(write().duplicates).toBe(4);
      expect(isLocalAudio(ctx.db, [local.id])).toBe(true);
      for (const other of [old, remote, note]) expect(isLocalAudio(ctx.db, [other.id])).toBe(false);

      // Even a duplicate-only batch must not scan this device's entire recording history.
      const receipt = prepare.mock.calls.find(([query]) => query.includes("INSERT INTO local_audio_capture"))![0];
      const plan = sql.prepare<[Buffer, number, string], { detail: string }>("EXPLAIN QUERY PLAN " + receipt)
        .all(Buffer.alloc(32), 1, device).map(row => row.detail);
      expect(plan[0]).toMatch(/SEARCH i USING INTEGER PRIMARY KEY \(rowid>\?\)/);
      expect(plan[1]).toMatch(/SEARCH r .*\(id=\?\)/);
    } finally {
      prepare.mockRestore();
      ctx.cleanup();
    }
  });
}

mac("Darwin binds the real two-argument fcntl for a directory", () => {
  const fd = openSync(import.meta.dir, "r");
  try { files.fullSync(fd, "darwin", undefined, () => { throw Error("unexpected fallback"); }); }
  finally { closeSync(fd); }
});

mac("ingest flushes one committed batch, never duplicate, rejected or rolled-back records", () => {
  const ctx = setup();
  const sync = files.syncDirectory;
  const calls: [string, boolean][] = [];
  const spy = spyOn(files, "syncDirectory").mockImplementation(path => {
    calls.push([path, ctx.db.db.inTransaction]);
    sync(path);
  });
  try {
    const batch = [fixture(), fixture()];
    expect(ingestMacCapture(ctx.db, batch).accepted).toBe(2);
    expect(calls).toEqual([[ctx.dir, false]]);
    expect(ingestMacCapture(ctx.db, batch).duplicates).toBe(2);
    expect(ctx.db.ingest([null]).rejected).toHaveLength(1);
    expect(() => receiptTransaction(ctx.db.db, () => {
      ctx.db.ingest([fixture()]);
      throw Error("abort");
    })).toThrow("abort");
    expect(ctx.db.ingest([]).accepted).toBe(0);
    expect(calls).toHaveLength(1);
    receiptTransaction(ctx.db.db, () => {
      for (const row of batch) ctx.db.ingest([fixture({ source: "manual.correction", corrects: row.id,
        sensitivity: "private", capture: { method: "manual" } })]);
      expect(calls).toHaveLength(1);
    });
    expect(calls).toEqual([[ctx.dir, false], [ctx.dir, false]]);
    expect(ctx.db.effective(batch[0]!.id)?.sensitivity).toBe("private");
  } finally { spy.mockRestore(); ctx.cleanup(); }
});

mac("deletion flushes once for actual removals or new device tombstones", () => {
  const ctx = setup();
  const rows = [fixture(), fixture()];
  const ids = rows.map(r => r.id);
  const spy = spyOn(files, "syncDirectory");
  try {
    ctx.db.ingest(rows);
    spy.mockClear();
    expect(ctx.db.deleteMany(ids)).toBe(2);
    expect(ctx.db.deleteMany(ids)).toBe(0);
    expect(spy.mock.calls).toEqual([[ctx.dir]]);
    const late = fixture();
    expect(ctx.db.deleteMany([late.id], late.device)).toBe(0);
    expect(ctx.db.deleteMany([late.id], late.device)).toBe(0);
    expect(ctx.db.ingest([late]).duplicates).toBe(1);
    expect(spy.mock.calls).toEqual([[ctx.dir], [ctx.dir]]);
  } finally { spy.mockRestore(); ctx.cleanup(); }
});

mac("a frozen privacy reconciliation flushes the whole page before acknowledgement", () => {
  const ctx = setup();
  const rows = [fixture(), fixture()];
  ctx.db.ingest(rows);
  ctx.db.close();
  const spy = spyOn(files, "syncDirectory");
  try {
    const changes = rows.map(({ id }) => ({ id, kind: "private" as const }));
    const run = () => reconcileHistory(ctx.file, ctx.config.dbKey, changes).items.map(i => i.status);
    expect(run()).toEqual(["applied", "applied"]);
    expect(run()).toEqual(["already", "already"]);
    expect(spy.mock.calls).toEqual([[ctx.dir]]);
  } finally { spy.mockRestore(); ctx.cleanup(); }
});

mac("failed post-commit sync is retried before acknowledging a duplicate, memory databases skip it", () => {
  const ctx = setup();
  const Database = createRequire(import.meta.url)("better-sqlite3-multiple-ciphers");
  const memory: HubDB["db"] = new Database(":memory:");
  const spy = spyOn(files, "syncDirectory").mockImplementationOnce(() => { throw Error("sync failed"); });
  try {
    const row = fixture();
    receiptTransaction(memory, () => { memory.exec("CREATE TABLE notes(id INTEGER)"); receiptWritten(memory); });
    expect(() => ctx.db.ingest([row])).toThrow("sync failed");
    expect(ctx.db.ingest([row]).duplicates).toBe(1);
    expect(ctx.db.ingest([row]).duplicates).toBe(1);
    expect(spy.mock.calls).toEqual([[ctx.dir], [ctx.dir]]);
  } finally { spy.mockRestore(); memory.close(); ctx.cleanup(); }
});

mac("offline audit batches flush before the sender can discard them, and skip replays", () => {
  const ctx = setup();
  const spy = spyOn(files, "syncDirectory");
  try {
    const entries = [1, 2].map(() => ({ id: fixture().id, at: new Date().toISOString(), tool: "synthetic",
      cwd: "/synthetic/project", project_id: fixture().id, result_ids: [], cached: true }));
    const send = () => agentOperation(new AgentReads(ctx.db), "synthetic-device", "audit_sync", { entries });
    expect(send().body).toEqual({ accepted: 2 });
    expect(send().body).toEqual({ accepted: 2 });
    expect(spy.mock.calls).toEqual([[ctx.dir]]);
  } finally { spy.mockRestore(); ctx.cleanup(); }
});

mac("duplicate recordings flush a newly received summary exclusion just once", () => {
  const ctx = setup();
  const spy = spyOn(files, "syncDirectory");
  try {
    const record = fixture({ device: "android-synthetic", source: "android.audio", source_ref: fixture().id,
      capture: { method: "asr" } });
    expect(ctx.db.ingest([record], record.device).accepted).toBe(1);
    spy.mockClear();
    for (let i = 0; i < 2; i++) {
      expect(ctx.db.ingest([{ ...record, distill_excluded: true }], record.device).duplicates).toBe(1);
    }
    expect(spy.mock.calls).toEqual([[ctx.dir]]);
  } finally { spy.mockRestore(); ctx.cleanup(); }
});
