import { afterEach, beforeEach, expect, test } from "bun:test";
import { HubDB } from "../src/db.ts";
import { referencedOwners } from "../src/distill/evidence-index.ts";
import { DistillStore, timelineCorrectionKey, type Fact } from "../src/distill/store.ts";
import type { ReviewDetail } from "../src/distill/day-review.ts";
import { fixture, setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>, store: DistillStore;
beforeEach(() => { ctx = setup(); store = new DistillStore(ctx.db); });
afterEach(() => ctx.cleanup());

const originalTime = "2026-11-07T12:00:00.000Z", reviewDate = "2026-11-10";
const note = (overrides: Parameters<typeof fixture>[0] = {}) => fixture({
  source: "manual.note", t_start: originalTime, ...overrides,
});
const quotes = (record_id: string) => ({ quotes: [{ record_id, text: "合成原话" }] });
function thread(id: string, detail?: unknown, project_id?: string) {
  store.upsertThread({ id, title: "合成事项", status: "active", detail, project_id, needs_regen: 0 });
}
function project(id: string, detail?: unknown) {
  store.upsertProject({ id, name: "合成项目", keys: { repos: [], hosts: [], chats: [] }, detail, needs_regen: 0 });
}
function fact(id: string, evidence: string[], fields: Partial<Fact> = {}): Fact {
  return { id, evidence, kind: "decision", text: "合成决定", origin: "llm", valid_at: originalTime, created_at: originalTime, ...fields };
}
function reopen() {
  ctx.db.close();
  ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
  store = new DistillStore(ctx.db);
}

test("已加密旧库只回填一次，旧 SQL 改写和事务回滚后仍能按证据清除", () => {
  const a = note(), b = note();
  expect(ctx.db.ingest([a, b]).accepted).toBe(2);
  const old = ctx.db.db;
  for (const { name } of old.prepare<[], { name: string }>(
    "SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'derived_refs_*'",
  ).all()) old.exec(`DROP TRIGGER ${name}`);
  old.exec("DROP TABLE derived_record_refs; DROP INDEX facts_superseded_by; DROP INDEX days_legacy_evidence;");

  thread("quote-thread", quotes(a.id));
  project("quote-project", quotes(a.id));
  store.writeFact(fact("supported", [a.id, a.id]));
  store.upsertDay({ date: reviewDate, detail: { items: [{ evidence: [{ id: a.id }] }] } });
  const correctionKey = timelineCorrectionKey(reviewDate);
  store.setState(correctionKey, { "segment:old": { record_ids: [a.id], description: "合成修订" } });

  reopen();
  const refs = (id: string) => ctx.db.db.prepare<[string], { kind: string; owner_id: string }>(
    "SELECT kind,owner_id FROM derived_record_refs WHERE record_id=? ORDER BY kind",
  ).all(id);
  expect(ctx.db.db.pragma("user_version", { simple: true })).toBe(19);
  expect(refs(a.id)).toEqual([
    { kind: "day", owner_id: reviewDate }, { kind: "fact", owner_id: "supported" },
    { kind: "project", owner_id: "quote-project" }, { kind: "thread", owner_id: "quote-thread" },
    { kind: "timeline_correction", owner_id: correctionKey },
  ]);
  ctx.db.db.exec(`CREATE TRIGGER reject_backfill BEFORE INSERT ON derived_record_refs
    BEGIN SELECT RAISE(ABORT,'索引不应再次回填'); END;`);
  reopen();
  expect(ctx.db.db.pragma("integrity_check", { simple: true })).toBe("ok");
  const sql = ctx.db.db;
  sql.exec("DROP TRIGGER reject_backfill");
  sql.prepare("UPDATE facts SET evidence=? WHERE id='supported'").run(JSON.stringify([b.id]));
  sql.prepare("UPDATE threads SET detail=? WHERE id='quote-thread'").run(JSON.stringify(quotes(b.id)));
  expect(refs(b.id)).toEqual([{ kind: "fact", owner_id: "supported" }, { kind: "thread", owner_id: "quote-thread" }]);
  expect(refs(a.id).map(row => row.kind)).toEqual(["day", "project", "timeline_correction"]);

  const plan = sql.prepare<[string, string], { detail: string }>(`
    EXPLAIN QUERY PLAN SELECT date,detail FROM days WHERE date IN (${referencedOwners})
  `).all(JSON.stringify([a.id]), "day").map(row => row.detail);
  expect(plan.some(line => /SEARCH refs USING PRIMARY KEY \(record_id=\? AND kind=\?\)/.test(line))).toBe(true);
  expect(plan.some(line => /SCAN (days|refs)/.test(line))).toBe(false);

  sql.exec("CREATE TRIGGER fail_record_delete BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT,'合成回滚'); END;");
  expect(() => ctx.db.delete(a.id)).toThrow("合成回滚");
  expect(refs(a.id)).toHaveLength(3);
  sql.exec("DROP TRIGGER fail_record_delete");
  expect(ctx.db.delete(a.id)).toBe(true);
  expect(refs(a.id)).toEqual([]);
  expect(store.project("quote-project")?.detail).toBeNull();
  expect(store.day(reviewDate)?.detail).toBeNull();
  expect(store.getState(correctionKey)).toBeNull();
  expect(store.thread("quote-thread")?.detail).toEqual(quotes(b.id));
  expect(store.fact("supported")?.evidence).toEqual([b.id]);
  expect(ctx.db.delete(b.id)).toBe(true);
  expect(store.thread("quote-thread")?.detail).toBeNull();
  expect(store.fact("supported")).toBeNull();
});

test.each(["delete", "private correction"])("跨日 %s 撤下仅依赖同批模型输入的段和概述", action => {
  const start = reviewDate + "T10:00:00.000Z", end = reviewDate + "T10:01:00.000Z";
  const source = note(), sameBatch = note({ t_start: start }), unrelated = note({ t_start: end });
  expect(ctx.db.ingest([source, sameBatch, unrelated]).accepted).toBe(3);
  const items: ReviewDetail["items"] = [sameBatch, unrelated].map((r, i) => ({
    id: `segment-${i}`, title: "合成事项", description: "合成片段", t_start: start, t_end: end,
    active_seconds: 60, sources: [r.source], evidence: [{ id: r.id, at: r.t_start, source: r.source, title: r.title }],
    apps: [], record_ids: [r.id], project_id: null,
  }));
  const summary = "合成概述引用了同批输入。";
  const detail: ReviewDetail = {
    summary, cutoff: end, items, timeline: [{ start: "10:00", end: "10:01", text: "合成事项" }],
    record_ids: [sameBatch.id, unrelated.id], omitted_record_ids: [], overview_input: "synthetic-hash", overview_checked_ms: 1,
    polished_segments: items.map((item, i) => ({
      id: item.id, anchor: item.id, start: Date.parse(start), end: Date.parse(end), record_ids: item.record_ids,
      dependencies: item.record_ids, model_dependencies: i === 0 ? [sameBatch.id, source.id] : [unrelated.id],
    })),
  };
  store.upsertDay({ date: reviewDate, detail, brief: summary, needs_regen: 0 });
  if (action === "delete") expect(ctx.db.delete(source.id)).toBe(true);
  else expect(ctx.db.ingest([note({ source: "manual.correction", corrects: source.id, sensitivity: "private" })]).accepted).toBe(1);

  const day = store.day(reviewDate)!;
  expect(day).toMatchObject({ brief: null, needs_regen: 1, detail: { summary: null, items: [items[1]] } });
  expect(day.detail.overview_input).toBeUndefined();
  expect(day.detail.overview_checked_ms).toBeUndefined();
  expect(day.detail.polished_segments).toEqual([
    { ...detail.polished_segments![0], pending: true, model_dependencies: action === "delete" ? [sameBatch.id] : [sameBatch.id, source.id] },
    detail.polished_segments![1],
  ]);
});

test("修正按事实证据、替代链和项目原话撤下派生内容，保留用户事实", () => {
  const a = note(), b = note();
  const first = note({ source: "manual.correction", corrects: a.id });
  expect(ctx.db.ingest([a, b, first]).accepted).toBe(3);
  project("quoted", quotes(first.id));
  project("fact-project");
  thread("direct", quotes(first.id), "fact-project");
  thread("dependent", quotes(b.id), "fact-project");
  store.writeFact(fact("dependent", [b.id], { thread_id: "dependent", project_id: "fact-project" }));
  store.writeFact(fact("model", [first.id], { thread_id: "direct", project_id: "fact-project" }), "dependent");
  store.writeFact(fact("user", [first.id], { origin: "user" }));
  const next = note({ source: "manual.correction", corrects: a.id, t_start: "2026-11-08T12:00:00.000Z" });
  expect(ctx.db.ingest([next]).accepted).toBe(1);
  expect(store.project("quoted")).toMatchObject({ detail: null, needs_regen: 1 });
  expect(store.thread("direct")).toMatchObject({ detail: null, needs_regen: 1 });
  expect(store.thread("dependent")).toMatchObject({ detail: null, needs_regen: 1 });
  expect(store.fact("model")?.invalid_at).toBeTruthy();
  expect(store.fact("user")?.invalid_at).toBeNull();
  expect(ctx.db.effective(a.id)?.id).toBe(next.id);
});

test("批量读取项目和事项依据保持事实排序、原记录范围和旧事实隐私筛选", () => {
  const a = note(), privateRoot = note({ sensitivity: "private" }), current = note(), activity = note(), quote = note();
  const latest = note({ source: "manual.correction", corrects: a.id });
  expect(ctx.db.ingest([a, privateRoot, current, activity, quote, latest]).accepted).toBe(6);
  project("p", { notes: [quotes(quote.id)] });
  thread("first", quotes(quote.id), "p");
  thread("second", null, "p");
  for (const [id, record_ids] of [["first", [activity.id, current.id]], ["second", [a.id]]] as const) {
    store.createFrame({ id, key: id, record_ids: [...record_ids], t_start_ms: Date.parse(originalTime), t_end_ms: Date.parse(originalTime),
      chars: 1, private: 0, status: "new" });
    store.assign(id, id, "user", 1);
  }
  const owner = { thread_id: "first", project_id: "p" };
  for (const [id, evidence] of [["old-version", a.id], ["private", privateRoot.id], ["public", latest.id]]) {
    store.writeFact(fact(id!, [evidence!], owner));
    ctx.db.db.prepare("UPDATE facts SET invalid_at=?,superseded_by='current' WHERE id=?").run(originalTime, id);
  }
  store.writeFact(fact("current", [current.id], owner));
  for (const [kind, id] of [["threads", "first"], ["projects", "p"]] as const) {
    const result = store.view(kind, id, "evidence")!;
    expect(result.facts.map((f: Fact) => f.id)).toEqual(["current", "public"]);
    expect(result.records.map((r: { id: string; relation: string }) => [r.id, r.relation])).toEqual([
      [current.id, "support"], [latest.id, "support"],
      ...(kind === "projects" ? [[a.id, "activity"]] : []), [activity.id, "activity"], [quote.id, "support"],
    ]);
  }
});
