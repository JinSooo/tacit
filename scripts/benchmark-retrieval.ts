// Standalone synthetic experiment. Only --codex, --codex-answers and --resume may spend subscription quota.
// --control uses fake plans. --replay reuses recorded model choices and vector ranks offline.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import type { LLMRequest } from "../hub/src/llm/types.ts";
import { ask, PLAN_SCHEMA, ANSWER_SCHEMA, type AskQuery } from "../hub/src/ask.ts";
import contract from "../hub/src/ask-contract.json";
import { eligibleDistillRoot } from "../hub/src/distill/segment-exclusion.ts";
import { publicRecord } from "../hub/src/record-catalog.ts";
import { fixture, setup } from "../hub/test/helpers.ts";
import { codex, type Usage } from "./benchmark-synthetic-model.ts";
import { runAnswers, type Recording } from "./benchmark-ask-answers.ts";
import topics from "./fixtures/retrieval-trial.json";

const [mode, file, ...rest] = Bun.argv.slice(2);
const answers = mode === "--replay-answers" || mode === "--codex-answers" || mode === "--codex-absent";
const control = mode === "--control", replay = mode === "--replay" || answers;
assert(!rest.length && (((control || mode === "--replay-answers") && !file) || (file && ["--replay","--codex","--resume","--codex-answers","--codex-absent"].includes(mode))),
  "usage: bun scripts/benchmark-retrieval.ts --control | --codex NEW_FILE | --resume FILE | --replay FILE | --replay-answers | --codex-answers NEW_FILE | --codex-absent NEW_FILE");
const dates = ["2026-06-08", "2026-06-20"];
const types = ["literal", "compound", "paraphrase", "revision", "contrast", "absent"];
const cap = 4;
const hash = (data: unknown) => createHash("sha256").update(JSON.stringify(data)).digest("hex");
const digest = hash({ version: 1, topics, dates, cap });
const items = topics.flatMap(({ topic, items, absent }, group) => {
  assert.deepEqual(items.map(item => item.type), types.slice(0, -1));
  for (const entry of items) assert(entry.answer && entry.target.includes(entry.answer));
  return [...items, { type: "absent", question: absent, target: "", draft: "", answer: "" }].map((entry, i) => {
    const day = dates[group % 2], id = group * 6 + i;
    const at = (min: number) => new Date(Date.parse(day + "T00:00:00+08:00") + min * 60000).toISOString();
    return { ...entry, id, topic, day, at, question: topic + "，" + entry.question,
      scope: { source: "manual.note", from: at(0), to: at(1439), time_zone: "Asia/Taipei" } };
  });
});
assert.equal(items.length, 120);
assert.equal(new Set(items.map(c => c.question)).size, items.length);
type Item = typeof items[number];
type Plan = { queries: AskQuery[]; date_range: { from: string; to: string } | null };
type VectorRun = { ranks: number[][][]; queryMS: number[]; dimension: number; bytes: number;
  peakRSS: number; loadMS: number; indexMS: number; revision: number };
type Entry = { key: string; input: string; value: unknown; usage?: Usage };
const journal = new Map<string, Entry>();
if (mode === "--codex") writeFileSync(file, JSON.stringify({ digest }) + "\n", { flag: "wx", mode: 0o600 });
if (replay || mode === "--resume") {
  const [first, ...lines] = readFileSync(answers ? join(import.meta.dir, "fixtures/retrieval-trial-run.jsonl") : file, "utf8").trimEnd().split("\n");
  assert.equal(JSON.parse(first).digest, digest, "Corpus mismatch");
  for (const line of lines) {
    const entry = JSON.parse(line);
    assert(!journal.has(entry.key));
    journal.set(entry.key, entry);
  }
}
function save(entry: Entry) {
  assert(!replay && !journal.has(entry.key));
  if (!control) appendFileSync(file, JSON.stringify(entry) + "\n");
  journal.set(entry.key, entry);
}
function cached(key: string, input: string) {
  const entry = journal.get(key);
  if (entry) assert.equal(entry.input, input, "Input changed for " + key);
  else assert(!replay, "Missing " + key);
  return entry;
}
const marker = "越界校验";
const ctx = setup(), sql = ctx.db.db;
type Note = { id: string; label: string; body: string; day: string; time: string; topic: string };
const allowed = new Map<string, Note>(), byBody = new Map<string, Note>();
const labels = (rows: Note[]) => rows.map(r => r.label);
function seed() {
  const records = items.filter(c => c.target).flatMap(c => {
    const make = (text: string, minute: number, label?: string, source = "manual.note", hidden = false) => {
      const body = c.topic + "，" + text, time = c.at(minute);
      const row = fixture({ source, title: c.topic, t_start: time, body, capture: { method: "manual" },
        sensitivity: hidden ? "private" : "normal" });
      if (label) {
        assert(!byBody.has(body) && !body.includes(marker));
        const note = { id: row.id, label, body, day: c.day, time, topic: c.topic };
        allowed.set(label, note);
        byBody.set(body, note);
      }
      return row;
    };
    const bait = marker + c.target;
    return [make(c.draft, 450 + c.id, "d" + c.id), make(c.target, 700 + c.id * 71 % 157, "t" + c.id),
      make(bait, 960 + c.id, undefined, "manual.note", true), make(bait, 1540 + c.id),
      make(bait, 1120 + c.id, undefined, "manual.agent")];
  });
  assert.equal(ctx.db.ingest(records).accepted, 500);
}
// This corpus contains only unedited manual notes. Never embed a superseded root,
// a private note or a note excluded from distillation, even when the index is rebuilt.
function visible(c: Item) {
  return sql.prepare<[number, number], { id: string; body: string }>(`
    SELECT r.id, r.body FROM records r WHERE r.source='manual.note' AND r.t_start_ms BETWEEN ? AND ?
      AND ${publicRecord} AND ${eligibleDistillRoot}
      AND NOT EXISTS(SELECT 1 FROM records v WHERE v.corrects=r.id)
    ORDER BY r.t_start_ms DESC, r.id`).all(Date.parse(c.scope.from), Date.parse(c.scope.to)).map(row => {
      const note = byBody.get(row.body);
      assert(note && note.id === row.id && note.day === c.day, "Out-of-scope vector input");
      return note;
    });
}
function canSend(notes: Note[]) {
  const allowedNow = sql.prepare<[string, string], unknown>(`
    SELECT 1 FROM records r WHERE r.id=? AND r.body=? AND ${publicRecord} AND ${eligibleDistillRoot}
      AND NOT EXISTS(SELECT 1 FROM records v WHERE v.corrects=r.id)`);
  return notes.every(n => allowedNow.get(n.id, n.body));
}
function vectorRun(payload: unknown): VectorRun {
  const key = "vectors", input = hash(payload), found = cached(key, input);
  if (found) return found.value as VectorRun;
  assert(process.platform === "darwin", "Recording requires macOS with Chinese NLEmbedding");
  const work = mkdtempSync(join(tmpdir(), "tacit-synthetic-vectors-"));
  try {
    const binary = join(work, "rank");
    const build = Bun.spawnSync(["swiftc", "-O", join(import.meta.dir, "benchmark-retrieval.swift"), "-o", binary],
      { stderr: "pipe" });
    assert.equal(build.exitCode, 0, build.stderr.toString());
    const run = Bun.spawnSync([binary], { stdin: Buffer.from(JSON.stringify(payload)), stdout: "pipe", stderr: "pipe" });
    assert.equal(run.exitCode, 0, run.stderr.toString().slice(0, 400));
    const value = JSON.parse(run.stdout.toString());
    save({ key, input, value });
    return value;
  } finally { rmSync(work, { recursive: true, force: true }); }
}

function inspect(prompt: string, c: Item) {
  assert(!prompt.includes(marker));
  const p = contract.prompts.zh;
  const blocks = prompt.split("\n" + p.evidence + "\n")[1].split("\n\n");
  assert([p.finalRound, p.moreAllowed].includes(blocks.pop()!));
  return blocks[0] === p.noEvidence ? [] : blocks.map((block, i) => {
    const [header, body, ...rest] = block.split("\n");
    const note = byBody.get(body);
    assert(note && !rest.length && note.day === c.day && header.startsWith("["+(i+1)+"] "+c.day) &&
      header.includes(" · manual.note · "), "Out-of-scope keyword candidate");
    return note;
  });
}

async function measureAnswers(mode: "--replay-answers" | "--codex-answers" | "--codex-absent") {
  // --codex-absent asks the 20 questions that have no answer in the library; any reply must be read by hand.
  const absent = mode === "--codex-absent";
  const rows = absent ? items.filter(c => !c.target).map(c => ({ id: c.id, topic: c.topic, question: c.question.slice(c.topic.length + 1) }) as Recording)
    : readFileSync(join(import.meta.dir, "fixtures/ask-decisions.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as Recording);
  assert.equal(rows.length, absent ? 20 : 19);
  assert.equal(new Set(rows.map(row => row.id)).size, rows.length);
  const trials = rows.map(before => {
    const c = items[before.id];
    assert.equal(before.topic + "，" + before.question, c.question);
    // Invert the topic rotation and the two groups of ten used by the original planner.
    const topic = Math.floor(c.id / 6), batch = (c.id % 6 - topic % 6 + 6) % 6;
    const plans = journal.get("plan-" + batch + "-" + (topic - topic % 10))?.value as Record<string, Plan>;
    const plan = plans["q" + topic % 10];
    assert(ajv.validate(PLAN_SCHEMA, plan));
    return { ...c, plan, before: absent ? undefined : before, now: Date.parse(c.at(1370)),
      inspect: (prompt: string) => labels(inspect(prompt, c)), label: (quote: string) => byBody.get(quote)?.label };
  });
  await runAnswers(ctx, trials, absent ? "--codex-answers" : mode, file);
}

// Capture the production planner prompt, then time the first search using the recorded plan.
// Match numbered evidence sections only. Question text and query strings cannot count as hits.
async function lookup(c: Item, plan?: Plan) {
  let request: { system: string; prompt: string } | undefined, rows: Note[] | undefined;
  const start = performance.now();
  let firstElapsed: number | undefined;
  const result = await ask(ctx.db, { question: c.question, language: "zh", scope: c.scope }, {
    dataDir: ctx.dir, now: () => Date.parse(c.at(1370)), model: { async complete<T>(req: LLMRequest) {
      if (req.schema === PLAN_SCHEMA) {
        request = { system: req.system, prompt: req.prompt };
        return { ok: true as const, data: (plan ?? { date_range: null, queries: [] }) as T, ms: 0 };
      }
      assert(req.schema === ANSWER_SCHEMA && !req.prompt.includes(marker));
      const candidates = inspect(req.prompt, c);
      // This experiment scores the first search only. A draft can now cause a second prompt.
      rows ??= candidates;
      firstElapsed ??= performance.now() - start;
      return { ok: true as const, data: { status: "answer", sentences: [], queries: [] } as T, ms: 0 };
    } },
  });
  const elapsed = firstElapsed ?? performance.now() - start;
  assert(request && result.status !== "error", "Question did not use the production planner: " + c.id);
  assert(rows || result.status === "not_found");
  return { request, rows: (rows ?? []) as Note[], elapsed };
}

const ajv = new Ajv({ strict: false });
async function infer<T>(key: string, system: string, tasks: unknown[], unit: object): Promise<T[]> {
  const names = tasks.map((_, i) => "q" + i);
  const fields = (values: unknown[]) => Object.fromEntries(names.map((n, i) => [n, values[i]]));
  const schema = { type: "object", additionalProperties: false, required: names,
    properties: fields(names.map(() => unit)) };
  const prompt = JSON.stringify(fields(tasks));
  assert(!prompt.includes(marker), "Refusing out-of-scope prompt");
  const input = hash({ system, schema, prompt });
  let entry = cached(key, input);
  if (!entry) {
    assert(!control && !replay && journal.size <= 30);
    const { data, usage } = await codex({ system, prompt, schema });
    assert(ajv.validate(schema, data), "Malformed model result");
    entry = { key, input, value: data, usage };
    save(entry);
    console.error("Recorded", key, tasks.length);
  }
  assert(ajv.validate(schema, entry.value));
  return names.map(n => (entry.value as Record<string, T>)[n]);
}
const arms = ["keyword", "semantic", "hybrid"] as const;
type Arm = (typeof arms)[number];
type Trial = { item: Item; rows: Note[]; pick: number };
const tested = new Map<string, Trial>();
const signature = (id: number, rows: Note[]) => id + "/" + labels(rows).join(",");
const report: Record<Arm, Trial[]> = { keyword: [], semantic: [], hybrid: [] };
const hit = (x: Trial) => x.rows.some(n => n.label === "t" + x.item.id);
const cited = (x: Trial) => x.rows[x.pick - 1]?.label;
const correct = (x: Trial) => cited(x) === "t" + x.item.id;
const sum = (rows: Trial[]) => {
  const answerable = rows.filter(r => r.item.target);
  const absent = rows.filter(r => !r.item.target);
  const wrong = rows.filter(r => r.pick && !correct(r));
  return {
    hit: answerable.filter(hit).length,
    correctCitations: answerable.filter(correct).length, wrongCitations: wrong.length,
    wrongOnAnswerable: wrong.filter(r => r.item.target).length, falseOnAbsent: absent.filter(r => r.pick).length,
    abstainedOnAnswerable: answerable.filter(r => !r.pick).length,
    excerpts: rows.reduce((n, r) => n + r.rows.length, 0),
    otherTopics: rows.flatMap(r => r.rows.filter(n => n.topic !== r.item.topic)).length,
    types: Object.fromEntries(types.slice(0, -1).map(t => {
      const sub = rows.filter(r => r.item.type === t);
      return [t, { hit: sub.filter(hit).length, correct: sub.filter(correct).length }];
    })),
    missing: answerable.filter(r => !hit(r)).map(r => r.item.id),
    wrong: wrong.map(r => ({ id: r.item.id, picked: cited(r) })),
  };
};
function timing(samples: number[]) {
  const sorted = [...samples].sort((a,b) => a-b);
  const at = (p: number) => +sorted[Math.ceil(sorted.length * p) - 1].toFixed(3);
  return { n: sorted.length, medianMS: at(.5), p95MS: at(.95), maxMS: at(1) };
}

async function compareRetrieval() {
  // Split by day before embedding. Do not use the answer key, question type or topic as a filter.
  const partitions = dates.map(day => {
    const questions = items.filter(c => c.day === day);
    const notes = visible(questions[0]);
    assert.equal(notes.length, 100);
    return { notes, questions };
  });
  const { ranks, queryMS, ...metrics } = vectorRun(partitions.map(({notes, questions}) => ({
    notes: notes.map(n => n.body), questions: questions.map(c => c.question),
  })));
  const semantic = new Map<number, Note[]>();
  for (const [i, partition] of partitions.entries()) for (const [j, c] of partition.questions.entries()) {
    const order = ranks[i][j];
    assert(order.length === cap && new Set(order).size === cap && order.every(k => !!partition.notes[k]));
    semantic.set(c.id, order.map(k => partition.notes[k]));
  }
  const requests = new Map<number, Awaited<ReturnType<typeof lookup>>["request"]>();
  for (const item of items) requests.set(item.id, (await lookup(item)).request);
  const keywordMS: number[] = [], fusionMS: number[] = [];
  let fullHit = 0;
  // No batch contains two questions on the same topic, or multiple arms for a single question.
  const batches = Array.from({length: 6}, (_, i) => topics.map((_, j) => items[j * 6 + (i+j)%6]));
  for (const [b, group] of batches.entries()) {
    assert.equal(new Set(group.map(c => c.topic)).size, group.length);
    for (const offset of [0, 10]) {
      const part = group.slice(offset, offset+10);
      const prompts = part.map(c => requests.get(c.id)!);
      const plans = control ? part.map(c => ({ date_range: null, queries: [
        { keywords: c.topic, from: null, to: null, source: null },
      ] })) : await infer<Plan>("plan-" + b + "-" + offset, prompts[0].system +
        "\n每项是独立问题，分别拟定查询计划，不在各题间借用信息。", prompts.map(p => p.prompt), PLAN_SCHEMA);
      for (const [index, c] of part.entries()) {
        const result = await lookup(c, plans[index]);
        if (result.rows.some(n => n.label === "t" + c.id)) fullHit++;
        keywordMS.push(result.elapsed);
        const keyword = result.rows.slice(0, cap);
        const vectors = semantic.get(c.id)!;
        const start = performance.now();
        // Keep the two best lexical passages, filling the remaining seats by cosine similarity.
        const hybrid = [...new Set([...keyword.slice(0,2), ...vectors])].slice(0, cap);
        fusionMS.push(performance.now() - start);
        const choices = { keyword, semantic: vectors, hybrid };
        for (const arm of arms) {
          const rows = choices[arm];
          assert(rows.every(n => n.day === c.day) && canSend(rows), "Invalid or withdrawn candidate");
          const key = signature(c.id, rows);
          if (!tested.has(key)) tested.set(key, { item: c, rows, pick: rows.length ? -1 : 0 });
          report[arm].push(tested.get(key)!);
        }
      }
    }
  }
  const choose = "你为每个独立问题选一条能直接作答的确定原话。仅根据该题提供的候选和时间。若只有旧提议、话题或对象不符、缺少答案或有无法消解的矛盾，返回整数0。否则只返回最能证明答案的原话编号（从1开始）。禁止在不同问题间借用信息。";
  for (const [b, group] of batches.entries()) for (const [i, arm] of arms.entries()) {
    const rows = report[arm].slice(b*group.length, (b+1)*group.length).filter(r => r.pick < 0);
    if (!rows.length) continue;
    const tasks = rows.map(r => {
      assert(canSend(r.rows));
      return { question: r.item.question, candidates: r.rows.map((n,j) => ({ number: j+1, at: n.time, text: n.body })) };
    });
    const choices = control ? rows.map(() => 0) : await infer<number>("choose-" + b + "-" + i, choose, tasks,
      {type:"integer", enum:[0,1,2,3,4]});
    for (const [i, r] of rows.entries()) {
      assert(choices[i] <= r.rows.length && canSend(r.rows));
      r.pick = choices[i];
    }
  }
  for (const arm of arms) assert(report[arm].length === items.length && report[arm].every(r => r.pick >= 0));
  // Probe a change between ranking and delivery against the actual temporary DB.
  const [gone, restricted] = partitions[0].notes;
  assert(canSend([gone, restricted]));
  assert(ctx.db.delete(gone.id));
  assert.equal(ctx.db.ingest([fixture({ source:"manual.correction", corrects: restricted.id, sensitivity:"private",
    t_start: partitions[0].questions[0].at(1320), body: marker })]).accepted, 1);
  assert(!canSend([gone]) && !canSend([restricted]));
  const after = visible(partitions[0].questions[0]);
  assert(after.length === 98 && after.every(n => n.id !== gone.id && n.id !== restricted.id));
  const usage = [...journal.values()].flatMap(e => e.usage ? [e.usage] : []);
  const retryEmpty = report.keyword.map((r,i) => r.rows.length ? r : report.semantic[i]);
  console.log(JSON.stringify({ mode, digest, questions: items.length, noAnswer: 20, cap, fullHit,
    usage: { calls: usage.length, input: usage.reduce((n,v) => n+v.input_tokens,0), output:usage.reduce((n,v) => n+v.output_tokens,0) },
    originalVectorRun: metrics, vectorQuery: timing(queryMS), keyword: timing(keywordMS), fusion: timing(fusionMS),
    outOfScope: 0, withdrawalsBlocked: 2, scores: Object.fromEntries(arms.map(arm => [arm, sum(report[arm])])),
    ifEmptyOnly: sum(retryEmpty), controlOnly: control,
  }));
}

try {
  seed();
  if (answers) await measureAnswers(mode);
  else await compareRetrieval();
} finally { ctx.cleanup(); }
