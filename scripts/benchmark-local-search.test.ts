import { afterEach, beforeEach, expect, test } from "bun:test";
import { markDistillExclusions } from "../hub/src/distill/segment-exclusion.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import { fixture, setup, weChatMessage } from "../hub/test/helpers.ts";
import { shorterSearchTerms } from "../packages/record/search-snippet.ts";
import { localCandidates, stillCurrent } from "./local-search-candidates.ts";
import { evaluate } from "./benchmark-local-search.ts";
import { measureReading, openFirst } from "./benchmark-reading-context.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());
const at = (s: number) => new Date(Date.parse("2026-05-26T09:00:00Z") + s * 1000).toISOString();
const scope = { source: "mac.audio", from: at(-1), to: at(600), time_zone: "UTC" };
const request = {
  scope, question: "石瓷陈列架的工期定了多久？",
  queries: [{ keywords: "石瓷陈列架 工期", from: null, to: null, source: null }], initial: [],
};
function line(text: string, second: number) {
  return fixture({ source: scope.source, t_start: at(second), t_end: at(second + 2), kind: "span",
    title: "合成谈话", body: `[${at(second).slice(11, 19)}] 我：${text}`, capture: { method: "asr" } });
}
const opening = "接着说石瓷陈列架。", answer = "这批工期定为五周。";
const pairs = () => localCandidates(ctx.db, request).results.compound;

test("current lines keep root, revision, speaker and clock, even when the fix was made later", () => {
  const a = line(opening, 0), b = line("这批工期定为八周。", 12);
  const edit = fixture({ source: "manual.correction", corrects: b.id, t_start: at(900), body: line(answer, 12).body });
  expect(ctx.db.ingest([a, b, edit]).accepted).toBe(3);
  const [pair] = pairs();
  expect(pair.mode).toBe("split");
  expect(pair.passages).toMatchObject([
    { record_id: a.id, version_id: a.id, lines: [{ line_index: 0, quote: a.body }] },
    { record_id: b.id, version_id: edit.id, lines: [{ line_index: 0, quote: edit.body }] },
  ]);
  expect(stillCurrent(ctx.db, scope, pair)).toBeTrue();
  expect(stillCurrent(ctx.db, scope, { ...pair, passages: [{ ...pair.passages[0], lines: [] }] })).toBeFalse();
  expect(ctx.db.ingest([fixture({ source: "manual.correction", corrects: b.id, t_start: at(901),
    sensitivity: "private", body: edit.body })]).accepted).toBe(1);
  expect(stillCurrent(ctx.db, scope, pair)).toBeFalse();
  expect(pairs()).toEqual([]);
});

for (const action of ["delete", "withdraw", "revise"]) test("invalidate the entire pair on " + action, () => {
  const a = line(opening, 0), b = line(answer, 12);
  expect(ctx.db.ingest([a, b]).accepted).toBe(2);
  const [pair] = pairs();
  expect(stillCurrent(ctx.db, scope, pair)).toBeTrue();
  if (action === "delete") expect(ctx.db.delete(b.id)).toBeTrue();
  if (action === "withdraw") expect(markDistillExclusions(new DistillStore(ctx.db), new Set([b.id]), Date.parse(at(100)))).toBe(1);
  if (action === "revise") expect(ctx.db.ingest([fixture({ source: "manual.correction", corrects: b.id,
    body: line("先谈别的事。", 12).body, t_start: at(100) })]).accepted).toBe(1);
  expect(stillCurrent(ctx.db, scope, pair)).toBeFalse();
  expect(pairs()).toEqual([]);
});

test("date intersection and source apply to each quote, unsupported scopes fail closed", () => {
  expect(ctx.db.ingest([line(opening, 0), line(answer, 12)]).accepted).toBe(2);
  const input = (extra: object) => localCandidates(ctx.db, { ...request, scope: { ...scope, ...extra } });
  expect(input({ to: at(11) }).results.compound).toEqual([]);
  expect(input({ source: "windows.audio" }).results.compound).toEqual([]);
  expect(localCandidates(ctx.db, { ...request, queries: [{ ...request.queries[0], from: "2026-05-27" }] }).lookups).toBe(0);
  for (const extra of [{ marked_only: true }, { cwd: "/synthetic/other" }, { to: at(90_000) }])
    expect(() => input(extra)).toThrow();
});

test("a hidden intervening turn cannot be skipped for a later match", () => {
  const hidden = { ...line("这批信息已失效。", 6), sensitivity: "private" as const };
  expect(ctx.db.ingest([line(opening, 0), hidden, line(answer, 12)]).accepted).toBe(3);
  const report = localCandidates(ctx.db, request);
  expect(report.results.compound).toEqual([]);
  expect(JSON.stringify(report)).not.toContain(hidden.body);
});

test("the spoken timestamp and the effective version both stay in scope", () => {
  const b = { ...line(answer, 14), t_start: at(12) };
  expect(ctx.db.ingest([line(opening, 0), b]).accepted).toBe(2);
  expect(localCandidates(ctx.db, { ...request, scope: { ...scope, to: at(13) } }).results.compound).toEqual([]);
});

test("a supplement cannot evict another hit or squeeze a pair into a single remaining slot", () => {
  const originals = [120, 160, 200].map(second => line("外墙使用耐水底漆。", second));
  expect(ctx.db.ingest([line(opening, 0), line(answer, 10), ...originals]).accepted).toBe(5);
  const initial = originals.map(r => ({ record_id: r.id, version_id: r.id }));
  const full = localCandidates(ctx.db, { ...request, initial }).results;
  expect(full.compound).toEqual(full.first);
  const room = localCandidates(ctx.db, { ...request, initial: initial.slice(0, 2) }).results.compound;
  expect(room.map(g => g.passages.length)).toEqual([2, 1, 1]);
});

test("a newer unambiguous pair is not inferred from a matching title, a note, or the wrong clock", () => {
  const left = { ...line("讨论东墙。", 1), title: opening };
  expect(ctx.db.ingest([left, line(answer, 9), line(opening, 100), line(answer, 147)]).accepted).toBe(4);
  expect(pairs()).toEqual([]);
  const notes = [opening, answer].map((body, i) => fixture({ source: "manual.note", body, t_start: at(200 + i) }));
  expect(ctx.db.ingest(notes).accepted).toBe(2);
  expect(localCandidates(ctx.db, { ...request, scope: { ...scope, source: "manual.note" } }).results.compound).toEqual([]);
});

test("do not discard an entire question-and-answer record because its first turn asks a question", () => {
  const a = { ...line("石瓷陈列架的工期定了多久？", 0), t_end: at(10) };
  a.body += "\n" + line(answer, 6).body;
  expect(ctx.db.ingest([a]).accepted).toBe(1);
  const result = localCandidates(ctx.db, { ...request, initial: [{ record_id: a.id, version_id: a.id }] });
  expect(result.results.compound[0]?.passages[0]?.lines.map(l => l.quote)).toEqual(a.body.split("\n"));
});

test("a repeated subject alone cannot supply the missing secondary term", () => {
  const a = line("记录石瓷陈列架的若干事项。", 0), b = line("这批陈列架的脚垫改用软木。", 8);
  expect(ctx.db.ingest([a, b]).accepted).toBe(2);
  expect(pairs()).toEqual([]);
});

for (const [name, lines] of [
  ["two unpunctuated requests", [opening, "这批工期帮忙查一下", "这批工期请再核实一下"]],
  ["a request without punctuation", [opening, "这批工期请再核实一下"]],
  ["a bare field name", [opening, "这批的工期"]],
  ["a retraction in the next turn", [opening, answer, "刚才的安排取消，先不做。"]],
  ["different written order numbers", ["先说石瓷陈列架，订单三十五号。", "这批订单三十六号的工期是三周。"]],
  ["different lettered orders", ["石瓷陈列架是订单甲。", "这笔订单乙的工期是三周。"]],
  ["another decision", ["石瓷陈列架的工期是五周。", "这批颜色改成红色。"]],
  ["a new topic", [opening, "这个是另一批的工期，六周。"]],
  ["a provisional amount", [opening, "这个工期初步考虑五周。"]],
  ["another participant", [opening, "另一个人的工期是三周。"]],
] as const) test("do not join " + name, () => {
  expect(ctx.db.ingest(lines.map((s, i) => line(s, i * 10))).accepted).toBe(lines.length);
  expect(pairs()).toEqual([]);
});

test("keep material negation verbatim and never join a protected compound from pieces", () => {
  const no = line("这批工期不变，仍是五周。", 15);
  expect(ctx.db.ingest([line(opening, 0), no]).accepted).toBe(2);
  expect(pairs()[0].passages[1].lines[0].quote).toBe(no.body);
  expect(localCandidates(ctx.db, { ...request, queries: [{ ...request.queries[0], keywords: "石瓷陈列架 不变工期" }] })
    .results.overlap).toEqual([]);
});

test("frozen development examples score whole pairs, questions and drafts independently", async () => {
  const run = await evaluate("development");
  expect(run).toMatchObject({ questions: 20, answerable: 10, absent: 10, outOfScope: 0 });
  expect(run.arms.first.hit).toBeLessThan(run.arms.adjacent.hit);
  expect(run.arms.compound.drafts).toBeLessThan(run.arms.first.drafts);
  expect(run.arms.compound.badPairs).toBe(0);
  expect(run.arms.compound.losses).toEqual([]);
  expect(run.arms.compound.byKind.echo.nonempty).toBe(0);
});

test("opening one hit keeps only eligible current versions from the same device and room", () => {
  const chat = (body: string, seconds: number, room = "露台排练", device = "mac") =>
    weChatMessage({ body, at: at(seconds), chat: room, device });
  const focus = chat("空心竹的事情。", 1), before = chat("从南门进。", 2);
  const fix = fixture({ source: "manual.correction", corrects: before.id, t_start: at(10), body: "改走西门。" });
  const secret = { ...chat("私下试镜。", 3), sensitivity: "private" as const };
  const deleted = chat("带拍板。", 4), excluded = chat("不参与整理。", 5);
  const all = [focus, before, fix, secret, deleted, excluded, chat("另一个群。", 6, "山谷排练"),
    chat("另一台电脑。", 7, "露台排练", "other"), chat("超出日期。", 601)];
  expect(ctx.db.ingest(all).accepted).toBe(all.length);
  expect(ctx.db.delete(deleted.id)).toBeTrue();
  expect(markDistillExclusions(new DistillStore(ctx.db), new Set([excluded.id]), Date.parse(at(60)))).toBe(1);
  const opened = openFirst(ctx.db, { ...scope, source: focus.source }, "空心竹");
  expect(opened.context.map(r => [r.record_id, r.version_id, r.body]))
    .toEqual([[focus.id, focus.id, focus.body], [before.id, fix.id, fix.body]]);
});

test("a bounded audio window cannot grow by dropping ineligible records", () => {
  const rows = Array.from({ length: 22 }, (_, i) => line(i === 9 ? "白鸟灯会。" : `谈话第${i}句。`, i * 5));
  rows[8].sensitivity = "private";
  expect(ctx.db.ingest(rows).accepted).toBe(rows.length);
  const { context } = openFirst(ctx.db, scope, "白鸟灯会");
  expect(context.map(r => r.record_id)).toEqual(rows.slice(1, 18).filter(r => r !== rows[8]).map(r => r.id));
});

test("a second keyword can recover a later correction without joining separate conversations", () => {
  const rows = [line("这次露营两顿饭都自己做。", 0), line("保险点买三罐。", 8),
    line("先等等，看看还有多少。", 16), line("还有两罐没拆封。", 726), line("再买一罐扁气罐就够了。", 744)];
  expect(ctx.db.ingest(rows).accepted).toBe(rows.length);
  const day = { ...scope, to: at(900) }, query = "露营 气罐";
  expect(openFirst(ctx.db, day, query).empty).toBeTrue();
  const options = shorterSearchTerms(query);
  expect(options).toEqual(["露营", "气罐"]);
  const visible = (term: string) => openFirst(ctx.db, day, term).context.map(row => row.record_id);
  expect(visible(options[0])).toEqual(rows.slice(0, 3).map(row => row.id));
  expect(visible(options[1])).toEqual(rows.slice(3).map(row => row.id));
});

test("the independently frozen dense cases measure incomplete answers and distractors separately", async () => {
  const run = await evaluate("dense");
  expect(run).toMatchObject({ questions: 32, ingested: 151, answerable: 16, absent: 16, outOfScope: 0 });
  const [full, term, retry] = measureReading();
  expect(full.questions).toBe(run.questions);
  expect(full.combinedHits).toBeGreaterThan(full.listHits);
  expect(term.extraDistractors).toBeGreaterThan(term.extra / 2);
  expect(retry.combinedHits).toBeGreaterThan(full.combinedHits);
  expect(retry.unanswerableWithResults.length).toBeGreaterThan(full.unanswerableWithResults.length);
  for (const [i, row] of retry.rows.entries()) {
    if (row.retry) expect(full.rows[i].results).toEqual([]);
    expect(row.opened).toEqual((row.retry ? term : full).rows[i].opened);
  }
}, 20_000);
