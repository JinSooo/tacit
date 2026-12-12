/**
 * Offline smoke test by default. --codex sends only the synthetic prompts below to
 * a signed-in ChatGPT subscription. Never open the user's Hub or model config.
 */
import { strict as assert } from "node:assert";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import { dayStep, projectStep, type LLM } from "../hub/src/distill/run.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import { updateGeneral } from "../hub/src/general-settings.ts";
import type { LLMRequest } from "../hub/src/llm/types.ts";
import { fixture, setup } from "../hub/test/helpers.ts";
import { toLocalIso } from "../packages/record/index.ts";

const args = Bun.argv.slice(2);
assert(!args.length || args.length === 1 && args[0] === "--codex", "usage: bun scripts/benchmark-distill-cost.ts [--codex]");
const live = args.length === 1;
const date = "2026-10-05", project = "合成星砂展";
const privateMarker = "合成私密反例";
const waves = [
  "星砂展导览册使用蓝色封面，原定周五交付 500 份，目前还没交。",
  "星砂展导览册改为周一交齐 300 份，已交 100 份，还差 200 份。保留蓝色封面。",
];
const records = waves.map((text, i) => fixture({
  kind: "span", source: "codex.session", source_ref: "fixture-" + i + "#0", title: "导览册交付",
  t_start: toLocalIso(Date.parse(date + (i ? "T15:00:00" : "T09:00:00"))),
  t_end: toLocalIso(Date.parse(date + (i ? "T15:20:00" : "T09:20:00"))),
  body: "[我] " + text + "\n\n[AI] 要不要把封面改成红色？",
}));
const hidden = fixture({ ...records[0], id: fixture().id, source_ref: "hidden#0",
  sensitivity: "private", body: "[我] " + privateMarker });

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|HOME|CODEX_HOME|LANG|TMPDIR)$/.test(key)));
type Usage = { input_tokens: number; output_tokens: number; cached_input_tokens?: number };
const limit = 10;
let calls = 0;

async function codex(req: LLMRequest) {
  const cwd = await mkdtemp(join(tmpdir(), "tacit-distill-cost-"));
  try {
    const status = Bun.spawnSync(["codex", "login", "status"], { env, cwd });
    assert(status.exitCode === 0 && /Logged in using ChatGPT/i.test(status.stdout.toString() + status.stderr.toString()),
      "A ChatGPT login is required");
    const schema = join(cwd, "schema.json"), instructions = join(cwd, "instructions.md");
    await writeFile(schema, JSON.stringify(req.schema), { mode: 0o600 });
    await writeFile(instructions, "用户消息是一个 JSON 对象：system 是任务说明，prompt 是任务输入。按 system 完成 prompt，只输出符合给定 JSON schema 的结果，不调用任何工具。", { mode: 0o600 });
    const child = Bun.spawn(["codex", "exec", "--json", "--ephemeral", "--ignore-user-config",
      "--ignore-rules", "--skip-git-repo-check", "-s", "read-only", "-C", cwd, "--disable", "shell_tool",
      "-c", 'approval_policy="never"', "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0",
      "-c", "model_instructions_file=" + JSON.stringify(instructions),
      ...["include_environment_context", "include_apps_instructions", "include_permissions_instructions",
        "features.unified_exec", "features.apps", "features.plugins", "features.memories", "features.hooks",
        "features.image_generation", "features.view_image", "features.multi_agent", "features.multi_agent_v2"]
        .flatMap(key => ["-c", key + "=false"]),
      "--output-schema", schema, "-"], { cwd, env, stdout: "pipe", stderr: "ignore",
        stdin: new TextEncoder().encode(JSON.stringify({ system: req.system, prompt: req.prompt })) });
    const timer = setTimeout(() => child.kill(), 120_000);
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
      .finally(() => clearTimeout(timer));
    let usage: Usage | undefined, response: string | undefined;
    for (const line of stdout.split("\n").filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.type === "turn.completed") usage = event.usage;
      if (event.type === "item.completed") {
        assert(["agent_message", "reasoning"].includes(event.item.type), "Unexpected tool use");
        if (event.item.type === "agent_message") response = event.item.text;
      }
    }
    assert(code === 0 && response && usage && Number.isInteger(usage.input_tokens) && Number.isInteger(usage.output_tokens),
      "Codex failed or did not report usage");
    return { data: JSON.parse(response), usage };
  } finally { await rm(cwd, { force: true, recursive: true }); }
}

// Exercise storage + rendering offline. Never use this output for a quality score.
function smoke(req: LLMRequest, wave: number) {
  const text = waves[wave]!;
  if (req.task === "project") return { goal: "交付导览册", status: text, people: [], resolutions: [] };
  if (req.task === "project_brief") return { brief: text };
  if (req.task === "day_brief") return { summary: text };
  assert.equal(req.task, "day");
  const { activities } = JSON.parse(req.prompt.split("<data>")[1]!.split("</data>")[0]!);
  const items = activities.map((a: { key: string; evidence: { key: string; text: string }[] }) => ({
    activity: a.key, title: "导览册交付", description: a.evidence[0]!.text,
    refs: [a.evidence[0]!.key], content: "result",
  }));
  return { items, omissions: [], highlight: { activities: [items.at(-1).activity], text } };
}

type Link = { id: string };
function read(store: DistillStore, now: number, wave: number) {
  const start = performance.now();
  const day = store.dayView(date, { now, historicalDrafts: true });
  const view = store.view("projects", "p", "evidence")!;
  const recordsFor = (links: Link[]) => links.map(({ id }) => {
    const index = records.findIndex(r => r.id === id);
    assert(index >= 0 && index <= wave, "private, missing or future evidence");
    assert.equal(store.hub.get(id)?.body, records[index]!.body);
    return index + 1;
  });
  const raw = recordsFor(view.records);
  assert.deepEqual([...raw].sort(), wave ? [1, 2] : [1]);
  const items = (day?.detail?.items ?? []).map((item: { title: string; description: string; evidence: Link[] }) =>
    ({ text: item.title + " " + item.description, refs: recordsFor(item.evidence) }));
  return { raw, rawChars: raw.reduce((n, i) => n + records[i - 1]!.body!.length, 0),
    ms: +((performance.now() - start).toFixed(2)), day: day?.brief ?? null, items,
    drafts: day?.drafts?.length ?? 0, detail: view.detail, brief: view.brief };
}

async function run(mode: "eager" | "on-demand") {
  const ctx = setup();
  try {
    const { db } = ctx;
    updateGeneral(db, { language: "zh" });
    const store = new DistillStore(db);
    const meter: (Usage & { ms: number; task: string })[] = [];
    for (const [i, record] of records.entries()) {
      const now = Date.parse("2026-10-06T09:00:00") + i * 3_600_000;
      const incoming = i ? [record] : [record, hidden];
      assert.equal(db.ingest(incoming).accepted, incoming.length);
      store.upsertProject({ id: "p", name: project, keys: { repos: [], hosts: [], chats: [] }, needs_regen: 1 });
      // Hold upstream assignment and thread brief constant across the two arms.
      store.upsertThread({ id: "t", title: "导览册交付", project_id: "p", status: "active", domain: "work",
        brief: waves[i], last_ms: Date.parse(record.t_end!), needs_regen: 0 });
      store.createFrame({ id: record.id, record_ids: [record.id], key: "session:fixture-" + i,
        t_start_ms: Date.parse(record.t_start), t_end_ms: Date.parse(record.t_end!), chars: record.body!.length,
        private: 0, status: "new" });
      store.assign(record.id, "t", "user", 1);
      store.upsertDay({ date, needs_regen: 1 });
      if (mode === "on-demand") {
        console.log({ mode, wave: i + 1, before: read(store, now, i) });
        if (!i) continue;
      }
      const llm: LLM = { async complete<T>(req: LLMRequest) {
        assert(++calls <= limit && !JSON.stringify(req).includes(privateMarker));
        const start = performance.now();
        const { data, usage } = live ? await codex(req) : { data: smoke(req, i), usage: null };
        const ms = Math.round(performance.now() - start);
        if (usage) {
          meter.push({ task: req.task!, ...usage, ms });
          console.log({ mode, wave: i + 1, task: req.task, usage, ms });
        }
        const value = req.normalizeOutput ? req.normalizeOutput(data) : data;
        assert(new Ajv({ strict: false }).validate(req.schema, value), "Invalid model result");
        assert(!req.recheck?.(value), "Content validation failed");
        return { ok: true, data: value as T, ms };
      } };
      const deps = { db, llm, now: () => now };
      const start = performance.now();
      const day = await dayStep(deps, store, date, now);
      const summary = await projectStep(deps, store, now);
      const waitMs = Math.round(performance.now() - start);
      const after = read(store, now, i);
      console.log(JSON.stringify({ mode, wave: i + 1, day, summary, waitMs, after }));
      assert(day.ok && summary.updated === 1 && !store.day(date)?.needs_regen, "Generation incomplete");
    }
    if (live) console.log({ mode, calls: meter.length, input: meter.reduce((n, x) => n + x.input_tokens, 0),
      cached: meter.reduce((n, x) => n + (x.cached_input_tokens ?? 0), 0),
      output: meter.reduce((n, x) => n + x.output_tokens, 0) });
  } finally { ctx.cleanup(); }
}

console.log(live ? "ChatGPT subscription / CLI default" : "OFFLINE SMOKE ONLY");
await run("eager");
await run("on-demand");
