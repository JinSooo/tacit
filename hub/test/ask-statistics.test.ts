import { afterEach, beforeEach, expect, test } from "bun:test";
import { toLocalIso, ulid } from "../../packages/record/index.ts";
import examples from "../../schema/fixtures/ask-statistics.json";
import { ask } from "../src/ask.ts";
import { recordStatistics, statisticQuery } from "../src/ask-statistics.ts";
import { setParticipantAlias } from "../src/conversation-participant-alias-write.ts";
import { QuoteMarks } from "../src/quote-marks.ts";
import { distillExclusionPrefix } from "../src/distill/segment-exclusion.ts";
import { fixture, setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => ctx.cleanup());
const now = new Date("2026-12-07T12:00:00").getTime();
const start = new Date("2026-12-06T23:58:35").getTime();

function lookup(question: string, scope?: object, language = "zh") {
  return ask(ctx.db, { question, scope, language }, {
    now: () => now, dataDir: ctx.dir, model: { async complete() { throw new Error("Statistics must stay local"); } },
  });
}

test("complete statistics bypass both evidence limits, merge overlapping spans and clip at midnight", async () => {
  const records = Array.from({ length: 31 }, (_, i) => {
    const ms = start + (i === 30 ? 95 : i * 2) * 1000;
    return fixture({ device: "phone", source: "android.audio", source_ref: "sample-" + i, kind: "span", capture: { method: "asr" },
      t_start: toLocalIso(ms), t_end: toLocalIso(ms + 30_000), body: i === 30 ? "对方 1：竹篮" : i === 0 ? "竹篮" : "纸样" });
  });
  expect(ctx.db.ingest(records).accepted).toBe(31);
  const alias = { v: 1, record_id: records[30]!.id, revision_id: records[30]!.id, line_index: 0,
    expected_alias_revision: null, alias_revision: ulid(), name: "乔小弦" };
  expect(setParticipantAlias(ctx.db, alias).status).toBe(200);
  for (const example of examples) {
    if (example.fallback) {
      if (example.history) {
        expect(recordStatistics(ctx.db, { question: example.question, language: "zh",
          history: [{ question: example.history, answer: "" }] }, now)).toBeUndefined();
      } else expect(statisticQuery(example.question, now)).toBeUndefined();
      continue;
    }
    const result = await lookup(example.question, undefined, example.language);
    if (result.status !== "answered") throw new Error(example.question + JSON.stringify(result));
    expect(result.sentences[0]!.text).toContain(example.result!);
    expect(result.evidence.map(item => item.record_id)).toEqual(
      [example.first, example.last].filter(i => i !== undefined).map(i => records[i!]!.id));
    expect(result.sentences[0]!.cites).toEqual(result.evidence.map(item => item.n));
  }
  expect(setParticipantAlias(ctx.db, { ...alias, expected_alias_revision: alias.alias_revision,
    alias_revision: ulid(), name: "" }).status).toBe(200);
  expect(await lookup("关于“乔小弦 竹篮”的录音有几条？")).toMatchObject({ status: "not_found" });
  expect(ctx.db.db.prepare("SELECT count(*) AS n FROM agent_reads WHERE tool='ask'").get()).toEqual({ n: 0 });
});

test("count only current text using original source and time, dropping private, excluded and deleted roots", async () => {
  const base = { source: "manual.note", t_start: toLocalIso(start) };
  const originals = Array.from({ length: 6 }, (_, i) => fixture({ ...base, body: "竹篮" + i }));
  const edit = (i: number, body: string, sensitivity: "private" | "normal" = "normal") =>
    fixture({ source: "manual.correction", corrects: originals[i]!.id, body, sensitivity, t_start: toLocalIso(now) });
  const current = edit(0, "修改后的陶罐");
  expect(ctx.db.ingest([...originals, current, edit(1, "竹篮", "private"),
    fixture({ ...base, sensitivity: "private" }), fixture({ ...base, source: "mac.screen" })]).accepted).toBe(10);
  ctx.db.db.prepare("INSERT INTO distill_state(k,v) VALUES (?, 'true')").run(distillExclusionPrefix + originals[2]!.id);
  ctx.db.db.prepare("DELETE FROM records WHERE id=?").run(originals[3]!.id);
  const scope = { source: "manual.note", from: toLocalIso(start), to: toLocalIso(start) };
  const all = await lookup("有几条记录？", scope);
  expect(all).toMatchObject({ status: "answered", sentences: [{ text: expect.stringContaining("共 3 条") }] });
  expect(await lookup("关于竹篮的记录有几条？", scope)).toMatchObject({ sentences: [{ text: expect.stringContaining("共 2 条") }] });
  expect(await lookup("包含“陶罐”的记录有多少条？", scope)).toMatchObject({
    sentences: [{ text: expect.stringContaining("共 1 条") }],
    evidence: [{ record_id: originals[0]!.id, version_id: current.id, source: "manual.note", t_start: toLocalIso(start) }],
  });
  expect(await lookup("今天有几条记录？", scope)).toMatchObject({ status: "not_found" });
  expect(await lookup("录音总时长", scope)).toMatchObject({ status: "not_found" });
  expect(await lookup("记录总时长", scope)).toMatchObject({ sentences: [{ text: expect.stringContaining("无法计算总时长") }] });
});

test("marked statistics count distinct roots across pages and never use unselected text", async () => {
  const originals = Array.from({ length: 22 }, (_, i) => fixture({ source: "manual.note", title: "越界标题", body: "陶罐竹篮越界" + i }));
  expect(ctx.db.ingest(originals).accepted).toBe(22);
  const marks = new QuoteMarks(ctx.db);
  for (const row of originals) marks.set({ record_id: row.id, version_id: row.id, start: 0, end: 2, marked: true });
  const first = originals[0]!;
  marks.set({ record_id: first.id, version_id: first.id, start: 2, end: 4, marked: true });
  const scope = { marked_only: true };
  const result = await lookup("有几条记录？", scope);
  expect(result).toMatchObject({ sentences: [{ text: expect.stringContaining("共 22 条") }] });
  expect(JSON.stringify(result)).not.toContain("越界");
  expect(await lookup("关于竹篮的记录有几条？", scope)).toMatchObject({ evidence: [{ quote: "竹篮", title: "" }] });
  expect(await lookup("关于越界的记录有几条？", scope)).toMatchObject({ status: "not_found" });
});

test("duration includes an authorized crossing only, clipping both Mac boundaries without exposing earlier words", async () => {
  const scope = { source: "android.audio", from: "2026-12-07T10:00:00+05:45", to: "2026-12-07T10:00:12.999+05:45" };
  const start = Date.parse(scope.from);
  const audio = (end: number) => fixture({ source: scope.source, kind: "span", capture: { method: "asr" },
    t_start: toLocalIso(start - 10_000), t_end: toLocalIso(start + end), body: "竹篮陶罐越界", title: "旧标题" });
  const crossing = audio(20_000), excluded = audio(21_000), hidden = audio(22_000), touching = audio(0);
  expect(ctx.db.ingest([crossing, excluded, hidden, touching, { ...audio(24_000), source: "mac.audio" },
    { ...audio(23_000), sensitivity: "private" }, fixture({ source: "manual.correction", corrects: hidden.id,
      t_start: toLocalIso(start), body: "竹篮", sensitivity: "private" })]).accepted).toBe(7);
  const marks = new QuoteMarks(ctx.db);
  for (const row of [crossing, excluded, touching]) {
    marks.set({ record_id: row.id, version_id: row.id, start: 0, end: 2, marked: true });
  }
  ctx.db.db.prepare("INSERT INTO distill_state(k,v) VALUES (?, 'true')").run(distillExclusionPrefix + excluded.id);
  for (const marked_only of [false, true]) {
    const filter = { ...scope, marked_only };
    for (const question of ["一共录了多久？", "关于竹篮的录音总时长？"]) {
      const result = await lookup(question, filter);
      expect(result).toMatchObject({ status: "answered",
        sentences: [{ text: "共 1 条原始记录，重叠时间只算一次，合计 13 秒。" }],
        evidence: [{ record_id: crossing.id, title: "", quote: "" }] });
      expect(JSON.stringify(result)).not.toContain("越界");
    }
    for (const question of ["有几条录音？", "最早的录音？", "最晚的录音？"]) {
      expect(await lookup(question, filter)).toMatchObject({ status: "not_found" });
    }
  }
  expect(await lookup("关于陶罐的录音总时长", { ...scope, marked_only: true })).toMatchObject({ status: "not_found" });
  expect(ctx.db.db.prepare("SELECT count(*) AS n FROM agent_reads WHERE tool='ask'").get()).toEqual({ n: 0 });
});
