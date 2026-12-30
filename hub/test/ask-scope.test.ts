import { afterEach, beforeEach, expect, test } from "bun:test";
import { ask, parseAskInput, PLAN_SCHEMA, type AskQuery } from "../src/ask.ts";
import { AgentReads } from "../src/agent.ts";
import { viewerOperation } from "../src/devices/viewer-operations.ts";
import { stopAgentAudit } from "../src/agent-audit.ts";
import { QuoteMarks } from "../src/quote-marks.ts";
import { InputError } from "../src/input-error.ts";
import type { LLM } from "../src/distill/run.ts";
import type { LLMRequest } from "../src/llm/index.ts";
import { distillExclusionPrefix, markDistillExclusions } from "../src/distill/segment-exclusion.ts";
import { fixture, reviewEvidence, setup, weChatMessage } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); });
afterEach(() => { stopAgentAudit(ctx.db); ctx.cleanup(); });

const dates = { from: "2026-12-09T00:00:00.000-05:00", to: "2026-12-09T23:59:59.999-05:00" };
const day = { from: "2026-12-08", to: "2026-12-11" };
const q = (keywords: string, extra: Partial<AskQuery> = {}): AskQuery => ({ keywords, from: null, to: null, source: null, ...extra });

async function run(scope: unknown, queries: AskQuery[], more: AskQuery[] = [], date_range: typeof day | null = null,
  question = "灯塔选色？", reply = "灯塔选用青色。", cite = 1) {
  const prompts: string[] = [];
  const model: LLM = { async complete<T>(req: LLMRequest) {
    const plan = req.schema === PLAN_SCHEMA;
    if (!plan) prompts.push(req.prompt);
    const data = plan ? { queries, date_range }
      : more.length && prompts.length === 1 ? { status: "need_more", sentences: [], queries: more }
      : { status: "answer", sentences: [{ text: reply, cites: [cite] }], queries: [] };
    return { ok: true as const, data: data as T, ms: 1 };
  } };
  const input = { question, language: "zh", scope };
  const op = viewerOperation("ask", input);
  const result = await ask(ctx.db, op!.input, { dataDir: ctx.dir, model });
  return { result, prompts };
}

test("拒绝非法筛选，不把未知字段、缺少边界或无时区的日期当成不限日期", () => {
  for (const scope of [null, [], {}, { device: "unknown" }, { marked_only: "false" }, { source: "" },
    { source: "manual.note " }, { from: dates.from }, { ...dates, from: "2026-02-30T12:00:00Z" },
    { ...dates, from: "2026-12-09T00:00:00" }, { from: dates.to, to: dates.from }]) {
    expect(() => parseAskInput({ question: "灯塔", scope }, "zh")).toThrow(InputError);
  }
  expect(parseAskInput({ question: "灯塔" }, "zh").scope).toBeUndefined();
});

for (const count of [0, 23, 24, 80]) {
  test(`问问分页不让 ${count} 个同词公开事项挤掉原文，外部搜索仍先列事项`, async () => {
    const reads = new AgentReads(ctx.db), term = "羽织集章";
    const target = fixture({ source: "manual.note", t_start: dates.from, body: term + "在东门。" });
    expect(ctx.db.ingest([target]).accepted).toBe(1);
    const ids: string[] = [];
    ctx.db.db.transaction(() => {
      for (let i = 0; i < count; i++) {
        const id = "task-" + i, time = Date.parse(dates.from) + i;
        reads.store.upsertThread({ id, status: "active", title: term, brief: "只有摘要提到" + term, last_ms: time });
        reviewEvidence(reads.store, id, time);
        ids.unshift(id);
      }
    })();
    expect(ctx.db.list(new URLSearchParams({ q: term })).records.map(row => row.id)).toEqual([target.id]);
    const params = new URLSearchParams({ q: term, limit: "6", tool: "test" });
    type Page = { threads: { id: string }[]; records: { id: string }[]; next_cursor: string | null };
    const first = reads.read("search", params).body as Page;
    expect(first.threads.map(t => t.id)).toEqual(ids.slice(0, 6));
    expect(first.records.map(r => r.id)).toEqual(count ? [] : ["v:" + target.id]);
    if (count === 24) {
      // The fifth public page must still work. Only Ask bypasses the summaries.
      let page = first;
      for (let start = 6; start <= count; start += 6) {
        expect(page.next_cursor).toBeString();
        const next = new URLSearchParams(params);
        next.set("cursor", page.next_cursor!);
        page = reads.read("search", next).body as Page;
        expect(page.threads.map(t => t.id)).toEqual(ids.slice(start, start + 6));
      }
      expect(page.records.map(r => r.id)).toEqual(["v:" + target.id]);
      expect(page.next_cursor).toBeNull();
    }
    const { result, prompts } = await run(undefined, [q(term)], [], null, term + "在哪里？", target.body);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(target.body);
    expect(prompts[0]).not.toContain("只有摘要");
    expect(result).toMatchObject({ status: "answered", evidence: [{ record_id: target.id, quote: target.body }] });
    expect(reads.askRead("search", params).value).toMatchObject({
      threads: [], projects: [], records: [{ id: "v:" + target.id }], next_cursor: null,
    });
  });
}

test("同词项目和私密、退出整理的原文不能成问答依据，日期和来源分别生效", async () => {
  const reads = new AgentReads(ctx.db), term = "苇岸展签";
  const note = (suffix: string, extra: Partial<ReturnType<typeof fixture>> = {}) =>
    fixture({ source: "manual.note", t_start: dates.from, body: term + suffix, ...extra });
  const target = note("放在展架。"), hidden = note("私密", { sensitivity: "private" }), withdrawn = note("撤下");
  const otherDay = note("另一天", { t_start: "2026-12-09T04:59:59.999Z" }), otherSource = note("另一来源", { source: "manual.agent" });
  expect(ctx.db.ingest([target, hidden, withdrawn, otherDay, otherSource]).accepted).toBe(5);
  expect(markDistillExclusions(reads.store, new Set([withdrawn.id]), Date.now())).toBe(1);
  reads.store.upsertProject({ id: "pz", name: term, keys: { repos: [], hosts: [], chats: [] } });
  reads.store.upsertThread({ id: "tz", project_id: "pz", status: "active", title: "展陈" });
  reviewEvidence(reads.store, "tz");
  const params = new URLSearchParams({ q: term, tool: "test", limit: "1" });
  expect(reads.read("search", params).body).toMatchObject({ projects: [{ id: "pz" }], records: [] });
  expect(reads.askRead("search", params).value.projects).toEqual([]);
  for (const [scope, expected] of [
    [dates, [target, otherSource]], [{ source: target.source }, [target, otherDay]],
    [{ ...dates, source: target.source }, [target]],
  ] as const) {
    const { prompts } = await run(scope, [q(term)], [], null, term + "在哪里？", target.body);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).not.toMatch(/私密|撤下/);
    for (const row of [target, otherDay, otherSource]) {
      expect(prompts[0]!.includes(row.body)).toBe(expected.some(r => r.id === row.id));
    }
  }
  expect(markDistillExclusions(reads.store, new Set([target.id]), Date.now())).toBe(1);
  const { result, prompts } = await run({ ...dates, source: target.source }, [q(term)]);
  expect(prompts[0]).not.toContain(target.body);
  expect(result.status).toBe("not_found");
  const audit = JSON.stringify(ctx.db.db.prepare("SELECT result_ids FROM agent_reads WHERE kind='ask'").all());
  expect(audit).toContain(target.id);
  expect(audit).not.toContain(hidden.id);
  expect(audit).not.toContain(withdrawn.id);
});

test("远端问答沿用搜索所在时区的闭区间，追问、补查和时间线均不能引入另一天或另一来源", async () => {
  const first = weChatMessage({ at: dates.from, body: "灯塔选用青色。" });
  const last = weChatMessage({ at: dates.to, body: "补充用靛蓝。" });
  const outside = [
    weChatMessage({ at: "2026-12-09T04:59:59.999Z", body: "灯塔越界前。" }),
    weChatMessage({ at: "2026-12-10T05:00:00Z", body: "补充越界后。" }),
    fixture({ source: "manual.note", t_start: dates.from, body: "灯塔补充越界笔记。" }),
  ];
  expect(ctx.db.ingest([first, last, ...outside]).accepted).toBe(5);
  const scope = { ...dates, source: first.source };
  const strict = await run(scope, [q("灯塔")], [q("补充"), q("越界", { source: "manual.note" })]);
  expect(strict.prompts).toHaveLength(2);
  expect(strict.prompts[0]).toContain(first.body);
  expect(strict.prompts[1]).toContain(last.body);
  const timeline = await run(scope, [q("灯塔")], [], day);
  expect(timeline.prompts[0]).toContain(last.body);
  for (const item of [strict, timeline]) {
    expect(item.prompts.join("\n")).not.toContain("越界");
    expect(item.result.queries.every(query => query.source === first.source)).toBe(true);
  }
  const ids = JSON.stringify(ctx.db.db.prepare("SELECT result_ids FROM agent_reads").all());
  for (const item of outside) expect(ids).not.toContain(item.id);
});

test("a repeated scoped day cannot add unrelated notes after a named lookup already found evidence", async () => {
  const base = { source: "manual.note", t_start: dates.from };
  const topic = fixture({ ...base, body:"海风书屋，展板放在入口。" });
  const other = fixture({ ...base, body:"山涧车队，先试骑再领头盔。" });
  expect(ctx.db.ingest([topic, other]).accepted).toBe(2);
  const scope = { ...dates, source: base.source, time_zone:"America/New_York" };
  const focus = [q("海风书屋 展板", day), q("海风书屋 看板", day)];
  const named = await run(scope, focus, [], day, "海风书屋的展板放哪里？", topic.body);
  expect(named.prompts[0]).toContain(topic.body);
  expect(named.prompts[0]).not.toContain(other.body);
  expect(named.result.queries.map(x => x.keywords)).toEqual(focus.map(x => x.keywords));
  // An explicit day-wide lookup and unrelated queries still get the requested overview.
  const all = await run(scope, [...focus, q("", day)], [], day, "海风书屋和当天其他记录有哪些？");
  expect(all.prompts[0]).toContain(other.body);
  const both = await run(scope, focus, [], day, "海风书屋的展板放哪里，当天还有什么其他安排？");
  expect(both.prompts[0]).toContain(other.body);
  const broad = await run(scope, [q("展板", day)], [], day, "那天都做过什么？");
  expect(broad.prompts[0]).toContain(other.body);
});

test("a missing item with an explicit heading cannot substitute a different topic from the same day", async () => {
  const base = { source: "manual.note", t_start: dates.from };
  const book = fixture({ ...base, body: "清风书店，作家见面定在下午两点。" });
  const unrelated = fixture({ ...base, body: "江湾跑团，今晚在清风书店旁边集合。" });
  expect(ctx.db.ingest([book, unrelated]).accepted).toBe(2);
  const scope = { ...dates, source: base.source, time_zone: "America/New_York" };
  const focus = [q("清风书店 讲座", day), q("清风书店 读书会", day)];
  const answer = await run(scope, focus, [], day, "清风书店，讲座几点开始？", "作家见面定在下午两点。");
  expect(answer.prompts[0]).toContain(book.body);
  expect(answer.prompts[0]).not.toContain(unrelated.body);
  expect(answer.result.queries.map(x => x.keywords)).toEqual([...focus.map(x => x.keywords), "清风书店"]);
  const absent = await run(scope, focus.map(x => ({ ...x, keywords: x.keywords.replace("清风", "松林") })),
    [], day, "松林书店，讲座几点开始？");
  expect(absent.result.status).toBe("not_found");
  expect(absent.prompts[0]).not.toContain(unrelated.body);
  expect(absent.prompts[0]).not.toContain(book.body);
  const broad = await run(scope, focus, [], day, "清风书店，讲座几点开始？当天还有哪些安排？");
  expect(broad.prompts[0]).toContain(unrelated.body);
});

test("a weekday qualifying the subject is not a second request for the entire topic", async () => {
  const base = { source:"manual.note", t_start:dates.from };
  const board = fixture({ ...base, body:"海风书屋，展板因下雨没布置。" });
  const other = fixture({ ...base, body:"海风书屋，午饭要提前预订。" });
  expect(ctx.db.ingest([board, other]).accepted).toBe(2);
  const scope = { ...dates, source:base.source, time_zone:"America/New_York" };
  for (const when of ["周三", "星期二", "Friday"]) {
    const focus = [q("海风书屋 展板", day), q("海风书屋 看板", day), q("海风书屋 展板 " + when, day)];
    const result = await run(scope, focus, [], day, "海风书屋，" + when + "的展板为什么没布置？");
    expect(result.prompts[0]).toContain(board.body);
    expect(result.prompts[0]).not.toContain(other.body);
    expect(result.result.queries.map(x => x.keywords)).toEqual(focus.map(x => x.keywords));
  }
});

test("a strict heading hit for one question cannot suppress a second explicit subject on the same day", async () => {
  const base = { source: "manual.note", t_start: dates.from };
  const board = fixture({ ...base, body:"海风书屋，展板放在入口。" });
  const door = fixture({ ...base, body:"海风书屋，周末上午九点才对外开放。" });
  const other = fixture({ ...base, body:"皮艇营地，场地在海风书屋对面，下周闭馆。" });
  const privateNote = fixture({ ...base, body:"海风书屋，值班钥匙在抽屉里。", sensitivity:"private" });
  const later = fixture({ ...base, t_start:"2026-12-10T05:00:00.000Z", body:"海风书屋，下月改到十点。" });
  expect(ctx.db.ingest([board, door, other, privateNote, later]).accepted).toBe(5);
  const scope = { ...dates, source: base.source, time_zone:"America/New_York" };
  const focus = [q("海风书屋 展板", day), q("海风书屋 开馆", day)];
  const question = "海风书屋的展板放哪，周末几点开馆？";
  const named = await run(scope, focus, [], day, question, "海风书屋周末对外开放。", 2);
  expect(named.prompts[0]).toContain(board.body);
  expect(named.prompts[0]).toContain(door.body);
  for (const out of [other, privateNote, later]) expect(named.prompts[0]).not.toContain(out.body);
  expect(named.result.queries.every(x => x.keywords.includes("海风书屋"))).toBe(true);
  expect(named.result).toMatchObject({
    status:"answered", sentences:[{ text:"原话是“" + door.body + "”", cites:[2] }],
    evidence:[{ n:2, record_id:door.id, quote:door.body }],
  });
  // One extra lookup uses an available slot. Never evict a requested query.
  const full = [...focus, q("海风书屋 看板", day), q("海风书屋 营业", day)];
  const capped = await run(scope, full, [], day, question);
  expect(capped.result.queries.map(x => x.keywords)).toEqual(full.map(x => x.keywords));
  const both = [focus[0]!, q("海风书屋 开放", day)];
  const found = await run(scope, both, [], day, "海风书屋的展板放哪，周末几点开放？");
  expect(found.result.queries.map(x => x.keywords)).toEqual(both.map(x => x.keywords));
  expect(found.prompts[0]).not.toContain(other.body);
});

test("a named day supplement can only return the marked part, even when two passages share one record", async () => {
  const board = "海风书屋，展板放在入口。", door = "海风书屋，周末上午九点才对外开放。";
  const note = fixture({ source:"manual.note", t_start:dates.from, title:"未选标题",
    body:"门牌密码另记。" + board + "另一个书屋在对面。" + door + "隔壁周四休息。" });
  const extra = fixture({ source:"manual.note", t_start:dates.from, body:"海风书屋，周末开馆改到十点。" });
  expect(ctx.db.ingest([note, extra]).accepted).toBe(2);
  const marks = new QuoteMarks(ctx.db);
  for (const text of [board, door]) {
    const start = note.body.indexOf(text);
    marks.set({ record_id:note.id, version_id:note.id, start, end:start+text.length, marked:true });
  }
  const scope = { ...dates, source:note.source, time_zone:"America/New_York", marked_only:true };
  const { result, prompts } = await run(scope, [q("海风书屋 展板", day), q("海风书屋 开馆", day)], [],
    day, "海风书屋的展板放哪，周末几点开馆？", "海风书屋周末对外开放。", 2);
  for (const text of [board, door]) expect(prompts[0]).toContain(text);
  for (const other of [note.title, "门牌密码", "另一个书屋", "隔壁周四", extra.body]) expect(prompts[0]).not.toContain(other);
  expect(result).toMatchObject({ status:"answered", evidence:[{ quote:door, title:"", record_id:note.id }] });
});

test("common words repeated in date-scoped searches do not name a project", async () => {
  const base = { source: "manual.note", t_start: dates.from };
  const meeting = fixture({ ...base, body:"Newport: morning meeting about the illustrations." });
  const other = fixture({ ...base, body:"Rosebud: afternoon review of the model." });
  expect(ctx.db.ingest([meeting, other]).accepted).toBe(2);
  const scope = { ...dates, source: base.source, time_zone:"America/New_York" };
  const queries = [q("meeting morning", day), q("meeting review", day)];
  const result = await run(scope, queries, [], day, "What happened on the day of the morning meeting?");
  expect(result.prompts[0]).toContain(meeting.body);
  expect(result.prompts[0]).toContain(other.body);
});

test("模型自己的来源或日期与筛选冲突时没有交集，不能按用户筛选或模型条件单方面改查", async () => {
  const a = fixture({ source: "manual.note", t_start: dates.from, body: "灯塔范围内" });
  const b = weChatMessage({ at: dates.from, body: "灯塔其他来源" });
  expect(ctx.db.ingest([a, b]).accepted).toBe(2);
  const { result, prompts } = await run({ ...dates, source: a.source },
    [q("灯塔", { source: b.source }), q("灯塔", { from: "2026-12-12" })], [], day);
  expect(result).toMatchObject({ status: "not_found", queries: [] });
  expect(prompts.join("\n")).not.toContain(a.body);
  expect(prompts.join("\n")).not.toContain(b.body);
});

test("问问在根记录的时间和来源范围内查找、引用跨天修正", async () => {
  const base = { source: "manual.note", title: "合成手工笔记", t_start: dates.from };
  const root = fixture({ ...base, body: "团扇样式通过。" });
  const hidden = fixture({ ...base, body: "私密样式。" });
  const withdrawn = fixture({ ...base, body: "撤下样式。" });
  const outside = fixture({ ...base, t_start: "2026-12-10T00:00:00Z", source: "manual.agent", body: "其他来源样式。" });
  const revise = (original: typeof root, body: string, sensitivity: "normal" | "private" = "normal") =>
    fixture({ source: "manual.correction", corrects: original.id, title: base.title,
      t_start: "2026-12-11T09:00:00Z", body, sensitivity });
  const current = revise(root, "团扇图案通过。");
  expect(ctx.db.ingest([root, hidden, withdrawn, outside, current, revise(hidden, "团扇图案私密。", "private"),
    revise(withdrawn, "团扇图案撤下。"), revise(outside, "团扇图案其他来源。")]).accepted).toBe(8);
  ctx.db.db.prepare("INSERT INTO distill_state(k,v) VALUES (?, 'true')").run(distillExclusionPrefix + withdrawn.id);

  const scope = { ...dates, source: root.source };
  const evidence = [{ id: `v:${current.id}`, record_id: root.id, version_id: current.id,
    t_start: root.t_start, source: root.source, quote: current.body }];
  expect((await run(scope, [], [], null, "包含“图案”的记录有多少条？")).result)
    .toMatchObject({ status: "answered", sentences: [{ text: expect.stringContaining("共 1 条") }], evidence });
  for (const term of ["图案", "团扇", "样式"]) {
    const { result, prompts } = await run(scope, [q(term)], [], null, "团扇确认了吗？", current.body);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(current.body);
    expect(prompts[0]).not.toMatch(/团扇样式|图案私密|图案撤下|图案其他来源/);
    expect(result).toMatchObject({ status: "answered", evidence });
  }
  const correctionDay = { ...scope, from: current.t_start, to: current.t_start };
  expect((await run(correctionDay, [q("图案")])).result).toMatchObject({ status: "not_found" });
});

test("问问跨页查找修正后的关键词时持续按根记录筛选", () => {
  const edits = Array.from({ length: 4 }, (_, i) => {
    const root = fixture({ source: "manual.note", t_start: dates.from, body: "样式待定。" });
    const current = fixture({ source: "manual.correction", corrects: root.id, body: "团扇图案通过。",
      t_start: `2026-12-11T09:00:0${i}Z` });
    expect(ctx.db.ingest([root, current]).accepted).toBe(2);
    return current;
  });
  const outside = fixture({ source: "manual.note", t_start: "2026-12-11T09:00:03Z", body: "团扇图案在范围外。" });
  expect(ctx.db.ingest([outside]).accepted).toBe(1);
  const search = new AgentReads(ctx.db);
  const params = new URLSearchParams({ ...dates, source: "manual.note", q: "图案", limit: "2" });
  const first = search.askRead("search", params).value;
  expect(first.records.map((item: { id: string }) => item.id)).toEqual([edits[3], edits[2]].map(edit => `v:${edit!.id}`));
  expect(first.next_cursor).toBeString();
  params.set("cursor", first.next_cursor);
  const last = search.askRead("search", params).value;
  expect(last.records.map((item: { id: string }) => item.id)).toEqual([edits[1], edits[0]].map(edit => `v:${edit!.id}`));
  expect(last.next_cursor).toBeNull();
});

test("屏幕记录改过标题或正文后，问问只给骨架标题", async () => {
  const screen = fixture({ t_start: dates.from, title: "合成屏幕", body: "旧的屏幕正文。" });
  const edit = fixture({ source: "manual.correction", corrects: screen.id, title: "新的屏幕标题",
    body: "虚构灯塔屏幕正文。", t_start: "2026-12-11T09:00:00Z" });
  expect(ctx.db.ingest([screen, edit]).accepted).toBe(2);
  const { prompts } = await run({ ...dates, source: screen.source }, [q("灯塔")]);
  expect(prompts[0]).toContain(edit.title);
  expect(prompts[0]).toContain(screen.source);
  expect(prompts[0]).not.toContain(edit.body);
  expect(prompts[0]).not.toContain(screen.body);
});

test("只看重点只发送选区，补查和日期检索不泄露同版本的其他文字或标题", async () => {
  const body = "越界前文。灯塔选用青色。越界中间。补充用靛蓝。越界后文。";
  const a = fixture({ source: "manual.note", t_start: dates.from, title: "越界标题", body });
  const b = fixture({ source: "manual.note", t_start: dates.from, body: "灯塔越界整篇。" });
  const c = weChatMessage({ at: dates.from, body: "灯塔越界来源" });
  expect(ctx.db.ingest([a, b, c]).accepted).toBe(3);
  const marks = new QuoteMarks(ctx.db);
  function mark(record: typeof a, phrase: string) {
    const start = record.body.indexOf(phrase);
    marks.set({ record_id: record.id, version_id: record.id, start, end: start + phrase.length, marked: true });
  }
  mark(a, "灯塔选用青色。");
  mark(a, "补充用靛蓝。");
  mark(c, c.body);
  const scope = { ...dates, source: a.source, marked_only: true };
  const { result, prompts } = await run(scope, [q("灯塔")], [q("补充")]);
  expect(prompts[0]).toContain("灯塔选用青色。");
  expect(prompts[1]).toContain("补充用靛蓝。");
  expect(prompts.join("\n")).not.toContain("越界");
  expect(result).toMatchObject({ status: "answered", evidence: [{ version_id: a.id, quote: "灯塔选用青色。", title: "" }] });
  if (result.status !== "answered") throw new Error("expected a marked answer");
  expect(marks.get(result.evidence[0]!.mark_id).text).toBe("灯塔选用青色。");
  const { prompts: calendar } = await run(scope, [q("", day)], [], day);
  expect(calendar[0]).toContain("补充用靛蓝。");
  expect(calendar[0]).not.toContain("越界");
});

test("重点选区首轮占满 24 个位置后，补查仍能读到改口且不泄露上下文", async () => {
  const groups = ["初稿甲", "初稿乙", "初稿丙", "初稿丁"];
  const quotes = [...groups.flatMap(group => Array.from({ length: 6 }, (_, i) => group + i)), "灯塔定稿改到周一"];
  const marks = new QuoteMarks(ctx.db);
  for (const quote of quotes) {
    const note = fixture({ source: "manual.note", t_start: dates.from, title: "越界标题", body: quote + "。越界后文" });
    expect(ctx.db.ingest([note]).accepted).toBe(1);
    marks.set({ record_id: note.id, version_id: note.id, start: 0, end: quote.length, marked: true });
  }
  const { prompts } = await run({ ...dates, source: "manual.note", marked_only: true },
    groups.map(group => q(group)), [q("灯塔定稿")]);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).not.toContain("改到周一");
  expect(prompts[1]).toContain("改到周一");
  for (const prompt of prompts) {
    expect(prompt).not.toContain("越界");
    expect(prompt.match(/^\[\d+\] /gm)).toHaveLength(24);
  }
});

test("短词补查仍只读可见时段的重点原话，模型等待期间撤销也会生效", async () => {
  const quote = "青瓦展馆失物交北门";
  const note = fixture({ source: "manual.note", body: quote + "。越界后文", title: "越界标题", t_start: dates.from });
  const outside = [
    fixture({ source: note.source, body: "越界日期" + quote, t_start: "2026-12-09T04:59:59.999Z" }),
    weChatMessage({ at: dates.from, body: "越界来源" + quote }),
  ];
  expect(ctx.db.ingest([note, ...outside]).accepted).toBe(3);
  const marks = new QuoteMarks(ctx.db);
  const selection = { record_id: note.id, version_id: note.id, start: 0, end: quote.length };
  marks.set({ ...selection, marked: true });
  for (const row of outside) marks.set({ record_id: row.id, version_id: row.id, start: 0, end: row.body.length, marked: true });
  let sent = 0;
  const model: LLM = { async complete<T>(req: LLMRequest) {
    if (req.schema === PLAN_SCHEMA) return { ok: true as const, data: { queries: [q("青瓦展馆 失物招领")], date_range: null } as T, ms: 1 };
    expect(req.prompt).toContain(quote);
    expect(req.prompt).not.toContain("越界");
    sent++;
    marks.set({ ...selection, marked: false });
    return { ok: true as const, data: { status: "answer", sentences: [{ text: quote, cites: [1] }], queries: [] } as T, ms: 1 };
  } };
  const result = await ask(ctx.db, { question: "青瓦展馆丢东西了找谁？", scope: { ...dates, source: note.source, marked_only: true } },
    { dataDir: ctx.dir, model });
  expect(sent).toBe(1);
  expect(result.status).toBe("error");
  expect(JSON.stringify(result)).not.toContain(quote);
});

test("等待模型时撤下重点，旧回答和补查都不能再使用这句话", async () => {
  const record = fixture({ source: "manual.note", body: "灯塔选用青色。" });
  expect(ctx.db.ingest([record]).accepted).toBe(1);
  const fields = { record_id: record.id, version_id: record.id, start: 0, end: record.body.length };
  const marks = new QuoteMarks(ctx.db);
  marks.set({ ...fields, marked: true });
  let attempts = 0;
  const model: LLM = { async complete<T>(req: LLMRequest) {
    if (req.schema === PLAN_SCHEMA) return { ok: true as const, data: { queries: [q("灯塔")], date_range: null } as T, ms: 1 };
    expect(req.prompt).toContain(record.body);
    attempts++;
    marks.set({ ...fields, marked: false });
    const data = { status: "need_more", sentences: [{ text: record.body, cites: [1] }], queries: [q("青色")] };
    return { ok: true as const, data: data as T, ms: 1 };
  } };
  const result = await ask(ctx.db, { question: "灯塔选色？", scope: { marked_only: true } }, { dataDir: ctx.dir, model });
  expect(result.status).toBe("error");
  expect(attempts).toBe(1);
  expect(JSON.stringify(result)).not.toContain(record.body);
});

test("同一版本的两处重点分别检查撤回，补查时撤下第二处就不返回它，审计仍计一个版本", async () => {
  const first = "灯塔配色。", last = "定稿选用赭色。";
  const note = fixture({ source: "manual.note", body: first + last });
  expect(ctx.db.ingest([note]).accepted).toBe(1);
  const marks = new QuoteMarks(ctx.db);
  const key = { record_id: note.id, version_id: note.id };
  marks.set({ ...key, start: 0, end: first.length, marked: true });
  const second = { ...key, start: first.length, end: note.body.length };
  marks.set({ ...second, marked: true });
  let attempts = 0;
  const model: LLM = { async complete<T>(req: LLMRequest) {
    if (req.schema === PLAN_SCHEMA) return { ok: true, data: { queries: [q("灯塔")], date_range: null } as T, ms: 1 };
    if (++attempts === 1) {
      expect(req.prompt).not.toContain(last);
      return { ok: true, data: { status: "need_more", sentences: [], queries: [q("定稿")] } as T, ms: 1 };
    }
    expect(req.prompt).toContain(last);
    marks.set({ ...second, marked: false });
    return { ok: true, data: { status: "answer", sentences: [{ text: last, cites: [2] }], queries: [] } as T, ms: 1 };
  } };
  const result = await ask(ctx.db, { question: "灯塔选色？", scope: { marked_only: true } }, { dataDir: ctx.dir, model });
  expect(attempts).toBe(2);
  expect(result.status).toBe("error");
  expect(JSON.stringify(result)).not.toContain(last);
  expect(ctx.db.db.prepare("SELECT json_extract(args, '$.record_result_count') n FROM agent_reads WHERE tool='ask'").get()).toEqual({ n: 1 });
});

test("按查看设备的零点解释相对日、指定日和出处，日期筛选遇到夏令时仍对应同一天", async () => {
  const record = fixture({ source: "manual.note", t_start: "2026-11-01T04:30:00.000Z", body: "灯塔记录" });
  const after = fixture({ source: "manual.note", t_start: "2026-11-02T05:00:00.000Z", body: "灯塔越界" });
  expect(ctx.db.ingest([record, after]).accepted).toBe(2);
  const zone = { time_zone: "America/New_York" };
  const bounds = { from: "2026-11-01T00:00:00-04:00", to: "2026-11-01T23:59:59.999-05:00" };
  for (const [question, scope] of [
    ["今天最早的一条记录是什么时候？", zone],
    ["2026-11-01 最早的一条记录是什么时候？", { ...zone, ...bounds }],
  ] as const) {
    const result = await ask(ctx.db, { question, scope }, {
      dataDir: ctx.dir, now: () => Date.parse("2026-11-02T04:45:00.000Z"),
      model: { async complete() { throw new Error("Statistics must stay local"); } },
    });
    expect(result).toMatchObject({ status: "answered", sentences: [{ text: expect.stringContaining("2026-11-01 00:30:00") }],
      queries: [{ from: "2026-11-01T04:00:00.000Z", to: "2026-11-02T04:59:59.999Z" }] });
  }
  const date = { from: "2026-11-01", to: "2026-11-01" };
  const { prompts } = await run({ ...zone, ...bounds }, [q("灯塔", date)]);
  expect(prompts[0]).toContain("2026-11-01 00:30");
  expect(prompts[0]).not.toContain("灯塔越界");
  expect(() => parseAskInput({ question: "灯塔", scope: { time_zone: "Mars/Ocean" } }, "zh")).toThrow(InputError);
});

test("按进度原话里的名称补查仍只读指定来源和时间内的重点选区", async () => {
  const receipt = "白鹭徽章首批已取走。";
  const notes = [
    fixture({ source: "manual.note", t_start: dates.from, body: "白鹭徽章开始领用。" }),
    fixture({ source: "manual.note", t_start: dates.to, body: receipt + "越界正文" }),
    fixture({ source: "manual.note", t_start: dates.to, body: "白鹭徽章越界未标记。" }),
    fixture({ source: "manual.note", t_start: "2026-12-10T05:00:00Z", body: "白鹭徽章越界日期。" }),
    weChatMessage({ at: dates.to, body: "白鹭徽章越界来源。" }),
  ];
  expect(ctx.db.ingest(notes).accepted).toBe(notes.length);
  const marks = new QuoteMarks(ctx.db);
  for (const [i, row] of notes.entries()) if (i !== 2) marks.set({ record_id: row.id, version_id: row.id,
    start: 0, end: i === 1 ? receipt.length : row.body.length, marked: true });
  const { result, prompts } = await run({ ...dates, source: "manual.note", marked_only: true },
    [q("徽章 领用")], [q("白鹭徽章 收齐")], null, "徽章全部领完了吗？");
  expect(result.queries.map(x => x.keywords)).toEqual(["徽章 领用", "白鹭徽章 收齐", "白鹭徽章"]);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).not.toContain(receipt);
  expect(prompts[1]).toContain(receipt);
  expect(prompts.join("")).not.toContain("越界");
});

test("只查到提议也会补查，同一天同一来源只用重点里的定稿", async () => {
  const marks = new QuoteMarks(ctx.db);
  const old = "灯塔选色暂拟青色。", decision = "灯塔选色最终确定用靛蓝。";
  const rows = [
    fixture({ source: "manual.note", t_start: dates.from, body: old }),
    fixture({ source: "manual.note", t_start: dates.to, body: decision + "越界正文" }),
    fixture({ source: "manual.note", t_start: dates.to, body: "灯塔选色越界未标记。" }),
    fixture({ source: "manual.note", t_start: "2026-12-10T05:00:00Z", body: "灯塔选色越界日期。" }),
    weChatMessage({ at: dates.to, body: "灯塔选色越界来源。" }),
  ];
  expect(ctx.db.ingest(rows).accepted).toBe(rows.length);
  for (const [i, row] of rows.entries()) {
    if (i !== 2) marks.set({ record_id: row.id, version_id: row.id, start: 0, end: i === 1 ? decision.length : row.body.length, marked: true });
  }
  const { result, prompts } = await run({ ...dates, source: "manual.note", marked_only: true }, [q("灯塔选色 暂拟 青色")]);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).not.toContain(decision);
  expect(prompts[1]).toContain(decision);
  expect(prompts.join("")).not.toContain("越界");
  expect(result.queries.map(query => query.keywords)).toEqual(["灯塔选色 暂拟 青色", "灯塔选色"]);
  expect(result).toMatchObject({ status: "answered", sentences: [
    { text: "原话是“" + decision + "”", cites: [2] }, { text: "原话是“" + old + "”", cites: [1] },
  ] });
});
