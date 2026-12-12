// Run on the baseline: bun scripts/benchmark-ask-holdout.ts --codex /tmp/unique-file.jsonl
// Run on either checkout: bun scripts/benchmark-ask-holdout.ts --replay /tmp/unique-file.jsonl
// Default or --control NEW_FILE runs offline wiring checks.
// --codex-answers NEW_FILE uses saved plans, records each live answer and checks references for manual review.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import Ajv from "ajv";
import { ask, PLAN_SCHEMA, ANSWER_SCHEMA, type AskQuery } from "../hub/src/ask.ts";
import contract from "../hub/src/ask-contract.json";
import type { LLMRequest } from "../hub/src/llm/types.ts";
import { fixture, setup } from "../hub/test/helpers.ts";
import { codex, type Usage } from "./benchmark-synthetic-model.ts";
import { runAnswers } from "./benchmark-ask-answers.ts";
import topics from "./fixtures/ask-holdout.json";

const [mode = "offline", file] = Bun.argv.slice(2);
assert(mode === "offline" ? Bun.argv.length === 2 :
  ["--codex", "--control", "--resume", "--replay", "--codex-answers"].includes(mode) && file && Bun.argv.length === 4,
  "usage: bun scripts/benchmark-ask-holdout.ts [--codex NEW_FILE | --resume FILE | --replay FILE | --control NEW_FILE | --codex-answers NEW_FILE]");
const live = mode === "--codex" || mode === "--resume";
const replay = mode === "--replay";
const dates = ["2026-07-16", "2026-07-24"];
const tags = ["literal", "compound", "compound", "paraphrase", "revision"];
const cases = topics.flatMap((topic, i) => topic.map(([subject, wording, fact, key], j) => {
  const id = i * 5 + j;
  const day = dates[i % 2];
  const at = (minute: number) => new Date(Date.parse(day + "T00:00:00+08:00") + minute * 60_000).toISOString();
  return { id, subject, question: subject + "，" + wording, fact, key, tag: tags[j], at, day,
    scope: { source: "manual.note", from: at(0), to: at(1439), time_zone: "Asia/Taipei" } };
}));
type Case = typeof cases[number];
type Plan = { queries: AskQuery[]; date_range: { from: string; to: string } | null };
type Output = { status: "answer" | "need_more"; queries: AskQuery[]; sentences: unknown[] };
type Sample = { id: number; plan: Plan; reply?: Output; prompts: string[][] };
type Entry = { batch: number; plans: Plan[]; usage?: Usage } | { row: Sample; usage?: Usage };
const ajv = new Ajv({ strict: false });
const validPlan = ajv.compile(PLAN_SCHEMA), validOutput = ajv.compile(ANSWER_SCHEMA);
const digest = createHash("sha256").update(JSON.stringify({ version: 1, dates, topics })).digest("hex");
const batches = Array.from({ length: 10 }, (_, batch) => cases.filter(item =>
  (Math.floor(item.id / 5) + 2 * (item.id % 5)) % 10 === batch));
assert.equal(cases.length, 100);
assert.equal(new Set(cases.map(c => c.question)).size, cases.length);
for (const group of batches) {
  assert.equal(group.length, 10);
  assert.equal(new Set(group.map(c => c.subject)).size, 10);
}

const ctx = setup();
const allowed = new Map<string, { label: string; day: string }>();
const marker = "越界对照";
function seed() {
  const records = cases.flatMap(c => {
    const { id, subject, key, at, day } = c;
    const note = (minute: number, text: string, label?: string, source = "manual.note", hidden = false) => {
      const body = subject + "，" + text;
      if (label) {
        assert(!allowed.has(body));
        allowed.set(body, { label, day });
      }
      return fixture({ source, title: subject, t_start: at(minute), body, capture: { method: "manual" },
        sensitivity: hidden ? "private" : "normal" });
    };
    assert(c.fact.includes(key));
    const rows = [
      note(480 + id, key + "的事还在讨论，没定下来。", "old" + id),
      // Rotate the target's position within each topic. A subject-only query should not always win.
      note(660 + (id * 37) % 101, c.fact, "t" + id),
      note(970 + id, marker + "私密。" + c.fact, undefined, "manual.note", true),
      note(1470 + id, marker + "日期。" + c.fact),
      note(1120 + id, marker + "来源。" + c.fact, undefined, "manual.agent"),
    ];
    if (id % 5 === 0) rows.push(
      note(785 + id, "共享文件夹里的照片已分好类。", "noise" + id),
      note(890 + id, "这个月的花销已经核对过。", "extra" + id));
    return rows;
  });
  assert.equal(ctx.db.ingest(records).accepted, records.length);
}

// Interpret only numbered evidence sections. The question, query words and title never count as hits.
// Reject leakage before any follow-up request can send the uncontrolled material to a model.
function inspect(prompt: string, item: Case) {
  const p = contract.prompts.zh;
  const body = prompt.split("\n" + p.evidence + "\n")[1];
  assert(body && !prompt.includes(marker), "Scope marker leaked or evidence header missing for " + item.id);
  const blocks = body.split("\n\n");
  assert([p.finalRound, p.moreAllowed].includes(blocks.pop()!));
  if (blocks.length === 1 && blocks[0] === p.noEvidence) return [];
  return blocks.map((block, index) => {
    const [header, text, ...rest] = block.split("\n");
    const row = allowed.get(text);
    assert(row && row.day === item.day && rest.length === 0 &&
      header.startsWith("[" + (index + 1) + "] " + item.day + " ") &&
      header.includes(" · manual.note · "), "Unrecognized or out-of-scope evidence for " + item.id);
    return row.label;
  });
}
const stop: Output = { status: "answer", sentences: [], queries: [] };
const query = (keywords: string): AskQuery => ({ keywords, from: null, to: null, source: null });
const direct = (item: Case) => query(item.subject + " " + item.key);
const hit = (id: number, evidence: string[]) => evidence.includes("t" + id);
const plannerRequests = new Map<number, LLMRequest>();
let budget = 30;
async function measure(item: Case, plan: Plan, baseline?: Sample, control = false) {
  const row: Sample = { id: item.id, plan, prompts: [] };
  let usage: Usage | undefined;
  const result = await ask(ctx.db, { question: item.question, scope: item.scope, language: "zh" }, {
    dataDir: ctx.dir, now: () => Date.parse(item.at(1360)), model: { async complete<T>(req: LLMRequest) {
      const answer = (data: unknown) => ({ ok: true as const, data: data as T, ms: 0 });
      if (req.schema === PLAN_SCHEMA) {
        plannerRequests.set(item.id, req);
        return answer(plan);
      }
      assert(req.schema === ANSWER_SCHEMA);
      const evidence = inspect(req.prompt, item);
      row.prompts.push(evidence);
      if (row.prompts.length > 1 || hit(item.id, evidence)) return answer(stop);
      if (control) row.reply = { ...stop, status: "need_more", queries: [direct(item)] };
      else if (baseline) row.reply = baseline.reply; // Baseline hit needs no follow-up. Never invent one.
      else if (live && budget > 0) {
        budget--;
        const response = await codex(req);
        usage = response.usage;
        assert(validOutput(response.data), "Invalid follow-up");
        row.reply = response.data as Output;
      }
      return answer(row.reply ?? stop);
    } },
  });
  assert(result.status !== "error" && row.prompts.length > 0 && row.prompts.length <= 2, "Unscored case " + item.id);
  return { row, usage };
}

async function planBatch(group: Case[]) {
  if (!live) return { plans: group.map(c => ({
    queries: [c.id % 5 === 0 ? query("合成空匹配对照") : direct(c)], date_range: null,
  })) };
  const inputs = group.map(c => plannerRequests.get(c.id)!);
  const fields = inputs.map((_, i) => "q" + i);
  const obj = (pick: (i: number) => unknown) => Object.fromEntries(fields.map((field, i) => [field, pick(i)]));
  const schema = { type: "object", required: fields, additionalProperties: false, properties: obj(() => PLAN_SCHEMA) };
  const { data, usage } = await codex({ schema, prompt: JSON.stringify(obj(i => inputs[i].prompt)),
    system: inputs[0].system + "\n输入的每一项均是独立问题。为每项单独生成上述计划，按输入的编号分别返回。不要在问题间借用信息。" });
  assert(ajv.validate(schema, data), "Invalid planner output");
  return { plans: fields.map(key => (data as Record<string, Plan>)[key]), usage };
}

function totals(rows: Sample[]) {
  const count = (fn: (r: Sample) => boolean) => rows.filter(fn).length;
  const prompts = rows.flatMap(r => r.prompts.map(ids => ({ id: r.id, ids })));
  // Count repeated evidence again if it is present in both answer prompts.
  const excerpts = prompts.flatMap(({ id, ids }) => ids.map(label => ({ id, label })));
  return {
    questions: rows.length, first: count(r => hit(r.id, r.prompts[0])), found: count(r => hit(r.id, r.prompts.at(-1)!)),
    firstExcerpts: rows.reduce((n, r) => n + r.prompts[0].length, 0), excerpts: excerpts.length,
    unrelated: excerpts.filter(x => x.label !== "t" + x.id && x.label !== "old" + x.id).length,
    otherTopic: excerpts.filter(x => cases[Number(x.label.replace(/^\D+/, ""))].subject !== cases[x.id].subject).length,
    preliminary: excerpts.filter(x => x.label === "old" + x.id).length,
    followUpDecisions: count(r => !!r.reply), needMore: count(r => r.reply?.status === "need_more"),
    secondPrompts: count(r => r.prompts.length === 2), outOfScope: 0, // inspect aborts on the first violation
    missing: rows.filter(r => !hit(r.id, r.prompts.at(-1)!)).map(r => r.id).sort((a,b) => a-b),
    byType: Object.fromEntries([...new Set(tags)].map(tag => {
      const items = rows.filter(r => cases[r.id].tag === tag);
      return [tag, { total: items.length, found: items.filter(r => hit(r.id, r.prompts.at(-1)!)).length }];
    })),
  };
}

async function compareRetrieval() {
  if (mode === "offline" || mode === "--control") {
    // Sanity-check the evaluator against hidden markers and mis-scoped evidence headers.
    const p = contract.prompts.zh, c = cases[0];
    const note = c.subject + "，" + c.fact;
    const check = (day: string, source: string, body: string) =>
      inspect("\n" + p.evidence + "\n[1] " + day + " 09:00 · " + source + " · " + c.subject + "\n" + body + "\n\n" + p.finalRound, c);
    assert.deepEqual(check(c.day, "manual.note", note), ["t0"]);
    assert.throws(() => check(c.day, "manual.note", marker + note));
    assert.throws(() => check(dates[1], "manual.note", note));
    assert.throws(() => check(c.day, "manual.agent", note));
  }
  const saved = new Map<number, Sample>();
  const groups = new Map<number, Plan[]>();
  const usage = { requests: 0, input: 0, output: 0 };
  let synthetic = !live;
  function save(entry: Entry, append = false) {
    if ("batch" in entry) {
      assert(batches[entry.batch] && !groups.has(entry.batch) && entry.plans.length === 10 &&
        entry.plans.every(plan => validPlan(plan)));
      groups.set(entry.batch, entry.plans);
    } else {
      const r = entry.row;
      assert(cases[r.id] && !saved.has(r.id) && r.prompts.length && (!r.reply || validOutput(r.reply)));
      saved.set(r.id, r);
    }
    if (entry.usage) {
      usage.requests++;
      if ("row" in entry && !append) budget--;
      usage.input += entry.usage.input_tokens;
      usage.output += entry.usage.output_tokens;
    }
    if (append && file) appendFileSync(file, JSON.stringify(entry) + "\n");
  }
  if (replay || mode === "--resume") {
    const [meta, ...entries] = readFileSync(file, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
    assert.equal(meta.digest, digest, "Holdout changed");
    synthetic = meta.synthetic;
    assert(replay || !synthetic, "Cannot resume a control as a live run");
    for (const entry of entries) save(entry);
    if (replay) assert(groups.size === 10 && saved.size === 100, "Incomplete recording");
  } else if (file) writeFileSync(file, JSON.stringify({ digest, synthetic }) + "\n", { flag: "wx", mode: 0o600 });

  // Direct keyword controls collect unmodified production planner inputs and check every target.
  for (const c of cases) {
    const { row } = await measure(c, { queries: [direct(c)], date_range: null }, undefined, true);
    assert(hit(c.id, row.prompts[0]), "Direct control failed " + c.id);
  }
  const rows: Sample[] = [];
  for (const [batch, group] of batches.entries()) {
    if (!groups.has(batch)) save({ batch, ...await planBatch(group) }, true);
    for (const [i, c] of group.entries()) {
      const baseline = saved.get(c.id);
      const plan = groups.get(batch)![i];
      if (baseline) assert.deepEqual(baseline.plan, plan);
      if (!replay && baseline) rows.push(baseline);
      else {
        const result = await measure(c, plan, baseline, !replay && synthetic);
        if (!replay) save(result, true);
        rows.push(result.row);
      }
    }
    if (live) console.log(JSON.stringify({ finished: rows.length, ...usage }));
  }
  const result = totals(rows);
  const changed = (from: boolean, to: boolean, first = false) => rows.filter(r => {
    const index = first ? 0 : -1;
    return hit(r.id, saved.get(r.id)!.prompts.at(index)!) === from && hit(r.id, r.prompts.at(index)!) === to;
  }).map(r => r.id);
  if (synthetic && !replay) assert(result.found === 100 && result.needMore === 20 && result.first === 80);
  console.log(JSON.stringify({ mode, digest, synthetic, metric: "retrieval only", recordedUsage: usage,
    budgetSkipped: [...saved.values()].filter(r => !hit(r.id, r.prompts[0]) && !r.reply).length,
    result, ...(replay && { baseline: totals([...saved.values()]), firstGains: changed(false, true, true),
      firstLosses: changed(true, false, true), gains: changed(false, true), losses: changed(true, false) }) }));
}

try {
  seed();
  if (mode === "--codex-answers") {
    const [meta, ...entries] = readFileSync(import.meta.dir + "/fixtures/ask-holdout-baseline.jsonl", "utf8")
      .trimEnd().split("\n").map(line => JSON.parse(line));
    assert(meta.digest === digest && !meta.synthetic);
    const plans = new Map<number, Plan>();
    for (const entry of entries as Entry[]) if ("row" in entry) plans.set(entry.row.id, entry.row.plan);
    const trials = cases.map(item => {
      const plan = plans.get(item.id);
      assert(plan && validPlan(plan));
      return { ...item, plan, now: Date.parse(item.at(1360)), target: item.fact,
        inspect: (prompt: string) => inspect(prompt, item), label: (quote: string) => allowed.get(quote)?.label };
    });
    await runAnswers(ctx, trials, mode, file);
  } else await compareRetrieval();
} finally { ctx.cleanup(); }
