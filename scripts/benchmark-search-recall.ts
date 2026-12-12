// Offline wiring check by default. --codex runs 10 batches of 10 synthetic plans on a subscription.
// --followup uses a separate set and allows one real request for more evidence after a miss.
// Measure whether evidence reaches the answer prompt. Do not score the answer itself.
import { strict as assert } from "node:assert";
import Ajv from "ajv";
import { ask, PLAN_SCHEMA } from "../hub/src/ask.ts";
import type { LLMRequest } from "../hub/src/llm/types.ts";
import { fixture, setup } from "../hub/test/helpers.ts";
import { codex } from "./benchmark-synthetic-model.ts";

const live = Bun.argv[2] === "--codex";
const followup = Bun.argv.at(-1) === "--followup";
assert(Bun.argv.length === 2 + Number(live) + Number(followup),
  "usage: bun scripts/benchmark-search-recall.ts [--codex] [--followup]");
const subjects = followup
  ? ["河岸展演","浮桥剧场","田野音乐会","白塔市集","竹影讲座","灯船巡演","山谷读书会","涟漪巡展","丛林沙龙","月台茶会"]
  : ["云帆图册","石榴展板","回廊标牌","蜂房地图","柚木书签","夜市海报","橙花菜单","白鹭卡片","小溪日历","龙井折页"];
const facts = followup ? [
  ["彩排", "彩排几点开始", "彩排改到下午四点，上午不走台。"],
  ["售票", "售票在哪个平台", "售票只在场馆的小程序开放。"],
  ["背景", "舞台背景定了什么颜色", "舞台背景最后选了浅青。"],
  ["拍照", "这次还可以拍照吗", "允许拍照，不能开闪光灯。"],
  ["主持", "这次换谁主持", "临时改由阿栗主持。"],
  ["撤场", "结束后何时清空现场", "撤场截止时间是晚上九点半。"],
  ["雨天", "碰上下雨怎么办", "雨天改去二层长廊，原班人马照常。"],
  ["停车", "开车来的要把车放哪儿", "停车统一安排在北区地库。"],
  ["字幕", "听不见声音的观众如何看懂", "会在两侧屏幕提供实时字幕。"],
  ["失物", "东西丢了去哪里找", "失物统一交东门值班室。"],
] as const : [
  ["打样", "打样进展怎么样", "打样通过，留样已入库。"],
  ["装箱", "现在装箱要求是什么", "装箱时每层加两块隔板。"],
  ["收货", "这次是谁收货", "收货人已换成小岩。"],
  ["交货", "后来改到哪天交货", "不再是周五，交货日改成下周一。"],
  ["纸张", "最后选了什么纸张", "纸张定为无光铜版纸。"],
  ["缺货", "哪样东西供应不上", "深绿色丝带缺货，预计周二有货。"],
  ["封面", "正面印的图案改了吗", "封面撤下方格，改用水纹。"],
  ["签收", "第一批实际到了多少", "仓库已签收头一批共两百份。"],
  ["物流", "这回是怎么运过去的", "物流已确认走铁路。"],
  ["验收", "为什么还不能算做完", "验收还差最后一道防水检查。"],
] as const;
const ctx = setup();
const hidden = "本次范围外的合成对照";
const start = Date.parse(followup ? "2026-10-13T00:00:00Z" : "2026-09-22T00:00:00Z");
const at = (hour: number) => new Date(start + hour * 3600000).toISOString();
const now = Date.parse(at(49));
const scope = { source: "manual.note", from: at(-12), to: at(24), time_zone: "Asia/Taipei" };
const seed = () => subjects.flatMap((subject, i) => facts.map(([keyword, question, change], j) => {
  const hour = (j + i * 3) % 10;
  const note = (body: string, h: number, restricted = false) =>
    fixture({ source: "manual.note", title: subject, body, t_start: at(h), sensitivity: restricted ? "private" : "normal" });
  const target = note(subject + "，" + change, hour + 1);
  const records = [note(subject + "的" + keyword + "安排还在商量。", -hour - 1), target,
    note(hidden + "。" + change, hour + 12, true), note(hidden + "。" + change, hour + 25)];
  assert.equal(ctx.db.ingest(records).accepted, records.length);
  return { i, j, subject, keyword, question: subject + "，" + question + "？", target };
}));

let calls = 0, retries = 0, requested = 0, input = 0, output = 0;
const firstMiss: string[] = [];
const missing: string[] = [];
async function batch(batch: ReturnType<typeof seed>) {
  // The planner sees questions only. No expected answers, retrieval hints or database access.
  const requests: LLMRequest[] = [];
  const plans = Promise.withResolvers<Record<string, unknown>>();
  const measure = async (item: ReturnType<typeof seed>[number], n: number) => {
    let seen = false, round = 0;
    const label = item.subject + "·" + item.keyword;
    const result = await ask(ctx.db, { question: item.question, language: "zh", scope }, {
      dataDir: ctx.dir, now: () => now, model: { async complete<T>(req: LLMRequest) {
        if (req.schema === PLAN_SCHEMA) {
          requests[n] = req;
          return { ok: true as const, data: (await plans.promise)["q"+n] as T, ms: 0 };
        }
        assert(!req.prompt.includes(hidden), "Out-of-scope evidence entered the prompt");
        seen ||= req.prompt.includes(item.target.body!);
        if (++round === 1 && !seen) {
          firstMiss.push(label);
          if (live && followup) {
            // No answer key, grading feedback or other questions go into this request.
            assert(++retries <= 30, "Follow-up budget exhausted");
            const { data, usage } = await codex(req);
            assert(new Ajv({ strict: false }).validate(req.schema, data));
            input += usage.input_tokens;
            output += usage.output_tokens;
            if ((data as { status: string }).status === "need_more") requested++;
            return { ok: true as const, data: data as T, ms: 0 };
          }
        }
        return { ok: true as const, data: { status: "answer", sentences: [], queries: [] } as T, ms: 0 };
      } },
    });
    assert.notEqual(result.status, "error");
    if (!seen) {
      missing.push(label);
      if (live) console.log(JSON.stringify({ miss: label, round, queries: result.queries.map(q => q.keywords) }));
    }
  };
  const measured = Promise.allSettled(batch.map(measure));
  try {
    assert.equal(requests.filter(Boolean).length, batch.length);
    const fields = requests.map((_, n) => "q" + n);
    const obj = (pick: (n: number) => unknown) => Object.fromEntries(fields.map((field,n) => [field, pick(n)]));
    const schema = { type: "object", required: fields, additionalProperties: false, properties: obj(() => PLAN_SCHEMA) };
    if (live) {
      assert(++calls <= 10);
      const req = { schema, system: requests[0]!.system + "\n输入的每一项均是独立问题。为每项单独生成上述计划，按输入的编号分别返回。不要在问题间借用信息。",
        prompt: JSON.stringify(obj(n => requests[n]!.prompt)) };
      const { data, usage } = await codex(req);
      input += usage.input_tokens;
      output += usage.output_tokens;
      assert(new Ajv({ strict: false }).validate(schema, data));
      plans.resolve(data);
    } else {
      plans.resolve(obj(n => ({ queries: [{ keywords: batch[n]!.subject + " " + batch[n]!.keyword,
        from: null, to: null, source: null }], date_range: null })));
    }
  } catch (error) {
    plans.reject(error);
    await measured;
    throw error;
  }
  for (const row of await measured) if (row.status === "rejected") throw row.reason;
}

// Reproduce the observed compound-word miss separately from the live score. Count all material
// sent to the answer prompt, including anything picked up by a shorter but less specific query.
async function compareFragments(cases: ReturnType<typeof seed>) {
  const examples = cases.filter(c => c.keyword === "失物");
  for (const term of ["失物招领", "失物", ""]) {
    let found = 0, excerpts = 0;
    for (const item of examples) {
      const keywords = (item.subject + " " + term).trim();
      const result = await ask(ctx.db, { question: item.question, language: "zh", scope }, {
        dataDir: ctx.dir, now: () => now, model: { async complete<T>(req: LLMRequest) {
          if (req.schema === PLAN_SCHEMA) return { ok: true as const, data: {
            queries: [{ keywords, from: null, to: null, source: null }], date_range: null,
          } as T, ms: 0 };
          assert(!req.prompt.includes(hidden));
          if (req.prompt.includes(item.target.body!)) found++;
          excerpts += req.prompt.match(/^\[\d+\] \d{4}-\d{2}-\d{2} /gm)?.length ?? 0;
          return { ok: true as const, data: { status: "answer", sentences: [], queries: [] } as T, ms: 0 };
        } },
      });
      assert.notEqual(result.status, "error");
    }
    console.log(JSON.stringify({ control: term || "subject only", total: examples.length, found, excerpts }));
  }
}

try {
  const cases = seed();
  for (let i = 0; i < 10; i++) {
    await batch(cases.filter(c => (c.i + c.j) % 10 === i));
    console.log(JSON.stringify({ finished: (i + 1) * 10, calls, retries }));
  }
  if (live) console.log(JSON.stringify({ total: cases.length, found: cases.length - missing.length,
    firstMiss, retries, requested, missing, input, output }));
  else {
    assert.deepEqual(missing, [], "Direct controls must reach each matching excerpt");
    if (followup) await compareFragments(cases);
    console.log("Offline controls only. No model score.");
  }
} finally { ctx.cleanup(); }
