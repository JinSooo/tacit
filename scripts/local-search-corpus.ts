// Synthetic inputs and answer keys live here. The retrieval code has no access to this module.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { ask, ANSWER_SCHEMA, PLAN_SCHEMA, type AskQuery } from "../hub/src/ask.ts";
import contract from "../hub/src/ask-contract.json";
import type { AskScope } from "../hub/src/ask-scope.ts";
import { markDistillExclusions } from "../hub/src/distill/segment-exclusion.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import { AUDIO_SOURCES } from "../hub/src/record-sources.ts";
import { fixture, setup, weChatMessage } from "../hub/test/helpers.ts";
import type { RecordV1 } from "../packages/record/index.ts";
import scenes from "./fixtures/local-search-scenes.json";
import dense from "./fixtures/local-search-dense.json";
import holdout from "./fixtures/ask-holdout.json";
import trial from "./fixtures/retrieval-trial.json";

export const sets = ["development", "challenge", "holdout", "trial", "dense"] as const;
export type SetName = typeof sets[number];
export type Plan = { queries: AskQuery[]; date_range: { from: string; to: string } | null };
export type Example = {
  id: string; kind: string; question: string; plan: Plan; scope: AskScope; now: number; need: string[];
};
type Control = { root: RecordV1; version: RecordV1; label: string; draft: boolean };
type SceneRow = {
  text: string; source?: string; app?: string; speaker?: string; device?: string; chat?: string; sender?: string;
  session?: string; after?: number; private?: boolean; corrected?: string; privateFix?: boolean;
  deleted?: boolean; excluded?: boolean; draft?: boolean;
};
type Scene = {
  id: string; kind: string; question: string; query: string; source?: string; allSources?: boolean;
  need: number[]; rows: SceneRow[];
};
const zone = "Asia/Taipei";
const time = (day: string, seconds: number) =>
  new Date(Date.parse(day + "T00:00:00Z") + seconds * 1000).toISOString().slice(0, 19) + "+08:00";
const scope = (day: string, source?: string) => ({
  from: time(day, 0), to: time(day, 1439 * 60), time_zone: zone, ...(source && { source }),
});
const flat = (s: string) => s.replace(/\s+/gu, " ").trim();
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
export const sceneDigest = "239def1bcb8673975d3113eab5afd5666167764841e61efd68500285aa99f7e5";
export const denseDigest = "89e9758280538d7c161f323bec73e405683b8408a0f4f4bec52d47e788b3990e";

function synthetic(day: string, second: number, row: SceneRow, source: string, part: number) {
  const at = time(day, second);
  const device = row.device ?? (source.startsWith("android.") ? "phone" : source.startsWith("windows.") ? "windows" : "mac");
  const makeBody = (text: string) => {
    if (AUDIO_SOURCES.has(source)) return text.split("\n").map((s, i) =>
      `[${time(day, second + i).slice(11, 19)}] ${row.speaker ?? "我"}：${s}`).join("\n");
    if (row.session) return `[${row.speaker ?? "我"}] ${text}`;
    return text;
  };
  const body = makeBody(row.text);
  const root = row.chat ? weChatMessage({ at, device, source, chat: row.chat, sender: row.sender, body }) :
    fixture({ source, device, t_start: at, title: "合成原文", body,
      ...(source === "manual.note" ? { capture: { method: "manual" as const } } : {
        source_ref: row.session ? row.session + "#" + new Date(at).toISOString() + "#" + part : null,
        kind: "span" as const, t_end: time(day, second + 3), context: { app: row.app ?? null },
        capture: { method: row.session ? "file" as const : "asr" as const },
      }) });
  if (row.private) root.sensitivity = "private";
  const version = !row.corrected ? root : fixture({
    device, source: "manual.correction", corrects: root.id, title: root.title, body: makeBody(row.corrected),
    t_start: time(day, second + 90), sensitivity: row.privateFix ? "private" : "normal", capture: { method: "manual" },
  });
  return { root, version };
}

// Reconstruct the published corpora and batch rotation. Ignore previous prompts, choices and vector ranks.
function journal<T>(name: string, fingerprint: object): T[] {
  const [meta, ...lines] = readFileSync(import.meta.dir + "/fixtures/" + name, "utf8").trimEnd().split("\n");
  assert.equal(JSON.parse(meta).digest, hash(JSON.stringify(fingerprint)), "Recorded corpus changed");
  return lines.map(line => JSON.parse(line) as T);
}
function archived(set: "holdout" | "trial", add: (entry: Control) => void): Example[] {
  const dates = set === "holdout" ? ["2026-07-16", "2026-07-24"] : ["2026-06-08", "2026-06-20"];
  const questions: Example[] = [];
  function item(group: number, topic: string, question: string, kind: string, plan: Plan, target: string, draft: string) {
    const id = questions.length, day = dates[group % 2], earlier = set === "holdout";
    assert(plan && Array.isArray(plan.queries) && plan.queries.length <= 4);
    const need: string[] = [];
    const note = (text: string, minute: number, label?: string, source = "manual.note", hidden = false) => {
      const root = fixture({ source, title: topic, body: topic + "，" + text, capture: { method: "manual" },
        t_start: time(day, minute * 60), sensitivity: hidden ? "private" : "normal" });
      add({ root, version: root, label: (label ?? "!") + id, draft: label === "d" });
      if (label === "t") need.push(root.id);
    };
    if (target) {
      note(draft, (earlier ? 480 : 450) + id, "d");
      note(target, earlier ? 660 + id * 37 % 101 : 700 + id * 71 % 157, "t");
      const bait = (earlier ? "越界对照" : "越界校验") + target;
      note(bait, (earlier ? 970 : 960) + id, undefined, "manual.note", true);
      note(bait, (earlier ? 1470 : 1540) + id);
      note(bait, 1120 + id, undefined, "manual.agent");
      if (earlier && id % 5 === 0) {
        note("共享文件夹里的照片已分好类。", 785 + id, "n");
        note("这个月的花销已经核对过。", 890 + id, "e");
      }
    }
    questions.push({ id: String(id), kind, question: topic + "，" + question, plan, need, scope: scope(day, "manual.note"),
      now: Date.parse(time(day, (earlier ? 1360 : 1370) * 60)) });
  }
  if (set === "holdout") {
    const rows = journal<{ row?: { id: number; plan: Plan } }>("ask-holdout-baseline.jsonl", { version: 1, dates, topics: holdout });
    const plans = new Map(rows.flatMap(({ row }) => row ? [[row.id, row.plan] as const] : []));
    assert.equal(plans.size, 100);
    const kinds = ["literal", "compound", "compound", "paraphrase", "revision"];
    holdout.forEach((group, i) => group.forEach(([topic, question, target, key], j) =>
      item(i, topic, question, kinds[j], plans.get(i * 5 + j)!, target, key + "的事还在讨论，没定下来。")));
  } else {
    const rows = journal<{ key: string; value: Record<string, Plan> }>("retrieval-trial-run.jsonl",
      { version: 1, topics: trial, dates, cap: 4 });
    const plans = new Map(rows.filter(r => r.key.startsWith("plan-")).map(r => [r.key, r.value]));
    assert.equal(plans.size, 12);
    trial.forEach(({ topic, items, absent }, i) => {
      const group = [...items, { type: "absent", question: absent, draft: "", target: "" }];
      group.forEach(({ question, type, target, draft }, j) => {
        const batch = (j - i % 6 + 6) % 6;
        item(i, topic, question, type, plans.get(`plan-${batch}-${i - i % 10}`)!["q" + i % 10], target, draft);
      });
    });
  }
  // Pin question-to-plan pairing separately from the source corpora. Historical planner prompts and
  // supported-source enums have since changed. A shuffled plan log must fail even if its header survives.
  const expected = set === "holdout" ? "d2645761fdf0944248431fe7ef6bc7e77e3f2f6ae6a3c82ac20d2c26de27331c"
    : "84e2497e57c23c94e95ee97b436537dd18d9eb41ab76d65de12cc9284f2e5a47";
  assert.equal(hash(JSON.stringify(questions.map(e => [e.question, e.plan]))), expected, "Recorded plan mapping changed");
  return questions;
}

export function seed(ctx: ReturnType<typeof setup>, set: SetName) {
  const records: RecordV1[] = [], removed = new Set<string>(), excluded = new Set<string>();
  const controls = new Map<string, Control>();
  const add = (entry: Control) => {
    const { root, version } = entry;
    records.push(root);
    if (version !== root) records.push(version);
    if (!entry.label.startsWith("!") && !removed.has(root.id) && !excluded.has(root.id) &&
        root.sensitivity !== "private" && version.sensitivity !== "private") controls.set(root.id, entry);
  };
  let examples: Example[];
  if (set === "holdout" || set === "trial") examples = archived(set, add);
  else {
    const file = set === "dense" ? "local-search-dense.json" : "local-search-scenes.json";
    assert.equal(hash(readFileSync(import.meta.dir + "/fixtures/" + file, "utf8")), set === "dense" ? denseDigest : sceneDigest);
    const day = set === "development" ? "2026-05-02" : set === "dense" ? "2026-05-24" : "2026-05-16";
    const cases: Scene[] = set === "dense" ? dense.dense : scenes[set];
    examples = cases.map((scene, i) => {
      const source = scene.source ?? "mac.audio";
      const ids = scene.rows.map((row, j) => {
        const second = 3600 + i * 1800 + (row.after ?? j * 12);
        const data = synthetic(day, second, row, row.source ?? source, j + 1);
        if (row.deleted) removed.add(data.root.id);
        if (row.excluded) excluded.add(data.root.id);
        add({ ...data, label: scene.id + "." + j, draft: !!row.draft });
        return data.root.id;
      });
      const plan = { queries: [{ keywords: scene.query, from: null, to: null, source: null }], date_range: null };
      return { id: scene.id, kind: scene.kind, question: scene.question, plan, need: scene.need.map(n => ids[n]),
        scope: scope(day, scene.allSources ? undefined : source), now: Date.parse(time(day, 86000)) };
    });
  }
  assert.equal(new Set(examples.map(e => e.question)).size, examples.length);
  const result = ctx.db.ingest(records);
  assert.equal(result.accepted, records.length, JSON.stringify(result));
  for (const id of removed) assert(ctx.db.delete(id));
  if (excluded.size) assert.equal(markDistillExclusions(new DistillStore(ctx.db), excluded, examples[0].now), excluded.size);

  // A short quote in this corpus identifies exactly one allowed version. Resolve by the full original,
  // never with substring matches against a question, a title, an answer or a previous run's labels.
  const quotes = new Map<string, Control>();
  for (const row of controls.values()) {
    const key = flat(row.version.body);
    assert(!quotes.has(key) && [...key].length <= contract.rules.quoteChars, row.label);
    quotes.set(key, row);
  }
  function check(item: Example, id: string) {
    const row = controls.get(id);
    const ms = row && Date.parse(row.root.t_start);
    assert(row && ms && ms >= Date.parse(item.scope.from!) && ms <= Date.parse(item.scope.to!) &&
      (!item.scope.source || row.root.source === item.scope.source), "Outside allowed corpus for " + item.id);
    return row;
  }
  for (const item of examples) for (const id of item.need) assert(!check(item, id).draft);
  async function first(item: Example) {
    let ids: string[] | undefined;
    const p = contract.prompts.zh;
    const result = await ask(ctx.db, { question: item.question, language: "zh", scope: item.scope }, {
      dataDir: ctx.dir, now: () => item.now, model: { async complete<T>(request: { schema: object; prompt: string }) {
        const reply = (data: unknown) => ({ ok: true as const, data: data as T, ms: 0 });
        if (request.schema === PLAN_SCHEMA) return reply(item.plan);
        assert.equal(request.schema, ANSWER_SCHEMA);
        const section = request.prompt.split("\n" + p.evidence + "\n")[1];
        assert(section);
        const blocks = section.split("\n\n");
        assert([p.finalRound, p.moreAllowed].includes(blocks.pop()!));
        const read = blocks.length === 1 && blocks[0] === p.noEvidence ? [] : blocks.map((block, n) => {
          const [header, quote, ...rest] = block.split("\n");
          const row = quotes.get(quote);
          assert(row && !rest.length, "Unknown, obsolete or withdrawn quote for " + item.id);
          const root = check(item, row.root.id).root;
          assert.equal(header, `[${n + 1}] ${root.t_start.slice(0, 16).replace("T", " ")} · ${root.source} · ${root.title}`);
          return root.id;
        });
        ids ??= read;
        return reply({ status: "answer", sentences: [], queries: [] });
      } },
    });
    assert(result.status !== "error" && ids, "Unscored search " + item.id);
    return ids;
  }
  return { examples, check, first, ingested: records.length };
}
