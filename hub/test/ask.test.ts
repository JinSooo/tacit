import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { toLocalIso } from "../../packages/record/index.ts";
import { ask, ANSWER_SCHEMA, ASK_TASK, PLAN_SCHEMA, checkAskAnswer, type AskDeps } from "../src/ask.ts";
import { stopAgentAudit } from "../src/agent-audit.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { DistillStore } from "../src/distill/store.ts";
import { Projection } from "../src/devices/projection.ts";
import { operationAccess } from "../src/devices/permissions.ts";
import { viewerOperation } from "../src/devices/viewer-operations.ts";
import { createHandler } from "../src/server.ts";
import type { LLM } from "../src/distill/run.ts";
import type { LLMRequest } from "../src/llm/index.ts";
import askLookups from "../../schema/fixtures/ask-lookups.json";
import compounds from "../../schema/fixtures/ask-compounds.json";
import askAnswers from "../../schema/fixtures/ask-answers.json";
import { fixture, setup } from "./helpers.ts";

let ctx: ReturnType<typeof setup>;
const originalFetch = globalThis.fetch;
beforeEach(() => { ctx = setup(); updateGeneral(ctx.db, { language: "zh" }); });
afterEach(() => { globalThis.fetch = originalFetch; stopAgentAudit(ctx.db); ctx.cleanup(); });

const at = toLocalIso(Date.now() - 3_600_000);
function note(body: string, extra: Record<string, unknown> = {}) {
  const record = fixture({ source: "manual.note", title: "合成笔记", body, t_start: at, ...extra });
  expect(ctx.db.ingest([record]).accepted).toBe(1);
  return record;
}

type Reply = Record<string, unknown>;
/** 假模型：改写查询固定返回一组，回答按顺序取 answers。 */
function fakeModel(answers: Reply[], plan: Reply = { queries: [{ keywords: "灯塔", from: null, to: null, source: null }], date_range: null }) {
  const calls: LLMRequest[] = [];
  const model: LLM = {
    async complete<T>(req: LLMRequest) {
      calls.push(req);
      const data = req.schema === PLAN_SCHEMA ? plan : answers.shift();
      if (!data) throw new Error("unexpected model call");
      return { ok: true as const, data: data as T, ms: 1 };
    },
  };
  return { calls, deps: { dataDir: ctx.dir, model } satisfies AskDeps };
}
const answer = (sentences: { text: string; cites: number[] }[], status = "answer", queries: Reply[] = []) => ({ status, sentences, queries });

test("无效编号被去掉，一个有效出处都没有的句子不显示", async () => {
  const record = note("周五决定把灯塔项目改到下周发布");
  const { calls, deps } = fakeModel([answer([
    { text: "灯塔项目改到下周发布。", cites: [1, 99] },
    { text: "没有出处的一句。", cites: [42] },
    { text: "完全没写出处。", cites: [] },
  ])]);
  const result = await ask(ctx.db, { question: "灯塔项目什么时候发布？" }, deps);
  expect(result).toMatchObject({
    status: "answered",
    sentences: [{ text: "灯塔项目改到下周发布。", cites: [1] }],
    evidence: [{ n: 1, id: `v:${record.id}`, record_id: record.id, version_id: record.id, source: "manual.note" }],
    queries: [{ keywords: "灯塔", from: null, to: null, source: null }],
  });
  if (result.status !== "answered") throw new Error("unreachable");
  expect(result.evidence[0]!.quote).toContain("下周发布");
  expect(calls.map(call => call.task)).toEqual([ASK_TASK, ASK_TASK]);
  expect(calls.every(call => call.tier === "minute")).toBe(true);
  expect(calls[1]!.schema).toBe(ANSWER_SCHEMA);
  expect(calls[1]!.prompt).toContain("[1]");
});

test("编号正确但地点被改写时只给所引原话，不再调用模型", async () => {
  const quote = "灯塔活动的集合地点在东门。";
  const record = note(quote);
  const { calls, deps } = fakeModel([answer([{ text: "灯塔活动在西门集合。", cites: [1] }])]);
  const result = await ask(ctx.db, { question: "灯塔活动在东门还是西门集合？" }, deps);
  expect(result).toMatchObject({
    status: "answered", sentences: [{ text: `原话是“${quote}”`, cites: [1] }],
    evidence: [{ n: 1, quote, record_id: record.id }],
  });
  expect(calls.map(call => call.schema)).toEqual([PLAN_SCHEMA, ANSWER_SCHEMA]);
});

test("全部出处无效时返回没找到，并带上查过的查询", async () => {
  note("灯塔项目的合成讨论");
  const { deps } = fakeModel([answer([{ text: "编造的结论。", cites: [7] }])]);
  expect(await ask(ctx.db, { question: "灯塔项目定了什么？" }, deps)).toEqual({
    status: "not_found", queries: [{ keywords: "灯塔", from: null, to: null, source: null }],
  });
});

test("证据不够时最多补查一轮，然后必须作答", async () => {
  const first = note("灯塔项目的合成讨论");
  const second = note("信标备选方案的合成记录");
  const more = [{ keywords: "信标", from: null, to: null, source: null }];
  const { calls, deps } = fakeModel([
    answer([], "need_more", more),
    // 最后一轮仍要求补查：不再查，按已有句子校验。
    answer([{ text: "备选方案叫信标。", cites: [2] }], "need_more", [{ keywords: "第三轮", from: null, to: null, source: null }]),
  ]);
  const result = await ask(ctx.db, { question: "灯塔项目的备选方案是什么？" }, deps);
  expect(calls).toHaveLength(3);
  expect(calls[1]!.prompt).not.toContain("这是最后一轮");
  expect(calls[2]!.prompt).toContain("这是最后一轮");
  expect(calls[2]!.prompt).toContain("信标备选方案");
  expect(result).toMatchObject({
    status: "answered",
    sentences: [{ text: "备选方案叫信标。", cites: [2] }],
    evidence: [{ n: 2, record_id: second.id }],
    queries: [{ keywords: "灯塔" }, { keywords: "信标" }],
  });
  expect(JSON.stringify(result)).not.toContain(first.id);
});

test("私密记录不进证据", async () => {
  note("灯塔项目私密预算是九百", { sensitivity: "private" });
  const open = note("灯塔项目公开排期");
  const { calls, deps } = fakeModel([answer([{ text: "公开排期已记下。", cites: [1] }])]);
  const result = await ask(ctx.db, { question: "灯塔项目的预算？" }, deps);
  expect(calls[1]!.prompt).not.toContain("九百");
  expect(calls[1]!.prompt).not.toContain("[2]");
  expect(result).toMatchObject({ status: "answered", evidence: [{ record_id: open.id }] });
});

test("改正过的记录只拿改正后的版本当原话", async () => {
  // Acceptance story 2026-12-12: the pre-correction "300" was listed next to the corrected "280".
  const original = note("灯塔折页改成 300 份。");
  const fix = fixture({ source: "manual.correction", corrects: original.id, title: "印量勘误", body: "灯塔折页改成 280 份。", t_start: at });
  expect(ctx.db.ingest([fix]).accepted).toBe(1);
  const { calls, deps } = fakeModel([answer([{ text: "灯塔折页改成 280 份。", cites: [1] }])]);
  const result = await ask(ctx.db, { question: "灯塔折页印多少份？" }, deps);
  expect(calls[1]!.prompt).not.toContain("300");
  expect(result).toMatchObject({ status: "answered", evidence: [{ record_id: original.id, version_id: fix.id }] });
});

test("只按来源筛选时，改正过的录音仍用改正后的版本作答", async () => {
  // Review 2026-12-12: a source filter matches only the original recording row, never the correction row.
  const original = fixture({ source: "android.audio", title: "合成录音", body: "[10:01:00] 对方 1：橙色纸鸢交给我来挂", t_start: at });
  expect(ctx.db.ingest([original]).accepted).toBe(1);
  const fix = fixture({ source: "manual.correction", corrects: original.id, title: "合成录音", body: "[10:01:00] 对方 2：橙色纸鸢交给我来挂", t_start: at });
  expect(ctx.db.ingest([fix]).accepted).toBe(1);
  const plan = { queries: [{ keywords: "橙色纸鸢", from: null, to: null, source: "android.audio" }], date_range: null };
  const { calls, deps } = fakeModel([answer([{ text: "对方 2 负责挂橙色纸鸢。", cites: [1] }])], plan);
  const result = await ask(ctx.db, { question: "谁来挂橙色纸鸢？" }, deps);
  expect(calls[1]!.prompt).toContain("对方 2：橙色纸鸢");
  expect(calls[1]!.prompt).not.toContain("对方 1：橙色纸鸢");
  expect(result).toMatchObject({ status: "answered", evidence: [{ record_id: original.id, version_id: fix.id }] });
});

test("冷却中和用量到上限时不调用模型", async () => {
  note("灯塔项目");
  const store = new DistillStore(ctx.db);
  const until = toLocalIso(Date.now() + 30 * 60_000);
  store.setState("llm_cooldown", { until, kind: "rate_limited" });
  const paused = fakeModel([]);
  expect(await ask(ctx.db, { question: "灯塔？" }, paused.deps)).toEqual({ status: "error", error: "rate_limited", until, queries: [] });
  expect(paused.calls).toHaveLength(0);

  ctx.db.db.prepare("DELETE FROM distill_state WHERE k='llm_cooldown'").run();
  updateGeneral(ctx.db, { daily_token_limit: 10 });
  store.writeUsage({ tier: "minute", task: "day", provider: "anthropic", model: "synthetic", input_tokens: 20, output_tokens: 0, ms: 1, ok: 1 });
  const budget = fakeModel([]);
  expect(await ask(ctx.db, { question: "灯塔？" }, budget.deps)).toMatchObject({ status: "error", error: "budget" });
  expect(budget.calls).toHaveLength(0);
});

test("送给模型的记录进读取审计，读者是问问，AI 读过没有能查到", async () => {
  const record = note("灯塔项目的合成排期");
  const { deps } = fakeModel([answer([], "answer")]);
  expect(await ask(ctx.db, { question: "灯塔项目排期？" }, deps)).toMatchObject({ status: "not_found" });
  const rows = ctx.db.db.prepare("SELECT tool,kind,ok,result_ids FROM agent_reads").all() as { tool: string; kind: string; ok: number; result_ids: string }[];
  expect(rows).toEqual([{ tool: "ask", kind: "ask", ok: 1, result_ids: JSON.stringify([record.id]) }]);
  const reads = new Projection(ctx.db, Date.now()).read("records.agent-reads", { record_id: record.id }, 1 << 20) as { reads: { tool: string; kind: string }[] };
  expect(reads.reads).toMatchObject([{ tool: "ask", kind: "ask" }]);
  // 问问不算 AI 工具来查，不进“AI 今天查了 N 次”。
  expect(ctx.db.db.prepare("SELECT count(*) AS n FROM agent_reads WHERE tool<>'ask'").get()).toEqual({ n: 0 });
});

test("没发给模型的记录不算读过", async () => {
  note("灯塔项目的合成排期");
  const plan = { queries: [{ keywords: "灯塔", from: null, to: null, source: null }], date_range: null };
  let n = 0;
  const model: LLM = { async complete<T>() {
    if (n++ === 0) return { ok: true as const, data: plan as T, ms: 1 };
    return { ok: false as const, error: "cli_missing", ms: 1 };
  } };
  expect(await ask(ctx.db, { question: "灯塔？" }, { dataDir: ctx.dir, model })).toMatchObject({ status: "error", error: "cli_missing" });
  const reads = new Projection(ctx.db, Date.now()).read("records.agent-reads",
    { record_id: (ctx.db.db.prepare("SELECT id FROM records").get() as { id: string }).id }, 1 << 20) as { reads: unknown[] };
  expect(reads.reads).toEqual([]);
});

test("模型用量按问问记账，走真实的模型调用路径", async () => {
  const record = note("灯塔项目的合成排期");
  writeFileSync(join(ctx.dir, "models.json"), JSON.stringify({ tiers: Object.fromEntries(["minute", "hour", "day"].map(tier =>
    [tier, { provider: "openai-compatible", model: "synthetic-model", base_url: "https://synthetic.invalid/v1" }])) }));
  const replies = [
    { queries: [{ keywords: "灯塔", from: null, to: null, source: null }], date_range: null },
    { status: "answer", sentences: [{ text: "排期已记下。", cites: [1] }], queries: [] },
  ];
  globalThis.fetch = (async () => Response.json({
    choices: [{ finish_reason: "stop", message: { content: JSON.stringify(replies.shift()) } }], usage: { prompt_tokens: 5, completion_tokens: 3 },
  })) as unknown as typeof fetch;
  const result = await ask(ctx.db, { question: "灯塔项目排期？", language: "en" }, { dataDir: ctx.dir, llm: { readKey: () => "synthetic-key" } });
  expect(result).toMatchObject({ status: "answered", evidence: [{ record_id: record.id }] });
  expect(ctx.db.db.prepare("SELECT task,tier,ok,input_tokens,output_tokens FROM llm_usage ORDER BY at,id").all()).toEqual([
    { task: "ask", tier: "minute", ok: 1, input_tokens: 5, output_tokens: 3 },
    { task: "ask", tier: "minute", ok: 1, input_tokens: 5, output_tokens: 3 },
  ]);
});

test("问问用界面语言写提示，并带上之前的问答", async () => {
  note("灯塔项目");
  const { calls, deps } = fakeModel([answer([])]);
  await ask(ctx.db, { question: "And the date?", language: "en", history: [{ question: "灯塔项目是什么？", answer: "一个合成项目。" }] }, deps);
  expect(calls[0]!.system).toStartWith("You help the user");
  expect(calls[0]!.prompt).toContain("Q: 灯塔项目是什么？\nA: 一个合成项目。");
  expect(calls[1]!.system).toContain("Answer in English");
});

test("问问的输入校验、HTTP 入口和设备权限", async () => {
  const handler = createHandler({ db: ctx.db, token: ctx.config.token, port: 47620, settings: { dataDir: ctx.dir } });
  const post = (body: unknown) => handler(new Request("http://127.0.0.1:47620/v1/ask", { method: "POST",
    headers: { host: "127.0.0.1:47620", authorization: `Bearer ${ctx.config.token}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  const turn = { question: "合成问题", answer: "合成回答" };
  expect((await post({ question: "灯塔？", history: [turn, turn, turn, turn] })).status).toBe(400);
  expect((await post({ question: "  " })).status).toBe(400);
  expect((await post({ question: "灯塔？", extra: 1 })).status).toBe(400);
  expect((await post({ question: "灯塔？", language: "fr" })).status).toBe(400);
  // 冷却中不调用模型，HTTP 照样给出能显示的结果。
  const until = toLocalIso(Date.now() + 60_000);
  new DistillStore(ctx.db).setState("llm_cooldown", { until, kind: "quota" });
  const response = await post({ question: "灯塔？" });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ status: "error", error: "quota", until, queries: [] });

  expect(operationAccess("view", "ask")).toBe("allow");
  expect(operationAccess("admin", "ask")).toBe("allow");
  expect(operationAccess("collect", "ask")).toBe("deny");
  expect(operationAccess("agent", "ask")).toBe("deny");
  expect(viewerOperation("ask", { question: "灯塔？", history: [], language: "zh" })).toMatchObject({ method: "POST", native: false });
});

test("涉及日期时也按时间线的活动段取证", async () => {
  const record = note("今天和合成同事确认了灯塔项目的验收清单");
  const today = at.slice(0, 10);
  const { calls, deps } = fakeModel([answer([{ text: "今天确认了验收清单。", cites: [1] }])],
    { queries: [{ keywords: "", from: today, to: today, source: null }], date_range: { from: today, to: today } });
  const result = await ask(ctx.db, { question: "我今天做了什么？" }, deps);
  expect(calls[1]!.prompt).toContain("验收清单");
  expect(result).toMatchObject({ status: "answered", evidence: [{ record_id: record.id }], queries: [{ keywords: "", from: today, to: today }] });
});

test("Android Ask contract matches the shared registration", () => {
  const result = Bun.spawnSync(["python3", "android/scripts/generate-ask-contract.py", "--check"]);
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
});

for (const sample of askAnswers) {
  test(`shared Ask answers: ${sample.name}`, () => {
    const evidence = sample.evidence.map((item: { n: number; quote: string; root?: string; version?: string; at?: string }) => ({
      ...item, id: `fixture-${item.n}`, record_id: item.root ?? `fixture-${item.n}`, version_id: item.version ?? `fixture-${item.n}`,
      title: "Fixture", source: "android.audio", t_start: item.at ?? "2026-12-10T16:00:00+08:00",
    }));
    const queries = (sample.keywords ?? ["灯塔"]).map(keywords => ({ keywords, from: null, to: null, source: null }));
    const result = checkAskAnswer(sample.output.sentences, evidence, queries,
      { question: sample.question ?? "", language: sample.language === "en" ? "en" : "zh" }, sample.partial);
    expect(result.queries).toEqual(queries);
    expect<typeof sample.expected>({
      status: result.status,
      sentences: result.status === "answered" ? result.sentences : [],
      evidence: result.status === "answered" ? result.evidence.map(item => item.n) : [],
    }).toEqual(sample.expected);
  });
}

test("a near match alone can only supply its original words", async () => {
  const row = note("藤萝庭院，领取时请带上预约凭证。");
  const query = { keywords:"藤萝庭院 领取时请带上预约平证", from:null, to:null, source:"manual.note" };
  const { calls, deps } = fakeModel([answer([{ text:"带上预约凭证可以领取礼盒和纪念卡。", cites:[1] }])],
    { queries:[query], date_range:null });
  const result = await ask(ctx.db, { question:"藤萝庭院领取时要带什么？", language:"zh" }, deps);
  expect(calls[1]!.prompt).toContain(row.body);
  expect(result).toMatchObject({ status:"answered", sentences:[{ text:"原话是“" + row.body + "”", cites:[1] }] });
});

test("an exact hit confirms a passage regardless of the order of approximate queries", async () => {
  const row = note("藤萝庭院，领取时请带上预约凭证。");
  const partial = { keywords:"藤萝庭院 领取 凭条", from:null, to:null, source:"manual.note" };
  const exact = { ...partial, keywords:"藤萝庭院 领取 预约凭证" };
  for (const queries of [[partial, exact], [exact, partial]]) {
    const expected = { text:"请携带预约凭证前往领取。", cites:[1] };
    const { deps } = fakeModel([answer([expected])], { queries, date_range:null });
    const result = await ask(ctx.db, { question:"藤萝庭院领取时要带什么？", language:"zh" }, deps);
    expect(result).toMatchObject({ status:"answered", sentences:[expected], evidence:[{ record_id:row.id }] });
  }
});

for (const sample of compounds) {
  test("compound recovery: " + sample.question, async () => {
    const target = note(sample.body);
    note(sample.body + "私密批注", { sensitivity: "private" });
    note("隔壁会场的失物、道具、海报和退票都送西门。");
    const query = (keywords: string) => ({ keywords, from: null, to: null, source: "manual.note" });
    const { calls, deps } = fakeModel([
      ...(sample.more ? [answer([], "need_more", sample.more.map(query))] : []),
      answer([{ text: "都在西门。", cites: [1] }]),
    ], { queries: sample.queries.map(query), date_range: null });
    const result = await ask(ctx.db, { question: sample.question, language: "zh" }, deps);
    expect(result.queries.map(q => q.keywords)).toEqual([
      ...sample.queries, ...sample.more ?? [], ...sample.fallback ? [sample.fallback] : [],
    ]);
    expect(calls.length).toBe(sample.more ? 3 : 2);
    for (const call of calls) {
      expect(call.prompt).not.toContain("私密批注");
      expect(call.prompt).not.toContain("隔壁会场");
    }
    if (sample.fallback || sample.strict) {
      expect(result).toMatchObject({ status: "answered", evidence: [{ record_id: target.id }] });
      if (sample.fallback) expect(result).toMatchObject({ sentences: [{ text: "原话是“" + sample.body + "”", cites: [1] }] });
    } else expect(result.status).toBe("not_found");
  });
}

const shortScope = { from: "2026-02-14T00:00:00+08:00", to: "2026-02-14T23:59:59+08:00", source: "manual.note", time_zone: "Asia/Shanghai" };
const termQuery = (keywords: string) => ({ keywords, from: null, to: null, source: null });

for (const item of [
  { term: "校车通行证", hint: "领取", key: "校车通行证", question: "要带什么？", fact: "校车证要带上照片。", wrong: "校车证件包在前台。" },
  { term: "自助打票机", hint: "维修", key: "自助机", question: "出了故障怎么办？", fact: "自助机报错请找值班员。", wrong: "自助机房在北侧。" },
]) {
  test("简称补查仅替换已有空结果的细化条件，并保留原话 " + item.term, async () => {
    const row = { t_start: shortScope.from }, title = "望江学园", text = title + "，" + item.fact;
    const target = note(text, row);
    note("其他场地，" + text, row);
    note(title + "，" + item.wrong, row);
    note(text + "不同来源", { ...row, source: "manual.agent" });
    note(text + "私密", { ...row, sensitivity: "private" });
    note(text + "隔日", { t_start: "2026-02-15T00:00:00+08:00" });
    const first = [title + " " + item.term.slice(2), title + " " + item.hint, title + " 规则", title + " 咨询"];
    const more = [title + " 规则 详解", title + " " + item.term + " " + item.hint, title + " 咨询 细则", title + " 解答"];
    const { calls, deps } = fakeModel([answer([], "need_more", more.map(termQuery)),
      answer([{ text: "管理员规定所有人缴纳二百元。", cites: [1] }])],
      { queries: first.map(termQuery), date_range: null });
    const result = await ask(ctx.db, { question: title + "，" + item.term + item.question, scope: shortScope }, deps);
    expect(result).toMatchObject({ status: "answered", sentences: [
      { text: "原话是“" + text + "”", cites: [1] },
      ...(item.key === item.term ? [{ text: "只核对了部分原文，无法确认完整结果。", cites: [1] }] : []),
    ], evidence: [{ record_id: target.id, quote: text }] });
    expect(result.queries.map(q => q.keywords)).toEqual([...first, ...more.with(1, title + " " + item.key)]);
    expect(calls).toHaveLength(3);
    expect(calls[2]!.prompt.match(/^\[\d+\] /gm)).toHaveLength(1);
  });
}

test("简称补查不能省略用户条件、日期、否定词，也不能推测其他设备或事项", async () => {
  note("望江学园，校车证要带上照片。", { t_start: shortScope.from });
  note("望江学园，自助机报错请找值班员。", { t_start: shortScope.from });
  for (const [term, hint, request] of [
    ["校车通行证", "补办", "如何补办？"],
    ["校车通行证", "周六", "是否发放？"],
    ["校车通行证", "不能", "如何申领？"],
    ["校车通行证", "2026", "如何申领？"],
    ["自助打票机", "检修", "在哪里？"],
    ["自助二号机", "检修", "故障时怎么办？"],
  ] as const) {
    const first = ["望江学园 " + term.slice(2), "望江学园 " + hint];
    const more = ["望江学园 " + term + " " + hint];
    const { deps } = fakeModel([answer([], "need_more", more.map(termQuery)), answer([])],
      { queries: first.map(termQuery), date_range: null });
    const result = await ask(ctx.db, { question: "望江学园，" + term + request, scope: shortScope }, deps);
    expect(result.queries.map(q => q.keywords)).toEqual([...first, ...more]);
    expect(result.status).toBe("not_found");
  }
});

for (const [item, question, wrong, valid] of [
  ["自助取号机", "故障怎么处理？", "自助机房故障请联系自助机房的维护人员。", "自助机出现故障请到一楼。"],
  ["自助存款机", "报错怎么办？", "自助机房出了故障。", "自助机房的存款机报错请联系值班员。"],
  ["停车许可证", "要带什么？", "停车证件袋有带扣款。", "停车证原件记得带好。"],
  ["进场登记表", "在哪里？", "进场表演安排在东门。", "进场表演前，进场登记表放在前台。"],
] as const) {
  test("完整题头和相同动作不能让另一个名词变成所问物品 " + item, async () => {
    const title = "云溪学舍";
    const record = (value: string) => note(title + "，" + value, { t_start: shortScope.from });
    record(wrong);
    async function lookup(claim: string) {
      const { deps } = fakeModel([answer([], "need_more", [termQuery(title)]),
        answer([{ text: claim, cites: [1] }])], {
        queries: [termQuery(title + " " + item), termQuery(title + " " + item.slice(0, 2))], date_range: null,
      });
      return await ask(ctx.db, { question: title + "，" + item + question, scope: shortScope }, deps);
    }
    expect((await lookup(wrong)).status).toBe("not_found");
    const good = record(valid);
    const hit = await lookup(valid);
    expect(hit.status).toBe("answered");
    if (hit.status === "answered") expect(hit.evidence.map(r => r.record_id)).toEqual([good.id]);
  });
}

test("同题头下的近似原话不夹入其他场地的转述，精确查找仍保留转述", async () => {
  const title = "望江学园", text = title + "，自助机报错请联系窗口。", nested = "其他场地，" + text;
  note(text, { t_start: shortScope.from });
  note(nested, { t_start: shortScope.from });
  for (const exact of [false, true]) {
    const { calls, deps } = fakeModel([answer([])],
      { queries: [termQuery(title + (exact ? " 联系" : " 联系 疑问"))], date_range: null });
    await ask(ctx.db, { question: title + "，自助打印机如何处理？", scope: shortScope }, deps);
    expect(calls[1]!.prompt).toContain(text);
    expect(calls[1]!.prompt.includes(nested)).toBe(exact);
  }
});

for (const item of [
  { question: "栖云书展，图书寄存如何办理？", queries: ["栖云书展 图书寄存", "栖云书展 图书 暂存"],
    more: ["栖云书展 图书 保管", "栖云书展 图书寄放"], key: "寄存", fact: "寄存在南门，请留好小票。" },
  { question: "栖云书展，展台布置交给谁？", queries: ["栖云书展 展台布置", "栖云书展 布置 责任人"],
    more: ["栖云书展 展台搭建"], key: "展台", fact: "展台由木工组负责。" },
  { question: "栖云书展，排练室顺序呢？", queries: ["栖云书展 排练室", "排练室 顺序", "栖云书展 排练间"],
    more: ["排练室 次序"], key: "排练", fact: "排练先大班再小班。" },
]) {
  test("同一天两轮无结果时，复用不同写法都能辨认的问句成分，只引用同一标题下的原话：" + item.key, async () => {
    const row = { t_start: shortScope.from }, text = "栖云书展，" + item.fact;
    const target = note(text, row);
    note("白桦书展，栖云书展曾来参观。" + item.fact, row);
    note("栖云书展，安排在大厅。", { ...row, title: item.key });
    note("栖云书展，" + item.key + "器的配件放在北侧。", row);
    note("栖云书展，庆功会之前另有一轮" + item.key + "。", row);
    note("栖云书展，私密。" + item.fact, { ...row, sensitivity: "private" });
    note("栖云书展，另一天。" + item.fact, { t_start: "2026-02-15T00:00:00+08:00" });
    note("栖云书展，另一个来源。" + item.fact, { ...row, source: "manual.agent" });
    const { calls, deps } = fakeModel([answer([], "need_more", item.more.map(termQuery)),
      answer([{ text: "规定都交给前台处理。", cites: [1] }])],
      { queries: item.queries.map(termQuery), date_range: null });
    const result = await ask(ctx.db, { question: item.question, scope: shortScope }, deps);
    expect(result).toMatchObject({ status: "answered", sentences: [{ text: "原话是“" + text + "”", cites: [1] }],
      evidence: [{ record_id: target.id, quote: text }] });
    expect(calls).toHaveLength(3);
    expect(calls[1]!.prompt).not.toContain(item.fact);
    expect(calls[2]!.prompt.match(/^\[\d+\] /gm)).toHaveLength(1);
    expect(result.queries.at(-1)).toMatchObject({ keywords: "栖云书展 " + item.key, source: "manual.note",
      from: "2026-02-13T16:00:00.000Z", to: "2026-02-14T15:59:59.000Z" });
  });
}

test("不因标题相同而放宽事项、否定、日期、重点选区或用满的补查额度", async () => {
  for (const word of ["图书", "寄存", "退货", "退款", "排练", "管理"]) {
    note("栖云书展，" + word + "事项与本题无关。", { t_start: shortScope.from });
  }
  const wide = { ...shortScope, from: "2026-02-13T23:59:59+08:00" };
  for (const { question, queries, more, scope = shortScope } of [
    { question: "栖云书展，道具管理如何？", queries: ["栖云书展 道具管理"], more: ["栖云书展 存放"] },
    { question: "栖云书展，禁止退货吗？", queries: ["栖云书展 禁止退货", "栖云书展 禁止 规则"], more: ["禁止办理"] },
    { question: "栖云书展，退款两次吗？", queries: ["栖云书展 退款两次", "栖云书展 两次 限制"], more: ["退款流程 限制"] },
    { question: "栖云书展，排练室安排呢？", queries: ["栖云书展 排练室", "栖云书展 排练间"], more: ["场次"], scope: wide },
    { question: "栖云书展，排练室安排呢？", queries: ["栖云书展 排练室", "栖云书展 排练间"], more: ["场次", "预订", "次序", "轮班"] },
    { question: "栖云书展，排练室安排呢？", queries: ["栖云书展 排练室", "栖云书展 排练间"], more: ["已取消"], scope: { ...shortScope, marked_only: true } },
  ]) {
    const { calls, deps } = fakeModel([answer([], "need_more", more.map(termQuery)), answer([{ text: "前台", cites: [1] }])],
      { queries: queries.map(termQuery), date_range: null });
    const result = await ask(ctx.db, { question, scope }, deps);
    expect(result.status).toBe("not_found");
    expect(calls).toHaveLength(2);
    expect(result.queries.length).toBeLessThanOrEqual(queries.length + 4);
  }
});

test("同日按标题补查时为下一页更贴题的原话留位置，最多六条，单字接近不能变成结论", async () => {
  const add = (body: string, minute: number, extra = {}) => note("云山琴行，" + body, {
    t_start: new Date(Date.parse(shortScope.from) + minute * 60_000).toISOString(), ...extra,
  });
  add("琴和外衣的事还在讨论，没定下来。", 0);
  const target = add("可以借走备用弓，限当天归还。", 1);
  for (let i = 2; i <= 7; i++) add("新书到了，放在西边书架第" + i + "格。", i);
  add("私密对照，可以借走备用弓。", 8, { sensitivity: "private" });
  add("异源对照，可以借走备用弓。", 9, { source: "manual.agent" });
  add("跨日对照，可以借走备用弓。", 1450);
  const { calls, deps } = fakeModel([answer([], "need_more", [termQuery("云山琴行")]),
    answer([{ text: "已经确定可以带回家一个月。", cites: [6] }])],
    { queries: ["云山琴行 借琴", "云山琴行 外带"].map(termQuery), date_range: null });
  const result = await ask(ctx.db, { question: "云山琴行，可以往外借琴吗？", scope: shortScope }, deps);
  expect(calls).toHaveLength(3);
  const prompt = calls[2]!.prompt;
  expect(prompt.match(/^\[\d+\] /gm)).toHaveLength(6);
  expect(prompt).toContain("可以借走备用弓");
  expect(prompt).toContain("第7格");
  expect(prompt).not.toContain("还在讨论");
  expect(prompt).not.toContain("对照");
  expect(result.queries.map(q => q.keywords)).toEqual(["云山琴行 借琴", "云山琴行 外带", "云山琴行"]);
  expect(result).toMatchObject({ status: "answered", evidence: [{ record_id: target.id }] });
  expect(JSON.stringify(result)).not.toContain("一个月");
});

test("后页只有复合词里碰巧相同的字时，保留较新的第六条", async () => {
  const add = (body: string, minute: number) => note("白鹭码头，" + body, {
    t_start: new Date(Date.parse(shortScope.from) + minute * 60_000).toISOString(),
  });
  add("驳船进港要先接电话。", 0);
  add("短途车每半小时一班。", 1);
  for (let i = 2; i <= 6; i++) add("轮值表贴在第" + i + "号窗口。", i);
  const { calls, deps } = fakeModel([answer([], "need_more", [termQuery("白鹭码头")]), answer([])],
    { queries: ["白鹭码头 接驳", "白鹭码头 巴士"].map(termQuery), date_range: null });
  await ask(ctx.db, { question: "白鹭码头，接驳车多久来一趟？", scope: shortScope }, deps);
  const prompt = calls[2]!.prompt;
  expect(prompt.match(/^\[\d+\] /gm)).toHaveLength(6);
  expect(prompt).toContain("短途车每半小时一班");
  expect(prompt).not.toContain("驳船进港");
});

for (const sample of askLookups) {
  test('shared Ask lookup: ' + sample.name, async () => {
    let i = 0;
    for (const group of sample.groups) for (let j = 0; j < group.count; j++) {
      note(group.text.replace("【长段】", "说明".repeat(350)) + j, {
        t_start: toLocalIso(Date.parse(at) - 1000 * i++), sensitivity: "private" in group && group.private ? "private" : "normal",
      });
    }
    const query = (keywords: string) => ({ keywords, from: null, to: null, source: null });
    const { calls, deps } = fakeModel([
      ...(sample.more.length ? [answer([], "need_more", sample.more.map(query))]
        : sample.decisionLookup ? [answer([{ text: sample.claim ?? "折页用蓝色。", cites: [1] }])] : []),
      answer([{ text: sample.answer ?? "黛青色", cites: [sample.count] }]),
    ], { queries: sample.queries.map(query), date_range: null });
    const result = await ask(ctx.db, { question: sample.question ?? "折页用什么颜色？" }, deps);
    expect(calls).toHaveLength(sample.more.length || sample.decisionLookup ? 3 : 2);
    if (sample.checkedMore) expect(result.queries.map(q => q.keywords)).toEqual([...sample.queries, ...sample.checkedMore]);
    if (sample.decisionLookup) {
      expect(calls[1]!.prompt).not.toContain(sample.answer ?? "黛青色");
      expect(result.queries.map(q => q.keywords)).toEqual([...sample.queries, ...sample.more, sample.decisionLookup]);
    }
    const prompt = calls.at(-1)!.prompt;
    expect(prompt).not.toContain("私密内容");
    for (const term of sample.expected) expect(prompt).toContain(term);
    expect(prompt.match(/^\[\d+\] /gm)).toHaveLength(sample.count);
    expect(result).toMatchObject({ status: "answered", evidence: [{ n: sample.count, quote: expect.stringContaining(sample.answer ?? "黛青色") }] });
    if (sample.groups.some(group => group.text.includes("【长段】"))) {
      const row = ctx.db.db.prepare("SELECT args FROM agent_reads WHERE kind='ask'").get() as { args: string };
      expect(JSON.parse(row.args).record_result_count).toBe(1);
    }
  });
}

test("问问还有下一页时只核对样本记录数，不把样本数说成寄件总数", async () => {
  for (let i = 0; i < 7; i++) note("灯塔寄出校样。", { t_start: toLocalIso(Date.parse(at) - i * 86_400_000) });
  const { calls, deps } = fakeModel([answer([{ text: "一共寄了 6 份。", cites: [1] }])]);
  const result = await ask(ctx.db, { question: "灯塔一共寄了多少份校样？" }, deps);
  expect(calls[1]!.prompt).toContain("本次只核对了部分原文");
  expect(result).toMatchObject({ status: "answered",
    sentences: [
      { text: "原话是“灯塔寄出校样。”", cites: [1] },
      { text: "本次核对了 6 条不同的原始记录，不能据此确定实际总数。", cites: [1, 2, 3] },
    ] });
});

test("自动补查无新证据不重复调用模型，补查已满四组时不另开一轮", async () => {
  const draft = "灯塔折页暂拟用蓝色。";
  note(draft);
  const q = (keywords: string) => ({ keywords, from: null, to: null, source: "manual.note" });
  const plan = { queries: [q("灯塔折页 暂拟 蓝色")], date_range: null };
  for (const more of [[], ["试印", "样张", "色卡", "油墨"]]) {
    const { calls, deps } = fakeModel([
      ...(more.length ? [answer([], "need_more", more.map(q))] : []),
      answer([{ text: "灯塔折页用蓝色。", cites: [1] }]),
    ], plan);
    const result = await ask(ctx.db, { question: "灯塔折页用什么颜色？" }, deps);
    expect(calls.length).toBe(more.length ? 3 : 2);
    expect(result.queries.slice(1)).toEqual((more.length ? more : ["灯塔折页"]).map(q));
    expect(result).toMatchObject({ status: "answered", sentences: [
      { text: "只查到当时的说法，未找到定论。原话是“" + draft + "”", cites: [1] },
    ] });
  }
});
