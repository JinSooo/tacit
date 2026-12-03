import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { HubDB, recordListCursor } from "../src/db.ts";
import { recordSearchIndexes, type RecordListOptions } from "../src/record-search.ts";
import { fixture, setup } from "./helpers.ts";
import type { RecordV1 } from "../../packages/record/index.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
const screen = (minute: number, overrides: Partial<RecordV1> = {}) => fixture({
  t_start: at(minute), title: "Workshop monitor", context: { app: "synthetic.workshop", window: "Inventory" },
  body: "温室育苗 garden", ...overrides,
});
const agent = { collapseScreenMatches: true, prioritizeContent: true };

function allPages(hub: HubDB, filters: Record<string, string>, options: RecordListOptions = agent) {
  const p = new URLSearchParams({ limit: "1", body: "1", ...filters });
  const ids: string[] = [];
  for (;;) {
    const page = hub.list(p, options);
    ids.push(...page.records.map(record => record.id!));
    if (!page.next_cursor) return ids;
    expect(page.records.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    p.set("cursor", page.next_cursor);
  }
}

test("tier cursors cross into the screen tier once and preserve the latest matching screen per group", () => {
  const ids = ["1", "2", "3", "4"].map(value => value.padStart(26, "0"));
  const old = screen(6);
  const tiedLower = screen(10, { id: ids[0] });
  const tiedWinner = screen(10, { id: ids[1], source: "windows.screen" });
  const differentWindow = screen(9, { context: { app: "synthetic.workshop", window: "Shipping" } });
  const privateScreen = screen(8, { sensitivity: "private" });
  const differentDevice = screen(7, { device: "other-mac" });
  const browser = screen(5, { source: "mac.browser", source_ref: "visit-1" });
  const contentLower = screen(0, { id: ids[2], source: "manual.note" });
  const contentHigher = screen(0, { id: ids[3], source: "manual.note" });
  const records = [old, tiedLower, tiedWinner, differentWindow, privateScreen, differentDevice, browser, contentLower, contentHigher];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  expect(allPages(ctx.db, { q: "温室育苗 garden" })).toEqual([
    contentHigher.id, contentLower.id, tiedWinner.id, differentWindow.id, privateScreen.id, differentDevice.id, browser.id,
  ]);
  expect(allPages(ctx.db, { source: "mac.screen" })).toEqual([
    tiedLower.id, differentWindow.id, privateScreen.id, differentDevice.id,
  ]);
  const publicAgent = { ...agent, recordFilter: "r.sensitivity <> 'private'" };
  expect(allPages(ctx.db, { q: "苗" }, publicAgent)).toEqual([
    contentHigher.id, contentLower.id, tiedWinner.id, differentWindow.id, differentDevice.id, browser.id,
  ]);
  const deniedNewest = { ...publicAgent, recordFilter: `r.id <> '${tiedWinner.id}' AND r.sensitivity <> 'private'` };
  expect(allPages(ctx.db, {}, deniedNewest)).toEqual([
    contentHigher.id, contentLower.id, tiedLower.id, differentWindow.id, differentDevice.id, browser.id,
  ]);
  expect(allPages(ctx.db, {}, { ...agent, prioritizeContent: false })).toEqual([
    tiedWinner.id, differentWindow.id, privateScreen.id, differentDevice.id, browser.id, contentHigher.id, contentLower.id,
  ]);
  expect(allPages(ctx.db, { from: at(5), to: at(8), device: "mac" })).toEqual([privateScreen.id, old.id, browser.id]);
  expect(allPages(ctx.db, {}, { collapseScreenMatches: false, prioritizeContent: false })).toEqual([
    tiedWinner.id, tiedLower.id, differentWindow.id, privateScreen.id, differentDevice.id, old.id, browser.id,
    contentHigher.id, contentLower.id,
  ]);
});

test("a newer screen outside the text match does not suppress an older matching screen", () => {
  const old = screen(0, { body: "育苗 garden" });
  const oneTerm = screen(1, { body: "育苗 shelf" });
  const otherTerm = screen(2, { body: "清点 garden" });
  const publicVersion = screen(3, { title: "Delivery", body: "育苗 garden" });
  const laterPrivate = screen(4, { title: "Delivery", body: "育苗 garden", sensitivity: "private" });
  expect(ctx.db.ingest([old, oneTerm, otherTerm, publicVersion, laterPrivate]).accepted).toBe(5);
  expect(allPages(ctx.db, { q: "育苗 garden" })).toEqual([laterPrivate.id, publicVersion.id, old.id]);
  expect(allPages(ctx.db, { q: "苗 garden" }, { ...agent, recordFilter: "r.sensitivity<>'private'" })).toEqual([publicVersion.id, old.id]);
});

test("a common posting list still finds the sparse matches beyond the ordered probe", () => {
  const records = Array.from({ length: 1050 }, (_, i) => fixture({
    source: "manual.note", t_start: new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString(),
    body: i < 3 ? "garden 育苗" : "garden warehouse",
  }));
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  expect(allPages(ctx.db, { q: "garden 苗" })).toEqual([records[2]!.id, records[1]!.id, records[0]!.id]);
  const cursor = recordListCursor(Date.parse(records[3]!.t_start), records[3]!.id, 0);
  expect(allPages(ctx.db, { q: "garden", cursor })).toEqual([records[2]!.id, records[1]!.id, records[0]!.id]);
});

test("bounded FTS matches stay ordered by event time when records arrive out of order", () => {
  const records = Array.from({ length: 2200 }, (_, i) => fixture({
    source: "manual.note", t_start: at(i === 0 ? 5000 : i === 2198 ? -50 : i),
    body: i % 2 === 0 ? "orchid collection" : "warehouse shelves",
  }));
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  const expected = records.filter(record => record.body.startsWith("orchid"))
    .sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start)).map(record => record.id);
  expect(allPages(ctx.db, { q: "orchid", limit: "300" })).toEqual(expected);
});

test("FTS health checks canonical rows and rebuild repairs a missing row and an orphan under encryption", () => {
  const original = screen(7, { title: "syntheticdeletewindow", body: "syntheticdelete 育苗" });
  const correction = fixture({
    source: "manual.correction", corrects: original.id, body: "syntheticdelete correction",
    capture: { method: "manual" }, t_start: at(8),
  });
  expect(ctx.db.ingest([original, correction]).accepted).toBe(2);
  ctx.db.checkRecordSearchIndex();
  ctx.db.db.prepare("DELETE FROM records_fts WHERE rowid=(SELECT rowid FROM records WHERE id=?)").run(original.id);
  ctx.db.db.exec("INSERT INTO records_fts(rowid,title,body) VALUES(999,'orphanmarker','orphanmarker')");
  expect(() => ctx.db.checkRecordSearchIndex()).toThrow("differs from stored records");

  ctx.db.rebuildRecordSearchIndex();
  ctx.db.checkRecordSearchIndex();
  expect(allPages(ctx.db, { q: "syntheticdelete" })).toEqual([correction.id, original.id]);
  expect(allPages(ctx.db, { q: "orphanmarker" })).toEqual([]);
  const after = screen(9);
  expect(ctx.db.ingest([after]).accepted).toBe(1);
  expect(ctx.db.delete(original.id)).toBe(true);
  ctx.db.checkRecordSearchIndex();
  expect(allPages(ctx.db, { q: "syntheticdelete" })).toEqual([]);
  expect(ctx.db.get(correction.id)).toBeNull();
  expect(ctx.db.db.serialize().includes(Buffer.from("syntheticdelete"))).toBe(false);
});

test("old encrypted v19 snapshots page without installing the indexes and normal reopening adds them", () => {
  const old = screen(3), newer = screen(4);
  expect(ctx.db.ingest([old, newer]).accepted).toBe(2);
  const indexes = Array.from(recordSearchIndexes.matchAll(/CREATE INDEX IF NOT EXISTS (\w+)/g), match => match[1]!);
  for (const name of indexes) ctx.db.db.exec(`DROP INDEX ${name}`);
  ctx.db.close();
  const oldBytes = readFileSync(ctx.file);
  const frozen = new HubDB(ctx.file, ctx.config.dbKey, { frozen: true, fileMustExist: true });
  try { expect(allPages(frozen, { q: "育苗" })).toEqual([newer.id]); }
  finally { frozen.close(); }
  expect(readFileSync(ctx.file)).toEqual(oldBytes);

  const reopened = new HubDB(ctx.file, ctx.config.dbKey, { fileMustExist: true });
  try {
    for (const name of indexes) expect(reopened.db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(name)).toBeDefined();
    expect(reopened.db.pragma("user_version", { simple: true })).toBe(19);
    expect(allPages(reopened, { q: "育苗" })).toEqual([newer.id]);
    reopened.checkRecordSearchIndex();
  } finally { reopened.close(); }
});
