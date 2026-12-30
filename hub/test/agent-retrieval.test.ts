import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { selectApproximateRecordMatches } from "../src/record-search.ts";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { summaryMatches } from "../src/summary-search.ts";
import { AgentReads } from "../src/agent.ts";
import { AGENT_TEXT_LIMIT } from "../src/agent-response.ts";
import { HubDB } from "../src/db.ts";
import { localDateString } from "../src/local-date.ts";
import { dayDrafts } from "../src/distill/day-review.ts";
import { frameView, sliceStep } from "../src/distill/run.ts";
import { sliceFrames } from "../src/distill/frames.ts";
import { DistillStore } from "../src/distill/store.ts";
import { Projection } from "../src/devices/projection.ts";
import { fixture, setup } from "./helpers.ts";
import searchExamples from "../../schema/fixtures/record-search-approximate.json";

const hitId = (id: string) => "v:" + id;

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());
async function read(kind: string, args: Record<string,string>) {
  const response = await new AgentReads(ctx.db).handle(kind, new URLSearchParams({ tool: "codex", ...args }));
  const text = await response.text();
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(40000);
  return { status: response.status, page: JSON.parse(text) };
}

test("filter-only search includes the entire local day, scopes every hit and keeps the matched correction version", async () => {
  const date = new Date(2026, 1, 5, 23, 59, 59, 999), day = localDateString(date.getTime());
  const original = fixture({ source: "manual.note", title: "试航纪要", body: "预算初稿 " + "🌕旧".repeat(18000), t_start: date.toISOString() });
  const other = fixture({ source: "manual.note", device: "other", title: original.title, t_start: date.toISOString() });
  const tomorrow = fixture({ source: "manual.note", t_start: new Date(+date + 1).toISOString() });
  const revised = fixture({ source: "manual.correction", corrects: original.id, t_start: date.toISOString(), body: "预算终稿" });
  expect(ctx.db.ingest([original, other, tomorrow, revised]).accepted).toBe(4);
  const filter = { from: day, to: day, source: "manual.note", device: "mac" };
  const { page } = await read("search", filter);
  expect(page.threads).toEqual([]); expect(page.projects).toEqual([]);
  expect(page.records.map((r: any) => r.id)).toEqual([hitId(original.id)]);
  const expected = createHash("sha256").update(JSON.stringify([original.title, original.body])).digest("hex");
  const ref = { record_id: original.id, version_id: original.id, content_hash: expected };
  expect(page.records[0]).toEqual({ id: hitId(original.id), title: original.title, source: original.source,
    t_start: original.t_start, snippet: expect.stringMatching(/^预算初稿/), record_id: original.id, superseded: true });
  const revisedHit = (await read("search", { q: "终稿" })).page.records[0];
  expect(revisedHit.id).toBe(hitId(revised.id));
  expect((await read("get", { id: revisedHit.id, level: "detail" })).page.item).toMatchObject({
    record_id: original.id, version_id: revised.id, content_hash: expect.stringMatching(/^[a-f0-9]{64}$/), body: revised.body,
  });
  const store = new DistillStore(ctx.db);
  store.upsertThread({ id: original.id, title: "试航纪要", status: "active" });
  expect((await read("search", { ...filter, q: "试航" })).page.threads).toEqual([]);
  expect((await read("get", { id: original.id })).page.kind).toBe("thread");

  const pinned = { id: page.records[0].id, level: "detail" };
  const first = (await read("get", { ...pinned, citation_ref: "p5" })).page;
  expect(first.citation_ref).toBe("p5");
  expect(first.item).toMatchObject(ref); expect(first.next_cursor).toBeTruthy();
  const later = fixture({ source: "manual.correction", corrects: original.id, t_start: new Date(+date + 2).toISOString(), body: "再次确认" });
  expect(ctx.db.ingest([later]).accepted).toBe(1);
  let cursor = first.next_cursor, body = first.item.body;
  while (cursor) {
    const next = (await read("get", { ...pinned, cursor, citation_ref: "p1234567890123456" })).page;
    expect(next.citation_ref).toBe("p1234567890123456");
    expect(next.item.content_hash).toBe(expected); expect(next.item.body.length).toBeGreaterThan(0);
    body += next.item.body; cursor = next.next_cursor;
  }
  expect(body).toBe(original.body);
  expect((await read("get", { id: original.id, version_id: other.id, level: "detail" })).status).toBe(404);
  const audit = new AgentReads(ctx.db).audit(new URLSearchParams({ limit: "100" }));
  const pinnedReads = audit.reads.filter((r: any) => r.args.id === pinned.id && r.ok);
  expect(pinnedReads.length).toBeGreaterThan(0);
  expect(pinnedReads.every((r: any) =>
    r.result_versions.length === 1 && r.result_versions[0].content_hash === expected)).toBe(true);
  ctx.db.deleteMany([original.id]);
  expect((await read("get", pinned)).status).toBe(404);
  expect(ctx.db.db.prepare("SELECT 1 FROM agent_read_versions WHERE result_id=? OR version_id=?").get(original.id, revised.id)).toBeUndefined();
});

test("a fragment of a misrecognized quote finds the original with the same date, device and source", async () => {
  const time = new Date(2026, 3, 16, 12);
  const day = localDateString(time.getTime());
  const body = "校准风向传感噐并拧紧底座";
  const record = fixture({ source: "mac.wechat", t_start: time.toISOString(), body });
  const otherDevice = fixture({ source: record.source, t_start: record.t_start, body, device: "other" });
  const otherSource = fixture({ source: "manual.note", t_start: record.t_start, body });
  const nextDay = fixture({ source: record.source, t_start: new Date(2026, 3, 17, 12).toISOString(), body });
  expect(ctx.db.ingest([record, otherDevice, otherSource, nextDay]).accepted).toBe(4);

  const filters = { from: day, to: day, device: record.device, source: record.source };
  expect((await read("search", { ...filters, q: "校准风向传感器并拧紧底座" })).page.records).toEqual([]);
  const { page } = await read("search", { ...filters, q: "拧紧底座" });
  expect(page.records.map((r: { id: string }) => r.id)).toEqual([hitId(record.id)]);
  const hit = page.records[0];
  const original = await read("get", { id: hit.id, level: "detail" });
  expect(original.page.item).toMatchObject({ body, version_id: record.id,
    content_hash: createHash("sha256").update(JSON.stringify([record.title, body])).digest("hex") });
});

test("a control character at the JSON size limit always advances a long-record cursor", async () => {
  const offset = 199998, body = "a".repeat(offset) + "\u001b\u001b";
  const cursorAt = (id: string, start: number) => Buffer.from(JSON.stringify([id, id, start])).toString("base64url");
  const get = (id: string, cursor: string) => read("get", { id, version_id: id, level: "detail", cursor });
  const sample = fixture({ source: "s.a", body });
  expect(ctx.db.ingest([sample]).accepted).toBe(1);
  const { page } = await get(sample.id, cursorAt(sample.id, offset));
  const oneChar = { ...page, item: { ...page.item, body: "\u001b", body_range: { start: offset, end: offset + 1, total: body.length } },
    next_cursor: cursorAt(sample.id, offset + 1) };
  const pad = AGENT_TEXT_LIMIT + 1 - Buffer.byteLength(JSON.stringify(oneChar));
  const record = fixture({ source: sample.source + "a".repeat(pad), body });
  expect(ctx.db.ingest([record]).accepted).toBe(1);
  let response = await get(record.id, cursorAt(record.id, offset));
  expect(response.status).toBe(200);
  expect(response.page.item.body_range.end).toBeGreaterThan(offset);
  let tail = response.page.item.body;
  if (response.page.next_cursor) {
    response = await get(record.id, response.page.next_cursor);
    tail += response.page.item.body;
  }
  expect(response.page.next_cursor).toBeNull();
  expect(tail).toBe(body.slice(offset));
});

test("filter-only discovery includes repeated screen activity that keyword search groups", async () => {
  const rows = [fixture({ title: "展板" }), fixture({ title: "展板", t_start: "2026-11-08T11:10:00+08:00" })];
  expect(ctx.db.ingest(rows).accepted).toBe(2);
  expect((await read("search", { q: "展板" })).page.records).toHaveLength(1);
  expect((await read("search", { source: "mac.screen" })).page.records.map((r: any) => r.id)).toEqual([hitId(rows[1]!.id), hitId(rows[0]!.id)]);
});

test("a private correction withdraws a previously public search handle", async () => {
  const original = fixture({ source: "manual.note", body: "预算初稿" });
  const correction = fixture({ source: "manual.correction", corrects: original.id, sensitivity: "private", body: "最终私密" });
  expect(ctx.db.ingest([original]).accepted).toBe(1);
  const hit = (await read("search", { q: "初稿" })).page.records[0];
  expect(hit.id).toBe(hitId(original.id));
  expect(ctx.db.ingest([correction]).accepted).toBe(1);
  expect((await read("search", { q: "初稿" })).page.records).toEqual([]);
  expect((await read("get", { id: hit.id, level: "detail" })).page).toEqual({ kind: "private_record" });
});

test("opening a search hit warns when the matched version has since been corrected", async () => {
  const original = fixture({ source: "manual.note", body: "纸鸢展板改用紫色。", t_start: "2026-10-15T09:00:00Z" });
  const correction = fixture({ source: "manual.correction", corrects: original.id,
    body: "纸鸢展板最终采用青色。", t_start: "2026-10-15T10:00:00Z" });
  expect(ctx.db.ingest([original]).accepted).toBe(1);
  const hit = (await read("search", { q: "纸鸢展板" })).page.records[0];
  expect(hit).toMatchObject({ id: hitId(original.id) });
  expect(hit.superseded).toBeUndefined();
  expect(ctx.db.ingest([correction]).accepted).toBe(1);

  const old = (await read("get", { id: hit.id, level: "detail", citation_ref: "p1" })).page;
  expect(old.item).toMatchObject({ record_id: original.id, version_id: original.id, body: original.body });
  expect(old.citation_ref).toBe("p1");
  expect(old.notice).toContain("a newer correction");

  const current = (await read("get", { id: old.item.record_id, level: "detail", citation_ref: "p2" })).page;
  expect(current.item).toMatchObject({ record_id: original.id, version_id: correction.id, body: correction.body });
  expect(current.citation_ref).toBe("p2");
  expect(current.notice).not.toContain("a newer correction");
});

test("opaque oversized metadata cannot strand the first record on a search or source-text page", async () => {
  const record = fixture({ source: "custom." + "r".repeat(65000), title: "试航", body: "清单".repeat(22000),
    context: { extra: { transcript: "synthetic hidden context".repeat(4000) } } });
  expect(ctx.db.ingest([record]).accepted).toBe(1);
  const { page: search } = await read("search", { q: "试航" });
  expect(search.records[0]).toEqual({ id: hitId(record.id), title: record.title, source: expect.stringMatching(/^custom\./),
    t_start: record.t_start, snippet: expect.stringContaining("清单") });
  expect(search.next_cursor).toBeNull();
  const { page } = await read("get", { id: search.records[0].id, level: "detail" });
  expect(page.item.truncated).toBe(true); expect(page.item.body_range.end).toBeGreaterThan(0);
  expect(page.next_cursor).toBeTruthy();
});

test("summary search checks evidence only for matching open facts", () => {
  const store = new DistillStore(ctx.db);
  store.upsertThread({ id: "t", title: "Harbor", status: "active" });
  const record = fixture({ source: "manual.note" });
  ctx.db.ingest([record]);
  for (const [id, text] of [["a", "amber"], ["b", "violet"], ["c", "indigo"]] as const) {
    store.writeFact({ id, thread_id: "t", kind: "open", text, evidence: [record.id], origin: "user",
      valid_at: record.t_start, created_at: record.t_start });
  }

  let checked = 0;
  ctx.db.db.function("count_evidence", value => { checked++; return value; });
  ctx.db.db.exec(`CREATE TEMP VIEW facts AS
    SELECT id, thread_id, count_evidence(evidence) AS evidence FROM main.facts`);
  const { where, args } = summaryMatches("threads", ["amber"]);
  expect(ctx.db.db.prepare(`SELECT id FROM threads WHERE ${where[0]}`).pluck().all(...args)).toEqual(["t"]);
  expect(checked).toBe(1);
});

test("indexed summary search keeps two-Han endings, literal substrings, cross-field AND and live open facts", async () => {
  const store = new DistillStore(ctx.db);
  store.upsertProject({ id: "p", name: "基线预算", confirmed: 1, keys: { repos: [], hosts: [], chats: [] } });
  store.upsertThread({ id: "t", project_id: "p", title: "代号kilo", brief: "复核预算", status: "active" });
  const evidence = fixture({ source: "manual.note" });
  expect(ctx.db.ingest([evidence]).accepted).toBe(1);
  store.writeFact({ id: "f", thread_id: "t", kind: "open", text: "试航审批", evidence: [evidence.id], origin: "user",
    valid_at: new Date().toISOString(), created_at: new Date().toISOString() });
  for (const q of ["预算", "算", "复核预", "ILO 审批", "试航 kilo 预算"]) expect((await read("search", { q })).page.threads.map((t: any) => t.id)).toEqual(["t"]);
  expect((await read("search", { q: "算" })).page.projects.map((p: any) => p.id)).toEqual(["p"]);
  ctx.db.db.prepare("UPDATE facts SET invalid_at=? WHERE id='f'").run(new Date().toISOString());
  expect((await read("search", { q: "审批" })).page.threads).toEqual([]);
  store.upsertThread({ id: "t", title: "替代安排", brief: "撰写说明", status: "active" });
  expect((await read("search", { q: "预算" })).page.threads).toEqual([]);
  ctx.db.db.exec("DELETE FROM projects WHERE id='p'");
  expect((await read("search", { q: "预算" })).page.projects).toEqual([]);
});

test("opening an existing encrypted v19 catalog backfills once and keeps late records after the highest rowid is deleted", async () => {
  const old = fixture({ source: "manual.note", body: "试航旧档" }), high = fixture({ source: "manual.note" });
  expect(ctx.db.ingest([old, high]).accepted).toBe(2);
  const s = new DistillStore(ctx.db);
  s.upsertThread({ id: "legacy", title: "历史预算", status: "active" });
  s.setState("enabled_ms", Date.parse(old.t_start) - 1);
  // Undo only these additive projections to exercise their actual upgrade and replay on a real encrypted file.
  const triggers = ctx.db.db.prepare<[], {name:string}>("SELECT name FROM sqlite_master WHERE type='trigger' AND (name GLOB 'summary_*' OR name GLOB 'record_ingest_*')").all();
  for (const { name } of triggers) ctx.db.db.exec(`DROP TRIGGER "${name}"`);
  ctx.db.db.exec("DROP TABLE summary_terms; DROP TABLE summary_fts; DROP TABLE summary_documents; DROP TABLE record_ingest_seq");
  ctx.db.close(); ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
  expect((await read("search", { q: "预算" })).page.threads[0].id).toBe("legacy");
  expect((await read("get", { id: old.id, version_id: old.id })).page.item.content_hash).toHaveLength(64);
  const store = new DistillStore(ctx.db), now = Date.parse(old.t_start) + 10 * 86400000;
  let batch = store.persistFrames(0, now);
  expect(batch.frames.flatMap(f => f.record_ids)).toContain(high.id);
  const water = store.getState<number>("last_ingest_seq")!;
  ctx.db.deleteMany([high.id]);
  const late = fixture({ source: "manual.note", t_start: old.t_start });
  ctx.db.ingest([late]);
  expect(ctx.db.db.prepare<[string],{seq:number}>("SELECT seq FROM record_ingest_seq WHERE record_id=?").get(late.id)!.seq).toBeGreaterThan(water);
  batch = store.persistFrames(batch.cursor_ms, now);
  expect(batch.frames.flatMap(f => f.record_ids)).toEqual([late.id]);
  expect(ctx.db.db.pragma("integrity_check", { simple: true })).toBe("ok");
});

test("source audit history uses immutable returned versions across a correction deletion without guessing", async () => {
  const root = fixture({ source: "manual.note", body: "船舱旧版" });
  const correct = fixture({ source: "manual.correction", corrects: root.id, body: "船舱新版" });
  ctx.db.ingest([root, correct]);
  await read("get", { id: root.id, level: "detail", version_id: correct.id });
  const history = () => new Projection(ctx.db, Date.now()).recordAgentReads(root.id, {}).reads;
  expect(history()).toHaveLength(1);
  ctx.db.deleteMany([correct.id]);
  expect(history()).toHaveLength(0);
  await read("get", { id: root.id, level: "detail", version_id: root.id });
  expect(history()).toHaveLength(1);
});

test("search-index CLI checks and rebuilds both projections on an encrypted database", async () => {
  const record = fixture({ source: "manual.note", body: "测试舱门" });
  ctx.db.ingest([record]);
  new DistillStore(ctx.db).upsertThread({ id: "t", title: "复核预算", status: "active" });
  ctx.db.db.exec("DELETE FROM records_fts; DELETE FROM summary_documents");
  ctx.db.close();
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const run = (action: string) => spawnSync(process.execPath, [cli, "search-index", action], {
    env: { ...process.env, RA_DATA_DIR: ctx.dir, RA_DB_KEY: ctx.config.dbKey }, encoding: "utf8", timeout: 15_000,
  });
  expect(run("check").status).toBe(1);
  const repaired = run("rebuild");
  expect(repaired.status, repaired.stderr).toBe(0);
  expect(JSON.parse(repaired.stdout).status).toBe("ok");
  expect(run("check").status).toBe(0);
  ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
  expect((await read("search", { q: "舱门" })).page.records[0].id).toBe(hitId(record.id));
  expect((await read("search", { q: "预算" })).page.threads[0].id).toBe("t");
});

test("an encrypted legacy upgrade preserves the slice checkpoint when its highest row has been deleted", () => {
  const store = new DistillStore(ctx.db);
  const history = ["2026-01-01", "2026-11-08", "2026-11-09"].map(date => fixture({
    source: "manual.note", t_start: date + "T12:00:00Z",
  }));
  expect(ctx.db.ingest(history).accepted).toBe(3);
  const oldHigh = ctx.db.db.prepare<[], { n: number }>("SELECT max(rowid) AS n FROM records").get()!.n;
  store.setState("last_rowid", oldHigh);
  store.setState("enabled_ms", Date.parse("2026-11-01T00:00Z"));
  store.setState("cursor_ms", Date.parse(history[2]!.t_start));
  expect(ctx.db.delete(history[2]!.id)).toBe(true);
  ctx.db.db.exec("DROP TRIGGER record_ingest_insert; DROP TRIGGER record_ingest_delete; DROP TABLE record_ingest_seq");
  ctx.db.close(); ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
  const upgraded = new DistillStore(ctx.db), now = Date.parse("2026-11-20T12:00Z");
  expect(upgraded.getState("last_ingest_seq")).toBe(oldHigh - 1);
  expect(sliceStep(ctx.db, false, now).frames).toBe(0);
  expect(upgraded.day("2026-01-01")).toBeNull();
  const late = fixture({ source: "manual.note", t_start: history[0]!.t_start });
  expect(ctx.db.ingest([late]).accepted).toBe(1);
  expect(sliceStep(ctx.db, false, now).frames).toBe(1);
  expect(upgraded.frames().flatMap(f => f.record_ids)).toEqual([late.id]);
  ctx.db.close(); ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
  expect(new DistillStore(ctx.db).getState("last_ingest_seq")).toBe(oldHigh);
  expect(sliceStep(ctx.db, false, now).frames).toBe(0);
});

test("repairing an existing catalog cannot skip a late arrival below the old rowid checkpoint", () => {
  const store = new DistillStore(ctx.db), time = "2026-02-10T12:00:00Z";
  const old = fixture({ source: "manual.note", t_start: time });
  expect(ctx.db.ingest([old]).accepted).toBe(1);
  store.setState("last_rowid", 5);
  store.setState("correction_ingest_seq", 1);
  store.setState("enabled_ms", Date.parse(time) - 1);
  store.setState("cursor_ms", Date.parse(time));
  const late = fixture({ source: "manual.note", t_start: time });
  expect(ctx.db.ingest([late]).accepted).toBe(1);
  ctx.db.close(); ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
  const repaired = new DistillStore(ctx.db);
  expect(repaired.getState("last_ingest_seq")).toBe(1);
  expect(sliceStep(ctx.db, false, Date.parse(time) + 7 * 86400000).frames).toBe(1);
  expect(repaired.frames().flatMap(f => f.record_ids)).toEqual([late.id]);
});

test("an unsettled activity survives a restart and three days of sleep after its ingest cursor advanced", () => {
  const store = new DistillStore(ctx.db);
  const at = Date.parse("2026-03-12T12:00:00Z");
  const old = fixture({ source: "manual.note", t_start: new Date(at).toISOString() });
  store.setState("enabled_ms", at - 86400000);
  ctx.db.ingest([old]);
  store.setState("cursor_ms", at - 1000);
  expect(sliceStep(ctx.db, false, at + 1000).frames).toBe(0);
  ctx.db.close(); ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
  expect(sliceStep(ctx.db, false, at + 3 * 86400000).frames).toBe(1);
  expect(new DistillStore(ctx.db).frames().flatMap(frame => frame.record_ids)).toEqual([old.id]);
});

test("a large closed import advances its cursor without spreading every timestamp onto the stack", () => {
  const example = fixture({ source: "manual.note" }), total = 140_000;
  const rows = Array.from({ length: total }, (_, i) => ({ ...example, id: String(i).padStart(26, "0") }));
  const sliced = sliceFrames(rows, 0, Date.parse(example.t_start) + 86400000);
  expect(sliced.cursor_ms).toBe(Date.parse(example.t_start));
  expect(sliced.frames[0]!.record_ids).toHaveLength(total);
});

test("many short fields in a legacy detail object cannot overflow one MCP response", async () => {
  const detail = Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [`field_${i}`, "synthetic"]));
  new DistillStore(ctx.db).upsertThread({ id: "synthetic", status: "active", title: "旧格式事项", detail });
  const { page } = await read("get", { id: "synthetic", level: "detail" });
  expect(page).toMatchObject({ truncated: true, item: { id: "synthetic", title: "旧格式事项" } });
});

test("branching corrections resolve the newest version, keep old pins and withdraw inherited private text", async () => {
  const root = fixture({ source: "manual.note", title: "Synthetic root", body: "Launch evidence from the root" });
  const time = (minutes: number) => new Date(Date.parse(root.t_start) + minutes * 60_000).toISOString();
  const revision = (corrects: string, n: number, body: string, sensitivity: "normal" | "private" = "normal") =>
    fixture({ source: "manual.correction", corrects, t_start: time(n), title: body, body, sensitivity });
  const first = revision(root.id, 1, "Launch evidence from the earlier branch");
  const sibling = revision(root.id, 2, "Launch evidence from the newer sibling");
  const nested = revision(first.id, 3, "Launch evidence from the newest branch");
  expect(ctx.db.ingest([root, first, sibling, nested]).accepted).toBe(4);
  for (const id of [root.id, first.id, sibling.id, nested.id]) {
    expect((await read("get", { id, level: "detail" })).page.item).toMatchObject({
      record_id: root.id, version_id: nested.id, body: nested.body,
    });
  }
  const get = (id: string, version_id: string) => read("get", { id, version_id, level: "detail" });
  expect((await get(sibling.id, first.id)).page.item.body).toBe(first.body);
  const projection = () => new Projection(ctx.db, Date.now());
  expect(projection().recordQuote(first.id, { version_id: sibling.id, start: 0, end: 6 }))
    .toMatchObject({ record_id: root.id, version_id: sibling.id, text: "Launch" });

  await read("search", { q: "Launch", source: "manual.correction" });
  const search = new AgentReads(ctx.db).audit(new URLSearchParams()).reads.find(r => r.kind === "search");
  expect(search?.result_versions).toEqual([first, sibling, nested].map(version => ({
    result_id: root.id, version_id: version.id,
    content_hash: createHash("sha256").update(JSON.stringify([version.title, version.body])).digest("hex"),
  })).sort((a, b) => a.version_id.localeCompare(b.version_id)));

  const start = Date.parse(root.t_start) - 1000, end = Date.parse(time(120));
  const store = new DistillStore(ctx.db);
  const frame = { id: "synthetic-frame", key: "note", record_ids: [root.id], t_start_ms: start,
    t_end_ms: start + 1000, chars: root.body.length, private: 0, status: "new" as const };
  store.createFrame(frame);
  store.upsertThread({ id: "synthetic-correction-thread", status: "active", title: "Synthetic launch" });
  store.assign(frame.id, "synthetic-correction-thread", "user", 1);
  const view = () => frameView(store, frame, { maxRecords: 10, excerpt: () => 1000 });
  expect(view().records[0]).toMatchObject({ id: nested.id, excerpt: nested.body });
  expect(JSON.stringify(dayDrafts(ctx.db, start, end, { covered: new Set() }))).toContain(nested.body);

  const hidden = revision(nested.id, 4, "Synthetic private ancestor", "private");
  const inherited = revision(hidden.id, 5, "Synthetic private descendant");
  expect(ctx.db.ingest([hidden, inherited]).accepted).toBe(2);
  expect((await read("get", { id: first.id, level: "detail" })).page).toEqual({ kind: "private_record" });
  expect((await get(sibling.id, root.id)).page).toEqual({ kind: "private_record" });
  expect((await read("search", { q: "Launch", source: "manual.note" })).page.records).toEqual([]);
  expect(projection().read("records.get", { ids: [root.id, inherited.id], include_corrections: true }, 100_000, false))
    .toMatchObject({ records: [{ id: root.id, redacted_private: true }, { id: inherited.id, redacted_private: true }] });
  expect(() => projection().recordQuote(root.id, { version_id: sibling.id, start: 0, end: 6 })).toThrow("记录不存在");
  expect(view()).toMatchObject({ private: true });
  expect((await read("get", { id: "synthetic-correction-thread", level: "evidence" })).page.item.records).toEqual([]);
  expect(dayDrafts(ctx.db, start, end, { covered: new Set() })).toEqual([]);
  expect(ctx.db.deleteMany([first.id])).toBe(4);
  expect(ctx.db.get(root.id)?.corrections.map(r => r.id)).toEqual([sibling.id]);
  expect((await read("get", { id: root.id, level: "detail" })).page.item)
    .toMatchObject({ version_id: sibling.id, sensitivity: "normal", body: sibling.body });
});

test("search appends labeled partial results only below three strict hits and audits returned versions", async () => {
  const { partial } = searchExamples;
  const note = (body: string, minute: number, fields: Partial<ReturnType<typeof fixture>> = {}) => fixture({
    title: "展馆排练", source: "manual.note", body, t_start: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), ...fields,
  });
  const weak = note(partial.weak, 0);
  const hidden = note(partial.weak, 2, { sensitivity: "private" });
  const strong = note(partial.strong, 1);
  const generic = Array.from({ length: 20 }, (_, i) => note(partial.generic, i + 2));
  const perfect = Array.from({ length: 3 }, (_, i) => note(partial.query, i + 30));
  expect(ctx.db.ingest([weak, hidden, strong, ...generic, ...perfect]).accepted).toBe(26);
  const filters = { q: partial.query, from: weak.t_start, source: weak.source, device: weak.device, limit: "1" };
  const until = (i: number) => note("", 29 + i).t_start;
  for (let count = 0; count <= 3; count++) {
    const args = { ...filters, to: until(count) };
    const { page } = await read("search", args);
    expect(page.records.map((record: any) => record.id)).toEqual(count ? [hitId(perfect[count - 1]!.id)] : []);
    if (count < 3) {
      expect(page.approximate_records.map((record: any) => record.id)).toEqual([hitId(strong.id), hitId(weak.id)]);
      expect(page.approximate_records[1]).toEqual({
        id: hitId(weak.id), title: weak.title, source: weak.source, t_start: weak.t_start, snippet: partial.weak,
        match_mode: "partial_terms", matched_terms: partial.matched_terms, missing_terms: partial.missing_terms,
      });
      expect(page.hint).toContain("verify the original with get");
      expect(page.approximate_records[1].snippet).toBe(partial.weak);
    } else expect(page).not.toHaveProperty("approximate_records");
    if (count > 1) {
      const next = (await read("search", { ...args, cursor: page.next_cursor })).page;
      expect(next.records.map((record: any) => record.id)).toEqual([hitId(perfect[count - 2]!.id)]);
      expect(next).not.toHaveProperty("approximate_records");
    } else expect(page.next_cursor).toBeNull();
  }
  const audits = new AgentReads(ctx.db).audit(new URLSearchParams({ limit: "100" })).reads;
  const search = audits.find((row: any) => row.args.approximate_result_ids && row.result_ids.length === 3)!;
  expect(search).toMatchObject({ args: { approximate_result_ids: [strong.id, weak.id], record_result_count: 1 },
    result_ids: [perfect[1]!.id, strong.id, weak.id] });
  expect(search.result_versions?.map((row: any) => row.version_id).sort()).toEqual([perfect[1]!.id, strong.id, weak.id].sort());
  const narrow = (await read("search", { ...filters, q: "星舟 失踪词 星舟", to: until(0) })).page;
  expect(narrow).not.toHaveProperty("approximate_records");
  expect(narrow.notice).toContain("This search returned no matches");
  const noKeywords = (await read("search", { ...filters, q: "", to: until(0) })).page;
  expect(noKeywords).not.toHaveProperty("approximate_records");
});

test("bounded approximate lookups reach an older form behind unrelated notes and retain newer hits for dense terms", () => {
  const note = (body: string, offset: number) => fixture({
    title: "登记", source: "manual.note", body, t_start: new Date(Date.UTC(2026, 0, 19, 9, 0, offset)).toISOString(),
  });
  const older = note("苍山书院，离馆表交至传达室。", 0);
  // The newest by event time is an early insert. A capped posting list
  // ordered by rowid may not contain it, but the recent sample does.
  const newer = note("石竹工坊，冷库卡只能去前台取。", 500);
  const rows = [older, newer, ...Array.from({ length: 160 }, (_, i) => note("石竹工坊，冷库已巡查。", i + 1))];
  expect(ctx.db.ingest(rows).accepted).toBe(rows.length);
  const find = (q: string) => selectApproximateRecordMatches(ctx.db, new URLSearchParams({ q }), {}, []).map(r => r.id);
  let time = 0;
  const timer = spyOn(performance, "now").mockImplementation(() => time++);
  try {
    expect(find("苍山书院 离馆登记表")).toEqual([older.id]);
    timer.mockReturnValue(time);
    expect(find("石竹工坊 冷库登记卡")).toEqual([newer.id]);
  } finally { timer.mockRestore(); }
});

test("an abbreviated form needs a second exact subject, word boundaries and the same scoped passage", async () => {
  const at = "2026-02-12T08:00:00Z";
  const note = (body: string, extra: Partial<ReturnType<typeof fixture>> = {}) => fixture({
    title:"展馆笔记", t_start:at, body, source:"manual.note", ...extra,
  });
  const valid = note("雪松书屋，发货单放进信封再寄出。");
  const title = note("发货单留一份在柜台。", { title:"雪松书屋" });
  const shielded = note("雪松书屋 发货清单，仅自己可见。", { sensitivity:"private" });
  const otherDay = note("雪松书屋 发货清单 已送达。", { t_start:"2026-02-13T00:00:00Z" });
  const records = [valid, title, shielded, otherDay,
    note("云峰陶坊，发货清单已签收。"),
    note("雪松书屋，发货单价结算时再算。"), note("雪松书屋，发货单独打包。"),
    note("雪松书屋的书已卖完。\n竹林茶园的发货单在抽屉。"),
    note("风铃花房的发货单放在桌上。"), note("雪松书屋，发货单放在门口。", { source:"manual.agent" })];
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  const params = { source:valid.source, from:at, to:at, device:valid.device, limit:"1" };
  for (const q of ["雪松书屋 发货清单", "发货清单 雪松书屋"]) {
    const { page } = await read("search", { ...params, q });
    expect(page.records).toEqual([]);
    expect(page.next_cursor).toBeNull();
    expect(page.approximate_records.map((row: any) => row.id).sort()).toEqual([valid, title].map(row => hitId(row.id)).sort());
    for (const hit of page.approximate_records) {
      expect(hit).toMatchObject({ match_mode:"near_text", matched_terms:["雪松书屋"], missing_terms:["发货清单"] });
      expect(hit.snippet).toContain("发货单");
      expect((await read("get", { id:hit.id, level:"detail" })).page.item.body).toContain("发货单");
    }
  }
  const exact = (await read("search", { q:"雪松书屋 发货清单", source:valid.source })).page;
  expect(exact.records.map((row:any) => row.id)).toEqual([hitId(otherDay.id)]);
  expect(exact).not.toHaveProperty("approximate_records");
  for (const q of ["发货清单", "雪松书屋 发货退款单", "雪松书屋 发货未发单", "雪松书屋 发货周表"]) {
    expect((await read("search", { ...params, q })).page).not.toHaveProperty("approximate_records");
  }
});

test("a verb ending next to a short form can straddle a word break without dropping the subject or the noun ending", async () => {
  const note = (body: string) => fixture({ title:"场馆手记", source:"manual.note", body });
  const cases = [
    ["配货清单", "保管好配货单。", "核对好配货单价。"],
    ["配餐兑换券", "请准备好配餐券。", "请准备好配餐菜单。"],
    ["进场通行证", "记得带上进场证。", "记得带上进场证明。"],
    ["取件验证码", "取件码放哪儿了？", "按顺序取件码放整齐。"],
    ["领餐验证码", "领餐码放群里了吗？", "领餐码放成两排。"],
    ["托运清单", "托运单今天带来了吗？", "托运单位已经确定。"],
    ["交接安排表", "交接表我们今天要用。", "交接表示同意。"],
  ] as const;
  for (const [term, sentence, distractor] of cases) {
    const target = note("冷杉营地，" + sentence);
    const others = [note("冷杉营地，" + distractor), note("冷杉营地已关门。另一处，" + sentence)];
    expect(ctx.db.ingest([target, ...others]).accepted).toBe(3);
    const { page } = await read("search", { q:"冷杉营地 " + term, source:"manual.note" });
    expect(page.records).toEqual([]);
    expect(page.approximate_records?.map((row: any) => row.id)).toEqual([hitId(target.id)]);
  }
});

test("a fragment ending inside a longer word or acting as a verb is not a document", async () => {
  const examples = [
    ["申领申请单", "申领单人票须排队。"],
    ["用户登记卡", "用户卡在登记页面。"],
    ["厂区出入证", "厂区证件统一保管。"],
    ["报名登记表", "报名表示同意。"],
  ];
  const records = examples.map(([, text]) =>
    fixture({ title:"场馆手记", source:"manual.note", body:"冷杉营地，" + text }));
  expect(ctx.db.ingest(records).accepted).toBe(records.length);
  for (const [name] of examples) {
    const { page } = await read("search", { q:"冷杉营地 " + name });
    expect(page.records).toEqual([]);
    expect(page).not.toHaveProperty("approximate_records");
  }
});

for (const example of searchExamples.near) {
  test(`search finds ${example.name} without widening time, source, device, or protected characters`, async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const common = { title: "展馆测试", source: "manual.note", t_start: at, device: "mac" };
    const valid = example.windows.map(window => fixture({ ...common, body: "引文：" + window + "。" }));
    const outside = [
      fixture({ ...common, body: example.query, t_start: "2026-01-02T00:00:00.000Z" }),
      fixture({ ...common, body: example.query, device: "other" }),
      fixture({ ...common, body: example.query, source: "mac.audio" }),
    ];
    const distractors = example.rejected.map(body => fixture({ ...common, body }));
    const records = [...valid, ...outside, ...distractors];
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    const { page } = await read("search", { q: example.query, from: at, to: at, source: common.source, device: common.device });
    expect(page.records).toEqual([]);
    expect(page.next_cursor).toBeNull();
    expect(page.approximate_records.map((row: any) => row.id).sort()).toEqual(valid.map(row => hitId(row.id)).sort());
    for (const hit of page.approximate_records) {
      expect(hit).toMatchObject({ match_mode: "near_text", matched_terms: [], missing_terms: [example.query] });
      const window = example.windows.find(text => hit.snippet.includes(text));
      expect(window).toBeDefined();
      const pinned = (await read("get", { id: hit.id, level: "detail" })).page;
      expect(pinned.item.body).toContain(window);
    }
  });
}

test("search snippets explain title-only and joined Chinese/Latin keyword hits", async () => {
  const { titleOnly, mixed } = searchExamples;
  const records = [titleOnly, mixed].map(({ title, body }) => fixture({ title, body }));
  expect(ctx.db.ingest(records).accepted).toBe(2);
  const title = (await read("search", { q: titleOnly.query })).page;
  expect(title.records[0].snippet).toBe(`Title match: ${titleOnly.title}\n${titleOnly.body}`);
  const joined = (await read("search", { q: mixed.query })).page;
  expect(joined.records[0].snippet).toBe(mixed.body);
});
