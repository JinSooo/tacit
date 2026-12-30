import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { HubDB, recordListCursor } from "../src/db.ts";
import { recordSearchIndexes, selectApproximateRecordMatches, type RecordListOptions } from "../src/record-search.ts";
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

// A broad scope must reach the index path even when the 512 newest rows miss.
function seedRecent(hub: HubDB) {
  const time = at(10);
  hub.db.transaction(() => {
    hub.db.prepare(`WITH RECURSIVE sequence(n) AS (
      SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n<33000
    )
    INSERT INTO records(id,schema,device,source,kind,t_start,title,body,capture,sensitivity,redactions,t_received,t_start_ms)
    SELECT printf('%026d',n),1,'mac','mac.screen','event',?,'Workshop monitor','inventory nursery',
      '{"method":"manual"}','normal',0,?,? FROM sequence`).run(time, time, Date.parse(time));
    hub.db.prepare(`INSERT INTO records_fts(rowid,title,body)
      SELECT rowid,title,body FROM records WHERE t_start_ms=?`).run(Date.parse(time));
  })();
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

test("sparse single Han searches preserve exact title, body, scope, and screen matches", () => {
  const titleOnly = screen(0, { source: "manual.note", title: "观察鸮", body: "inventory" });
  const standalone = screen(1, { source: "manual.note", body: "hidden 鸮", sensitivity: "private" });
  const priorScreen = screen(2, { body: "鸮巢" });
  const latestMatch = screen(3, { body: "㐀鸮" });
  const newerNonMatch = screen(4, { body: "warehouse" });
  const compatibilityNeighbor = screen(5, { source: "manual.note", body: "﨎鸮" });
  const symbolNeighbor = screen(6, { source: "manual.note", body: "䷀鸮" });
  const unassigned = screen(7, { source: "manual.note", body: "观察\u9fff" });
  const records = [titleOnly, standalone, priorScreen, latestMatch, newerNonMatch, compatibilityNeighbor,
    symbolNeighbor, unassigned];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  seedRecent(ctx.db);

  expect(allPages(ctx.db, { q: "龘" })).toEqual([]);
  // Without screen grouping, include the older prefix-only pair as well
  // as standalone and suffix matches beyond the recent probe.
  expect(allPages(ctx.db, { q: "鸮" }, {})).toEqual([
    symbolNeighbor.id, compatibilityNeighbor.id, latestMatch.id, priorScreen.id, standalone.id, titleOnly.id,
  ]);
  expect(allPages(ctx.db, { q: "鸮" })).toEqual([
    symbolNeighbor.id, compatibilityNeighbor.id, standalone.id, titleOnly.id, latestMatch.id,
  ]);
  expect(allPages(ctx.db, { q: "鸮" }, { ...agent, recordFilter: "r.sensitivity<>'private'" })).toEqual([
    symbolNeighbor.id, compatibilityNeighbor.id, titleOnly.id, latestMatch.id,
  ]);
  expect(allPages(ctx.db, { q: "鸮", source: "mac.screen", to: at(2) })).toEqual([priorScreen.id]);
  expect(allPages(ctx.db, { q: "䷀" })).toEqual([symbolNeighbor.id]);
  expect(allPages(ctx.db, { q: "\u9fff" })).toEqual([unassigned.id]);
});

test("single Han suffixes stay searchable across gaps, block boundaries and query-only connections", () => {
  seedRecent(ctx.db);
  // Every hit is older than the ordered probe. Include a compatibility ideograph.
  const notes = [0x3400, 0x34ff, 0x3500, 0x4e00, 0x4e01, 0x9fa5, 0xfa0e].map((code, i) =>
    screen(i, { source: "manual.note", body: String.fromCodePoint(code) + "龘" }));
  expect(ctx.db.ingest(notes).accepted).toBe(notes.length);
  const expected = notes.map(note => note.id).reverse();
  // query_only forbids creating even the temporary FTS vocabulary.
  ctx.db.db.pragma("query_only=ON");
  try {
    expect(allPages(ctx.db, { q: "龘", limit: "20" }, {})).toEqual(expected);
  } finally { ctx.db.db.pragma("query_only=OFF"); }
  expect(allPages(ctx.db, { q: "龘", limit: "20" }, {})).toEqual(expected);
  expect(allPages(ctx.db, { q: "龘", limit: "2" }, {})).toEqual(expected);
});

test("a high rowid alone changes the single-Han plan, never the matches", () => {
  seedRecent(ctx.db);
  const sql = ctx.db.db;
  // A delete can leave a large gap. Keep a small fixture while exercising
  // the plan that avoids stepping through high-frequency vocabulary pages.
  sql.exec(`INSERT INTO records(rowid,id,schema,device,source,kind,t_start,title,body,capture,sensitivity,redactions,t_received,t_start_ms)
    SELECT 1000000,printf('%026d',1000000),schema,device,source,kind,t_start,title,body,capture,sensitivity,redactions,t_received,t_start_ms
      FROM records WHERE rowid=1;
    INSERT INTO records_fts(rowid,title,body) SELECT rowid,title,body FROM records WHERE rowid=1000000`);
  const notes = ["㐀鸮", "㓿鸮", "㔀鸮", "﨎鸮", "鸮巢", "鸮"].map((body, i) =>
    screen(i, { source: "manual.note", body }));
  expect(ctx.db.ingest(notes).accepted).toBe(notes.length);
  expect(allPages(ctx.db, { q: "鸮", limit: "3" }, {})).toEqual(notes.map(n => n.id).reverse());
  expect(sql.prepare("SELECT 1 FROM temp.sqlite_schema WHERE name='record_search_terms'").get()).toBeUndefined();
  sql.pragma("query_only=ON");
  try {
    expect(allPages(ctx.db, { q: "龘" }, {})).toEqual([]);
  } finally { sql.pragma("query_only=OFF"); }
});

test("switching between previews and full records never reuses a previous page or exposes its body", () => {
  const first = screen(0, { source: "manual.note", body: "温室样品" });
  const next = screen(1, { source: "manual.note", body: "苗圃记录" });
  const latest = (full: boolean) => ctx.db.list(new URLSearchParams(full ? "limit=1&body=1" : "limit=1")).records[0];
  expect(ctx.db.ingest([first]).accepted).toBe(1);
  expect(latest(false)).not.toHaveProperty("body");
  expect(latest(true)?.body).toBe(first.body);
  expect(ctx.db.ingest([next]).accepted).toBe(1);
  expect(latest(true)?.body).toBe(next.body);
  expect(latest(false)?.id).toBe(next.id);
  expect(latest(false)).not.toHaveProperty("body");
  expect(ctx.db.delete(next.id!)).toBe(true);
  expect(latest(true)?.body).toBe(first.body);
});

test("single Han candidate seeks see sync, true deletion and rowid reuse from a second connection", () => {
  seedRecent(ctx.db);
  const peer = new HubDB(ctx.file, ctx.config.dbKey, { fileMustExist: true });
  try {
    const synced = screen(1, { source: "manual.note", body: "龘巢" });
    const rowid = (id: string) => peer.db.prepare<[string], number>("SELECT rowid FROM records WHERE id=?").pluck().get(id);
    expect(allPages(ctx.db, { q: "龘" })).toEqual([]);
    expect(peer.ingest([synced], synced.device).accepted).toBe(1);
    expect(allPages(ctx.db, { q: "龘" })).toEqual([synced.id]);
    const deletedRowid = rowid(synced.id!);
    expect(peer.delete(synced.id!)).toBe(true);
    const reused = screen(2, { source: "manual.note", body: "新鸮" });
    expect(peer.ingest([reused], reused.device).accepted).toBe(1);
    expect(rowid(reused.id!)).toBe(deletedRowid);
    expect(allPages(ctx.db, { q: "龘" })).toEqual([]);
    expect(allPages(ctx.db, { q: "鸮" })).toEqual([reused.id]);
  } finally {
    peer.close();
  }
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
  seedRecent(ctx.db);
  const indexes = Array.from(recordSearchIndexes.matchAll(/CREATE INDEX IF NOT EXISTS (\w+)/g), match => match[1]!);
  for (const name of indexes) ctx.db.db.exec(`DROP INDEX ${name}`);
  ctx.db.close();
  const oldBytes = readFileSync(ctx.file);
  const frozen = new HubDB(ctx.file, ctx.config.dbKey, { frozen: true, fileMustExist: true });
  try {
    expect(allPages(frozen, { q: "育苗" })).toEqual([newer.id]);
    expect(allPages(frozen, { q: "苗" })).toEqual([newer.id]);
    expect(allPages(frozen, { q: "龘" })).toEqual([]);
    const cursor = recordListCursor(Date.parse(at(10)), "0".repeat(26), 1);
    expect(allPages(frozen, { q: "育苗", cursor, device: "mac" })).toEqual([newer.id]);
    expect(frozen.list(new URLSearchParams({ q: "inventory", device: "mac", limit: "1" }), agent)
      .records.map(row => row.id)).toEqual(["33000".padStart(26, "0")]);
    expect(allPages(frozen, { q: "garden", device: "mac", from: at(3), to: at(4) })).toEqual([newer.id]);
  }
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

test("approximate search scopes visibility and keeps the strongest screen in each group", () => {
  const best = screen(0, { body: "星舟 设置 页面 部件" });
  const newer = screen(1, { body: "星舟 设置 页面" });
  const content = screen(2, { body: best.body, source: "manual.note" });
  const privateNote = screen(3, { body: best.body, source: "manual.note", sensitivity: "private" });
  const strict = screen(4, { body: "星舟 设置 页面 部件 布局 确认" });
  const others = Array.from({ length: 7 }, (_, i) =>
    screen(5 + i, { title: `机房窗口 ${i}`, body: best.body }));
  expect(ctx.db.ingest([best, newer, content, privateNote, strict, ...others]).accepted).toBe(12);
  const filters = new URLSearchParams({ to: at(3), q: strict.body });
  const publicOnly = { ...agent, recordFilter: "r.sensitivity <> 'private'" };
  expect(selectApproximateRecordMatches(ctx.db, filters, publicOnly, []).map(row => row.id)).toEqual([content.id, best.id]);
  filters.set("to", at(4));
  expect(selectApproximateRecordMatches(ctx.db, filters, publicOnly, [strict.id]).map(row => row.id)).toEqual([content.id]);
  filters.delete("to");
  expect(selectApproximateRecordMatches(ctx.db, filters, publicOnly, [strict.id]).map(row => row.id))
    .toEqual([content.id, ...others.slice(-4).reverse().map(row => row.id)]);
});

test("near text cannot replace a scoped exact word or use a lone hit for a two-term search", () => {
  const quote = "联调排期确认移到周二";
  const variant = screen(0, { body: "纪要 v3 联调排期确人移到周二", source: "manual.note" });
  const perfect = screen(1, { body: quote, source: "manual.note" });
  expect(ctx.db.ingest([variant, perfect]).accepted).toBe(2);
  const query = (q: string, to = at(0)) => selectApproximateRecordMatches(ctx.db, new URLSearchParams({ q, to }), agent, []);
  expect(query(`${quote} 纪要`)).toMatchObject([{ id: variant.id, matched_terms: ["纪要"], matched_text: "联调排期确人移到周二" }]);
  expect(query(`${quote} 纪要`, at(1))).toEqual([]);
  expect(query(`${quote} 讨论`)).toEqual([]);
  expect(query(`${quote} v4`)).toEqual([]);
});

test("a rare indexed anchor retrieves a two-of-six match older than the recent scan", () => {
  const candidate = screen(0, { title: "报告", body: "星舟 设置", source: "manual.note" });
  const noise = Array.from({ length: 150 }, (_, i) =>
    screen(i + 1, { title: "常见摘录", body: "设置 页面", source: "manual.note" }));
  expect(ctx.db.ingest([candidate, ...noise]).accepted).toBe(151);
  const query = new URLSearchParams({ q: "星舟 设置 页面 部件 太乱 不好看" });
  expect(selectApproximateRecordMatches(ctx.db, query, agent, [])).toEqual([{
    id: candidate.id, match_mode: "partial_terms", matched_terms: ["星舟", "设置"],
    missing_terms: ["页面", "部件", "太乱", "不好看"],
  }]);
  ctx.db.deleteMany([candidate.id]);
  expect(selectApproximateRecordMatches(ctx.db, query, agent, [])).toEqual([]);
});
