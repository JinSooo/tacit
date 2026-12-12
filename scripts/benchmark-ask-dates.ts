// Ask issue 06: a date that only describes the thing asked about must not narrow the record time.
// Plan-only check with synthetic questions and an empty temporary Hub. It calls a real model through
// the signed-in Codex CLI (subscription), so run it only for an explicit model measurement:
//   TZ=Asia/Taipei bun scripts/benchmark-ask-dates.ts /tmp/unique-file.jsonl
// "open" cases need at least one keyword query without a start date; "dated" cases need a query
// covering the day the words were said. 2026-12-12 baseline: 9/17 before the prompt change, 17/17 after.
import { appendFileSync } from "node:fs";
import { ask, PLAN_SCHEMA } from "../hub/src/ask.ts";
import { setup } from "../hub/test/helpers.ts";
import { codex } from "./benchmark-synthetic-model.ts";

const [out] = Bun.argv.slice(2);
if (!out || Bun.argv.length !== 3) throw new Error("usage: bun scripts/benchmark-ask-dates.ts <out.jsonl>");

// Friday 2026-06-12, 10:00 Asia/Taipei.
const now = Date.parse("2026-06-12T10:00:00+08:00");
type Case = { id: string; question: string; language: "zh" | "en"; expect: "open" | "dated"; day?: string; history?: { question: string; answer: string }[] };
const cases: Case[] = [
  { id: "o1", question: "周三的例汤定了哪一种？", language: "zh", expect: "open" },
  { id: "o2", question: "说好周一公布下周班次，现在改到哪天了？", language: "zh", expect: "open" },
  { id: "o3", question: "下周二的团建去哪儿？", language: "zh", expect: "open" },
  { id: "o4", question: "明天的分享会几点开始？", language: "zh", expect: "open" },
  { id: "o5", question: "6 月 20 日的展会展位定在哪了？", language: "zh", expect: "open" },
  { id: "o6", question: "下周一的会议议程定了吗？", language: "zh", expect: "open" },
  { id: "o7", question: "What soup did we pick for Wednesday?", language: "en", expect: "open" },
  { id: "o8", question: "Where is next Tuesday's offsite?", language: "en", expect: "open" },
  { id: "d1", question: "我周三说了什么？", language: "zh", expect: "dated", day: "2026-06-10" },
  { id: "d2", question: "昨天开会定了什么？", language: "zh", expect: "dated", day: "2026-06-11" },
  { id: "d3", question: "今天录音里提到预算了吗？", language: "zh", expect: "dated", day: "2026-06-12" },
  { id: "d4", question: "6 月 8 日的会上决定了什么？", language: "zh", expect: "dated", day: "2026-06-08" },
  { id: "d5", question: "周一的会上决定了什么？", language: "zh", expect: "dated", day: "2026-06-08" },
  { id: "d6", question: "What did I say yesterday?", language: "en", expect: "dated", day: "2026-06-11" },
  { id: "d7", question: "What did we decide in Monday's meeting?", language: "en", expect: "dated", day: "2026-06-08" },
  { id: "f1", question: "那周三的呢？", language: "zh", expect: "open",
    history: [{ question: "周二的例汤定了哪一种？", answer: "定了番茄蛋花汤。" }] },
  { id: "f2", question: "那天还说了什么？", language: "zh", expect: "dated", day: "2026-06-10",
    history: [{ question: "我周三说了什么？", answer: "周三提到要换供应商。" }] },
];

let passed = 0;
async function run(c: Case) {
  const ctx = setup();
  let plan: unknown;
  try {
    const model = { async complete(req: { schema: unknown; prompt: string; system: string }) {
      if (req.schema === PLAN_SCHEMA) {
        const { data } = await codex(req as never);
        plan = data;
        return { ok: true, data };
      }
      return { ok: true, data: { status: "answer", sentences: [], queries: [] } };
    } };
    await ask(ctx.db, { question: c.question, history: c.history ?? [], language: c.language },
      { dataDir: ctx.dir, model: model as never, now: () => now });
  } finally { ctx.cleanup(); }
  const p = plan as { queries: { keywords: string; from: string | null; to: string | null }[]; date_range: unknown };
  const open = p.queries.some(q => q.keywords && q.from === null);
  const dated = !!c.day && p.queries.some(q => (q.from ?? "") <= c.day! && (q.to ?? "9999") >= c.day! && q.from !== null);
  const pass = c.expect === "open" ? open : dated;
  const row = { id: c.id, expect: c.expect, pass, question: c.question, plan };
  appendFileSync(out, JSON.stringify(row) + "\n");
  if (pass) passed++;
  console.log(`${pass ? "PASS" : "FAIL"} ${c.id} ${c.question} → ${JSON.stringify(p.queries.map(q => [q.keywords, q.from, q.to]))} range=${JSON.stringify(p.date_range)}`);
}

for (let i = 0; i < cases.length; i += 4) await Promise.all(cases.slice(i, i + 4).map(run));
console.log(`${passed}/${cases.length} passed`);
if (passed !== cases.length) process.exitCode = 1;
