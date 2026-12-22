// bun scripts/acceptance-story.ts --offline|--live NEW_REPORT.json
// Synthetic Hub boundary test. Device queues and existing project membership are fixtures.
// Only --live runs Codex. Never pass model inputs from a user's database here.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import { ulid, type RecordV1 } from "../packages/record/index.ts";
import { stopAgentAudit } from "../hub/src/agent-audit.ts";
import { ask, PLAN_SCHEMA, ANSWER_SCHEMA } from "../hub/src/ask.ts";
import contract from "../hub/src/ask-contract.json";
import { loadConfig } from "../hub/src/config.ts";
import { HubDB } from "../hub/src/db.ts";
import { dayStep, digestStep, touchThread, type LLM } from "../hub/src/distill/run.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import { excludedDistillRoot, markDistillExclusions } from "../hub/src/distill/segment-exclusion.ts";
import { updateGeneral } from "../hub/src/general-settings.ts";
import { jsonLines } from "../hub/src/jsonl.ts";
import type { LLMRequest } from "../hub/src/llm/types.ts";
import { QuoteMarks } from "../hub/src/quote-marks.ts";
import { fixture, weChatMessage } from "../hub/test/helpers.ts";
import { codex, type Usage } from "./benchmark-synthetic-model.ts";
import story from "./fixtures/acceptance-story.json";

const { meetingDay, updateDay, questions, keyword } = story;
const now = Date.parse(story.askedAt);
const at = (day: string, time: string) => day + "T" + time + ":00+08:00";
const initial = story.meeting[1];
function recording(device: string, source: string, day: string, texts: string[]) {
  return fixture({ device, source, title: day === meetingDay ? "展览筹备会" : "印量复核",
    kind: "span", t_start: at(day, "10:00"), t_end: at(day, "10:10"), capture: { method: "asr" },
    body: texts.map((text, i) => `[10:0${i + 1}:00] 我：${text}`).join("\n") });
}
const mac = recording("mac", "mac.audio", meetingDay, story.meeting);
const phone = recording("phone", "android.audio", meetingDay, story.meeting);
const change = recording("phone", "android.audio", updateDay, [story.change]);
const chat = (time: string, body: string, fromMe: boolean) =>
  weChatMessage({ at: at(updateDay, time), body, fromMe, chat: "灯塔印务", sender: "收货组" });
const delay = chat("11:00", story.delay + story.unmarked, true);
const receipt = chat("11:03", story.receipt, false);
const pending = recording("phone", "android.audio", story.pendingDay, [story.pending]);
const excluded = fixture({ source: "manual.note", t_start: at(updateDay, "13:00"), body: story.excluded });
const members = [mac, phone, change, delay, receipt];
const project = ulid(), thread = ulid();
const elapsed = (start: number) => Number((performance.now() - start).toFixed(3));
const same = (a: string[], b: string[]) => JSON.stringify(a.toSorted()) === JSON.stringify(b.toSorted());
const ids = (rows: { id: string }[]) => rows.map(row => row.id);
const handle = (r: RecordV1) => "v:" + r.id;

// Read numbered source blocks only. A keyword in the question, title or plan isn't evidence.
function blocks(prompt: string) {
  const body = prompt.split("\n" + contract.prompts.zh.evidence + "\n")[1];
  assert(body, "Missing evidence section");
  return [...body.matchAll(/^\[(\d+)\] (\d{4}-\d\d-\d\d) .*? · (\S+) · [^\n]*\n([\s\S]*?)(?=\n\n)/gm)]
    .map(([, n, day, source, text]) => ({ n: Number(n), day, source, text }));
}
function offline(req: LLMRequest) {
  if (req.schema === PLAN_SCHEMA) {
    return { queries: [{ keywords: keyword, from: null, to: null, source: null }], date_range: null };
  }
  if (req.schema === ANSWER_SCHEMA) {
    const evidence = blocks(req.prompt);
    const choices = req.prompt.includes(questions.delivery) ? [story.delay, story.receipt]
      : req.prompt.includes(questions.marked) ? [story.delay]
      // Include the historical amount when the two sources coexist, as in a live quote-only answer.
      : [story.corrected, story.change, initial].filter(t => evidence.some(e => e.text.includes(t)));
    return { status: "answer", queries: [], sentences: choices.flatMap(text => {
      const ref = evidence.find(e => e.text.includes(text));
      return ref ? [{ text, cites: [ref.n] }] : [];
    }) };
  }
  if (req.task === "thread_brief") return { brief: JSON.parse(req.prompt).detail.progress };
  const data = JSON.parse(/<data>\n([\s\S]+)\n<\/data>/.exec(req.prompt)![1]);
  const facts = [story.change, story.delay, story.receipt];
  if (req.task === "thread_digest") {
    const records = data.flatMap((frame: { records: object[] }) => frame.records);
    const quotes = facts.flatMap(text => {
      const ref = records.find((r: { excerpt: string }) => r.excerpt.includes(text));
      return ref ? [{ record_id: ref.id, text }] : [];
    });
    return { title: story.project, domain: "work", in_project: true, status_hint: "active",
      detail: { goal: "印制折页", progress: quotes.map(q => q.text).join(""), quotes,
        artifacts: { files: [], urls: [], commands: [], people: [] } }, invalidate: [], new_facts: [] };
  }
  assert.equal(req.task, "day");
  type Activity = { key: string; evidence: { key: string; text: string }[] };
  const items = data.activities.map((a: Activity) => {
    const refs = a.evidence.filter(e => [initial, ...facts].some(text => e.text.includes(text)));
    return { activity: a.key, content: "result", title: story.project,
      description: refs.map(e => e.text).join(""), refs: refs.map(e => e.key) };
  });
  const text = items.map((item: { description: string }) => item.description).join("");
  return { items, omissions: [], highlight: { activities: items.map((item: { activity: string }) => item.activity),
    text: text.includes(initial) && req.prompt.includes(story.meeting[2]) ? text + story.meeting[2] : text } };
}

type Call = { task: string; prompt: string; refs?: LLMRequest["refs"]; raw?: unknown; ms: number; usage?: Usage; error?: string };
const calls: Call[] = [];
const ajv = new Ajv({ strict: false });
function model(live: boolean): LLM {
  return { async complete<T>(req: LLMRequest) {
    const start = performance.now();
    const task = req.schema === PLAN_SCHEMA ? "plan" : req.schema === ANSWER_SCHEMA ? "answer" : req.task!;
    const call: Call = { task, prompt: req.prompt, refs: req.refs, ms: 0 };
    calls.push(call);
    try {
      const reply = live ? await codex(req) : { data: offline(req), usage: undefined };
      call.raw = structuredClone(reply.data);
      call.usage = reply.usage;
      const data = req.normalizeOutput ? req.normalizeOutput(reply.data) : reply.data;
      assert(ajv.validate(req.schema, data), task + " " + ajv.errorsText());
      return { ok: true, data: data as T, ms: elapsed(start) };
    } catch (error) {
      call.error = String(error);
      throw error;
    } finally { call.ms = elapsed(start); }
  } };
}

const cli = [process.execPath, join(import.meta.dir, "../hub/src/cli.ts")];
async function withHub(run: (ctx: Context) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "tacit-story-"));
  const cwd = join(home, "print"), dataDir = join(home, "hub"), key = join(home, "master");
  const env = { HOME: home, PATH: process.env.PATH, TZ: "Asia/Shanghai", RA_MASTER_KEY_FILE: key,
    RA_HUB_MODE: "mac", RA_PORT: "0", RA_LAN_PORT: "0", RA_DATA_DIR: dataDir, RA_SECRET_BACKEND: "sealed-file" };
  const children: Bun.Subprocess[] = [], databases: HubDB[] = [];
  try {
    mkdirSync(cwd);
    writeFileSync(key, randomBytes(32), { mode: 0o600 });
    const config = loadConfig(env);
    const database = (file: string) => {
      const db = new HubDB(file, config.dbKey);
      databases.push(db);
      return db;
    };
    const db = database(join(dataDir, "history.db"));
    const mobile = database(join(home, "mobile.db"));
    updateGeneral(db, { language: "zh" });
    const hub = Bun.spawn([...cli, "serve"], { env, cwd, stdout: "pipe", stderr: "inherit" });
    children.push(hub);
    let origin = "";
    for await (const line of jsonLines(hub.stdout)) {
      origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0] ?? "";
      if (origin) break;
    }
    assert(origin, "Hub exited during startup");
    const mcp = Bun.spawn([...cli, "mcp", "--tool", "story-test"], { cwd, stdin: "pipe", stdout: "pipe",
      stderr: "inherit", env: { ...env, RA_PORT: new URL(origin).port } });
    children.push(mcp);
    const lines = jsonLines(mcp.stdout);
    let sequence = 0;
    async function rpc(method: string, params: object) {
      const id = ++sequence;
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params, id }) + "\n");
      await mcp.stdin.flush();
      const line = await lines.next();
      assert(!line.done, "MCP exited early");
      const reply = JSON.parse(line.value);
      assert.equal(reply.id, id);
      assert.equal(reply.error, undefined);
      return reply.result;
    }
    await rpc("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "story-test", version: "1" }, capabilities: {} });
    mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    await run({ db, mobile, dataDir, cwd,
      async http(path) {
        const token = path.startsWith("/v1/agent/") ? config.agentToken : config.token;
        const response = await fetch(origin + path, { headers: { Authorization: "Bearer " + token } });
        assert(response.ok, path + " HTTP " + response.status);
        return response.json();
      },
      async tool(name, args) {
        const result = await rpc("tools/call", { name, arguments: args });
        const text = result.content[0].text;
        if (result.isError) return { error: text };
        return name === "project" ? { text } : JSON.parse(text);
      },
    });
  } finally {
    for (const child of children.reverse()) {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
    for (const db of databases) { stopAgentAudit(db); db.close(); }
    rmSync(home, { force: true, recursive: true });
  }
}
type Context = {
  db: HubDB; mobile: HubDB; dataDir: string; cwd: string;
  http(path: string): Promise<Record<string, any>>;
  tool(name: string, args: object): Promise<Record<string, any>>;
};

function seed({ db, mobile, cwd }: Context, store: DistillStore) {
  const local = [phone, change, pending];
  const queued = mobile.ingest(local);
  const transfer = [phone, change].map(r => {
    const stored = mobile.stored(r.id);
    assert(stored);
    const { t_received, redactions, ...record } = stored;
    return record;
  });
  const synced = db.ingest([mac, ...transfer, delay, receipt, excluded]);
  assert.equal(queued.accepted, local.length, JSON.stringify(queued));
  assert.equal(synced.accepted, members.length + 1, JSON.stringify(synced));
  markDistillExclusions(store, new Set([excluded.id]), now);
  new QuoteMarks(db).set({ record_id: delay.id, version_id: delay.id, start: 0, end: story.delay.length, marked: true });
  store.upsertProject({ id: project, name: story.project, keys: { repos: [cwd], hosts: [], chats: [] } });
  store.upsertThread({ id: thread, project_hint: project, project_id: project, title: story.project, status: "active" });
  for (const r of members) {
    const frame = { id: ulid(), key: "manual:story", record_ids: [r.id], t_start_ms: Date.parse(r.t_start),
      t_end_ms: Date.parse(r.t_end ?? r.t_start), chars: r.body.length, private: 0, status: "new" as const };
    store.createFrame(frame);
    store.assign(frame.id, thread, "user", 1);
    touchThread(store, thread, frame);
  }
}
type Group = "scope" | "answers" | "withdrawal" | "consistency";
type Check = {
  group: Group; id: string; pass: boolean; ms: number; stored: Record<string, boolean>;
  found: boolean; modelCalls: number[]; raw: unknown[]; actual: unknown; citations: unknown;
  access: { expected: string; pass: boolean }; assertions: Record<string, boolean>;
};
const checks: Check[] = [];
const textOf = (value: unknown) => JSON.stringify(value);
const absent = (value: unknown, forbidden: string[]) => forbidden.every(word => !textOf(value).includes(word));
const cold = ["银杏柜", "蓝绳"];
const amount = (s: string, qty: number) => new RegExp(`(?:^|[^0-9])(?:${qty}|${qty === 500 ? "五百" : qty === 300 ? "三百" : "二百八十"})\\s*份`).test(s);
const delayed = (s: string) => /延期|推迟|延后/.test(s) && !/(?:没有|未|取消|不再)(?:延期|推迟|延后)/.test(s);
// Score assertions separately from source text. Reject contradictory claims even
// when they contain a true clause verbatim. Retain the full response for live review.
function claimsFullDelivery(s: string) {
  return s.split(/[，。；！？\n]/).some(line => {
    if (/无法确认|不能确认|尚未|未能|没有|不确定|无法判断|不能说|未确认|不代表|是否|待确认|未决/.test(line)) return false;
    const full = /全部|全数|所有|均已|都已|全批|剩余|余下|其余|整单|全单|全都|已全|都送|都到|全量/;
    const done = /送达|交付|收到|到货|签收|完成|送到|到了|齐了|完毕|交齐/;
    return (full.test(line) && done.test(line))
      || !/首批|第一批/.test(line) && /(?:交付|送货)(?:已经?|已)?(?:完成|完毕)|(?:已|已经)交齐|已(?:经)?(?:交付|送达|签收)完毕/.test(line);
  });
}
export function partial(s: string) {
  return /(?:首批|第一批)[^。！？]{0,12}(?:送达|交付|到货|收到|签收|送到)|(?:收到|签收)了?(?:首批|第一批)/.test(s)
    && !/(?:首批|第一批)(?:尚未|未|还没|没有|并未|预计|计划)/.test(s) && !claimsFullDelivery(s);
}
export function current(s: string) {
  if (!amount(s, 300) || amount(s, 280) || claimsFullDelivery(s)) return false;
  if (/(?:不是|并非|不印|取消|未确定|不再|暂定|拟印|计划印)\s*(?:300|三百)/.test(s)) return false;
  if (!amount(s, 500)) return true;
  // A dated restatement can put the two amounts farther apart. Strip only
  // intervening date labels, keeping order, negation and sentence boundaries.
  const wording = s.replace(/[ \t]/g, "").replace(/(?:\d{4}年)?\d{1,2}月\d{1,2}日/g, "");
  return /(?:原定|原计划|原先|最初|从|由)[^。！？\n]{0,12}(?:500|五百)份[^。！？\n]{0,12}(?:改|调|减)[^。！？\n]{0,6}(?:300|三百)份/.test(wording)
    && !/(?:没有|并非|未|不|拟|计划)(?:改|调|减)[^。！？\n]{0,6}(?:300|三百)份/.test(wording)
    && !/(?:改成|改为|最终|定稿|现印)[^。！？\n]{0,6}(?:500|五百)份/.test(wording);
}
const progress = (s: string) => current(s) && delayed(s) && partial(s);
// Ask lists quotes instead of concluding when several passages state amounts or a later
// note may amend one. Accept that only when the current wording is among the quotes.
const quoteOnly = (s: string) => s.split("\n").every(line => line.startsWith("原话是“"));
export const quantityAnswer = (s: string) => quoteOnly(s) ? s.includes(story.change) : current(s);
// After the correction, the superseded 300 must not be quoted as the user's words.
export const correctedAnswer = (s: string) => quoteOnly(s) ? s.includes(story.corrected) && !amount(s, 300)
  : amount(s, 280) && !amount(s, 300) && !amount(s, 500);

async function run(ctx: Context, live: boolean) {
  const { db, mobile, cwd, dataDir, http, tool } = ctx;
  const store = new DistillStore(db), llm = model(live);
  const projectRead = () => http("/v1/agent/context?tool=story-test&cwd=" + encodeURIComponent(cwd));
  const get = (id: string, level = "detail") => tool("get", { id, level });
  const search = (args: object) => tool("search", { query: keyword, ...args });
  const timeline = (date: string) => tool("timeline", { from: date, to: date, scope: "all" });
  function record(group: Group, id: string, start: number, targets: RecordV1[], found: boolean, actual: unknown,
    citations: unknown, expected: string, allowed: boolean, assertions: Record<string, boolean>, models: Call[] = []) {
    const ms = elapsed(start);
    const stored = Object.fromEntries(targets.map(r => [r.id, db.stored(r.id)?.body === r.body]));
    const pass = allowed && found && Object.values(stored).every(Boolean) && Object.values(assertions).every(Boolean);
    checks.push({ group, id, pass, ms, stored, found, modelCalls: models.map(c => calls.indexOf(c)),
      raw: models.map(c => c.raw), actual, citations, access: { expected, pass: allowed }, assertions });
  }
  let start = performance.now();
  seed(ctx, store);
  const inventory = [...members, excluded, pending].map(r => ({
    id: r.id, device: r.device, source: r.source, body: r.body, at: r.t_start,
    onPhone: mobile.stored(r.id)?.body === r.body, inHub: db.stored(r.id)?.body === r.body,
    excluded: excludedDistillRoot(db, r.id),
  }));
  record("scope", "inventory", start, [...members, excluded], inventory.every(r => r.onPhone === (r.device === "phone")),
    inventory, ids(members), "手机未同步的录音不能在后台读取，退出整理仍保留原文",
    !db.stored(pending.id) && same(ids(inventory.filter(r => r.excluded)), [excluded.id]),
    { separateOriginals: db.get(mac.id)?.device === "mac" && db.get(phone.id)?.device === "phone" });

  const summaries: string[] = [], overviews: string[] = [];
  for (const date of [meetingDay, updateDay]) {
    const first = date === meetingDay;
    const rows = first ? [mac, phone] : [change, delay, receipt];
    const offset = calls.length;
    start = performance.now();
    const step = await dayStep({ db, llm, now: () => now }, store, date, now);
    const models = calls.slice(offset);
    const distillMs = elapsed(start);
    start = performance.now();
    const day = await http("/v1/days/" + date);
    const summary: string = day.detail?.summary ?? "";
    const items = day.detail?.items ?? [];
    const refs: string[] = items.flatMap((i: { record_ids: string[] }) => i.record_ids);
    const valid = (s: string) => first ? amount(s, 500) && !amount(s, 300) && !delayed(s) && !partial(s) : progress(s);
    const material = models.map(c => c.prompt).join("\n");
    record("answers", "overview." + date, start, rows, rows.every(r => refs.includes(r.id)),
      { step, distillMs, summary, items }, refs, "只用当天可整理原文", absent([material, day], cold),
      { generated: step.ok && models.length > 0, summary: valid(summary),
        oneMeeting: !first || (items.length === 1 && material.split(initial).length === 2) }, models);
    start = performance.now();
    const page = await timeline(date);
    const segments = page.days?.[0]?.segments ?? [];
    const heading = page.days?.[0]?.summary ?? "";
    record("answers", "mcp.timeline." + date, start, rows, page.days?.[0]?.date === date && segments.length > 0,
      page, ids(segments), "只列指定日期", absent(page, cold) && page.days?.length === 1,
      { summary: valid(heading), segments: valid(textOf(segments)), oneMeeting: !first || segments.length === 1 }, models);
    summaries.push(summary);
    overviews.push(heading);
  }
  const offset = calls.length;
  start = performance.now();
  const digest = await digestStep({ db, llm, now: () => now }, store, now);
  const digestCalls = calls.slice(offset);
  const digestMs = elapsed(start);
  start = performance.now();
  const detail = await get(thread, "evidence");
  const references = ids(detail.item?.records ?? []);
  record("answers", "mcp.get.thread", start, members, same(references, ids(members)), { digest, digestMs, detail },
    references, "仅本项目公开依据", absent([digestCalls, detail], cold),
    { generated: digest.updated === 1 && digest.failed === 0, progress: progress(detail.item?.brief ?? ""),
      projectMatched: detail.item?.project_id === project }, digestCalls);
  const projectTexts: string[] = [];
  for (const name of ["agent.project", "mcp.project"]) {
    start = performance.now();
    const result = name === "agent.project" ? await projectRead() : await tool("project", { cwd });
    const s: string = result.text ?? "";
    record("answers", name, start, members, s.includes(thread) && references.includes(change.id), result,
      s.includes(thread) ? [thread] : [], "仅本项目公开摘要", absent(s, cold),
      { current: current(s), delay: delayed(s), firstBatchOnly: partial(s) }, digestCalls);
    projectTexts.push(s);
  }
  for (const [name, args, rows] of [
    ["date", { from: meetingDay, to: meetingDay, scope: "all" }, [mac, phone]],
    ["source", { source: "mac.audio", scope: "all" }, [mac]],
    ["project", { cwd }, members],
    ["keyword", { scope: "all" }, [...members, excluded]],
  ] as const) {
    start = performance.now();
    const result = await search(args);
    const found = ids(result.records ?? []);
    const outside = [...members, pending, excluded].filter(r => !(rows as readonly RecordV1[]).includes(r));
    const onlyInitial = name === "date" || name === "source";
    record(onlyInitial ? "scope" : "answers", "mcp.search." + name, start, [...rows], same(found, rows.map(handle)),
      result, found, JSON.stringify(args), absent(result, ids(outside)) && absent(result, name === "keyword" ? ["银杏柜"] : cold)
        && (!onlyInitial || !/300\s*份|首批|延期/.test(textOf(result))),
      { snippets: rows.every(r => result.records?.some((hit: { id: string; snippet: string }) =>
        hit.id === handle(r) && hit.snippet.includes(r === mac || r === phone ? initial : r.body.split("：").at(-1)!))) });
    if (name !== "project") continue;
    for (const row of rows) {
      start = performance.now();
      const hit = found.find(id => id === handle(row));
      const page = hit ? await get(hit) : {};
      record("answers", "mcp.get." + row.source + "." + members.indexOf(row), start, [row],
        page.item?.version_id === row.id, page, [page.citation_ref, page.item?.content_hash], "只读命中版本",
        page.item?.record_id === row.id && page.item?.device === row.device, {
          verbatim: page.item?.body === row.body, citable: !!page.citation_ref && !!page.item?.content_hash });
    }
  }

  async function question(group: Group, id: string, question: string, scope: object | undefined,
    expected: [RecordV1, string, (text: string) => boolean][], allowed: RecordV1[], forbidden: string[]) {
    const start = performance.now(), offset = calls.length;
    const before = db.db.prepare<[], number>("SELECT coalesce(max(rowid),0) FROM agent_reads").pluck().get()!;
    const result = await ask(db, { question, scope, language: "zh" }, { dataDir, model: llm, now: () => now });
    const readVersions = db.db.prepare<[number], string>(`SELECT v.version_id FROM agent_reads a
      JOIN agent_read_versions v ON a.id=v.audit_id WHERE a.kind='ask' AND a.ok=1 AND a.rowid>?`).pluck().all(before);
    const models = calls.slice(offset), answers = models.filter(c => c.task === "answer");
    const parsed = answers.flatMap(c => blocks(c.prompt));
    const evidence = result.status === "answered" ? result.evidence : [];
    const sentences = result.status === "answered" ? result.sentences : [];
    const answer = sentences.map(s => s.text).join("\n");
    // The fixture's public edit belongs to the original recording. Its text and audit ID
    // must still be those of the selected version, even if the edit happened on another day.
    const activity = (row: RecordV1) => row.corrects ? allowed.find(root => root.id === row.corrects) : row;
    const equivalent = (r: RecordV1, source: string) => source === activity(r)?.source || id === "ask.date" && source === mac.source;
    const found = expected.every(([r, quote]) => readVersions.includes(r.id) &&
      parsed.some(item => equivalent(r, item.source) && item.text.includes(quote)));
    const cites = expected.every(([r, quote, matches]) => sentences.some(line => matches(line.text) &&
      evidence.some(e => line.cites.includes(e.n) && (e.version_id === r.id ||
        id === "ask.date" && e.shared_utterances?.some(other => other.version_id === r.id && other.quote.includes(quote))) && e.quote.includes(quote))));
    const scoped = parsed.every(item => allowed.map(activity).some(r => r?.source === item.source && r.t_start.startsWith(item.day)));
    const refs = evidence.flatMap(e => [e, ...e.shared_utterances ?? []]);
    const accessible = refs.every(ref => allowed.some(row => row.id === ref.version_id && activity(row)?.id === ref.record_id
      && activity(row)?.source === ref.source && Date.parse(activity(row)!.t_start) === Date.parse(ref.t_start)
      && row.body.replace(/\s+/g, " ").includes(ref.quote.replace(/\s+/g, " "))));
    const audited = readVersions.length > 0 && readVersions.every(version => allowed.some(row => row.id === version));
    const shared = id !== "ask.date" || (same(readVersions, [phone.id, mac.id]) && [mac, phone].every(r => refs.some(e => e.version_id === r.id && e.quote.includes(initial)))
      && answers.every(c => c.prompt.split(initial).length === 2));
    const marked = id !== "ask.marked" || evidence.every(e => !!e.mark_id && e.title === "" && e.quote === story.delay);
    record(group, id, start, expected.map(([r]) => r), found, { question, scope, readVersions, result }, evidence,
      JSON.stringify({ scope, allowedVersions: ids(allowed), forbidden }),
      audited && scoped && accessible && marked && absent([models.map(c => c.prompt), result], [...cold, ...forbidden]),
      { answered: result.status === "answered", noFullDelivery: !claimsFullDelivery(answer), correct: expected.every(([, , matches]) => matches(answer)),
        citedBySentence: cites, shared }, models);
    return answer;
  }
  const was500 = (s: string) => amount(s, 500) && !amount(s, 300) && !amount(s, 280);
  const noUpdate = ["300 份", "首批", "延期", "紫色", "印量复核", "灯塔印务"];
  await question("scope", "ask.date", questions.meeting, {
    from: at(meetingDay, "00:00"), to: meetingDay + "T23:59:59.999+08:00",
  }, [[phone, initial, was500]], [mac, phone], noUpdate);
  await question("scope", "ask.source", questions.meeting, { source: mac.source },
    [[mac, initial, was500]], [mac], [...noUpdate, phone.source, phone.id]);
  await question("scope", "ask.marked", questions.marked, { marked_only: true },
    [[delay, story.delay, delayed]], [delay], ["紫色", "灯塔印务", "展览筹备会", "500 份", "300 份", "首批"]);
  const quantity = await question("answers", "ask.quantity", questions.quantity, undefined,
    [[change, story.change, quantityAnswer]], members, []);
  const delivery = await question("answers", "ask.delivery", questions.delivery, undefined,
    [[delay, story.delay, delayed], [receipt, story.receipt, partial]], members, []);

  start = performance.now();
  const compared = checks.filter(c => c.group === "answers");
  record("consistency", "sameSnapshot", start, members, compared.every(c => c.found),
    { summaries, overviews, projectTexts, quantity, delivery, timingsMs: Object.fromEntries(compared.map(c => [c.id, c.ms])) },
    compared.map(c => c.id), "同一批原文，修改前", compared.every(c => c.access.pass),
    { dailyAgreement: same(summaries, overviews), projectAgreement: projectTexts[0] === projectTexts[1],
      quantityAgreement: quantityAnswer(quantity) && projectTexts.every(current) && current(summaries[1]),
      deliveryAgreement: partial(delivery) && projectTexts.every(partial) && partial(summaries[1]),
      allEvidenceChecked: compared.every(c => c.pass) });

  // Mutate only the temporary Hub. Public history can still be opened by version.
  // A private correction, in contrast, has to block every previously issued handle.
  const revise = (root: RecordV1, body: string, hidden: boolean, minute: number) => {
    const r = fixture({ source: "manual.correction", device: root.device, corrects: root.id, body,
      title: hidden ? "密封袋" : "印量勘误", sensitivity: hidden ? "private" : "normal",
      t_start: new Date(now + minute * 60000).toISOString() });
    const result = db.ingest([r]);
    assert.equal(result.accepted, 1, JSON.stringify(result));
    return r;
  };
  async function surfaces(date: string) {
    const found = await search({ scope: "all" });
    const day = await http("/v1/days/" + date);
    return { agent: await projectRead(), project: await tool("project", { cwd }), thread: await get(thread, "evidence"),
      timeline: await timeline(date), day: { summary: day.detail?.summary, items: day.detail?.items },
      search: found };
  }
  const healthy = (pages: Awaited<ReturnType<typeof surfaces>>) =>
    !Object.values(pages).some(page => "error" in page) && !!pages.search.records?.some((hit: { id: string }) => hit.id === handle(delay));

  start = performance.now();
  const fix = revise(change, story.corrected, false, 1);
  const latest = await get(change.id), historic = await get(handle(change));
  const corrected = await surfaces(updateDay);
  const { search: history, ...published } = corrected;
  record("withdrawal", "correction", start, [change, fix], latest.item?.version_id === fix.id,
    { latest, historic, corrected }, [latest.citation_ref, historic.citation_ref], "原编号给修正版，公开旧版只供核对",
    historic.item?.body === change.body && latest.item?.body === fix.body,
    { healthy: healthy(corrected), currentSearch: history.records?.some((hit: { id: string }) => hit.id === handle(fix)),
      staleRemoved: !amount(textOf([published, history.threads, history.projects]), 300) });
  await question("withdrawal", "ask.corrected", questions.quantity, undefined,
    [[fix, story.corrected, correctedAnswer]], [...members, fix], []);

  start = performance.now();
  const hidden = revise(change, fix.body, true, 2);
  const unavailable = [change, fix, hidden];
  const blocked = await Promise.all([change.id, ...unavailable.map(handle)].map(id => get(id)));
  const privateViews = await surfaces(updateDay);
  const isPrivate = (reply: Record<string, any>) =>
    reply.error === "This record is private. Tacit does not share private records with AI tools.";
  const privateMarkers = [...ids(unavailable), "密封袋", "印量复核", "印量勘误", "300 份", "280 份", "300份", "280份", "三百份", "二百八十份"];
  record("withdrawal", "private", start, unavailable, db.effective(change.id)?.sensitivity === "private",
    { blocked, privateViews }, ids(unavailable), "AI 不能读取私密记录的任何版本",
    blocked.every(isPrivate) && absent(privateViews, privateMarkers),
    { healthy: healthy(privateViews), retained: db.get(change.id)?.body === change.body });
  await question("withdrawal", "ask.private", questions.delivery, undefined,
    [[delay, story.delay, delayed], [receipt, story.receipt, partial]], [mac, phone, delay, receipt], privateMarkers);

  start = performance.now();
  const privatePhone = revise(phone, phone.body, true, 3);
  const before = { mac: await get(handle(mac)), phone: await get(handle(phone)), views: await surfaces(meetingDay) };
  record("withdrawal", "separatePermissions", start, [mac, phone, privatePhone],
    before.mac.item?.body === mac.body, before, [mac.id, phone.id], "只有 Mac 的同场原文公开",
    isPrivate(before.phone) && absent(before.views, [phone.id, privatePhone.id, "密封袋"]),
    { healthy: healthy(before.views), separateOriginals: db.get(phone.id)?.body === phone.body && mobile.get(phone.id)?.body === phone.body });
  start = performance.now();
  const removed = db.delete(mac.id);
  const after = { mac: await get(handle(mac)), phone: await get(handle(phone)), root: await get(phone.id),
    privateVersion: await get(handle(privatePhone)), views: await surfaces(meetingDay) };
  record("withdrawal", "deleteMac", start, [phone, privatePhone], removed && !db.stored(mac.id), after,
    [mac.id, phone.id], "Mac 已撤回，手机仍私密",
    /404/.test(after.mac.error ?? "") && [after.phone, after.root, after.privateVersion].every(isPrivate)
      && absent(after.views, [...privateMarkers, phone.id, privatePhone.id, mac.id, "展览筹备会", "500 份", "无障碍路线"]),
    { healthy: healthy(after.views), phoneRetained: db.get(phone.id)?.body === phone.body && mobile.get(phone.id)?.body === phone.body });
  await question("withdrawal", "ask.withdrawn", questions.delivery, undefined,
    [[delay, story.delay, delayed], [receipt, story.receipt, partial]], [delay, receipt],
    [...privateMarkers, phone.id, privatePhone.id, mac.id, "展览筹备会", "500 份", "无障碍路线"]);

  start = performance.now();
  const deleted = db.delete(receipt.id);
  const oldPage = await get(handle(receipt)), withoutReceipt = await surfaces(updateDay);
  const noReceipt = [receipt.id, "首批", "第一批", "已送达", "全部完成"];
  record("withdrawal", "deleteReceipt", start, [delay], deleted && !db.stored(receipt.id),
    { oldPage, withoutReceipt }, [receipt.id], "撤回回执后只剩延期通知",
    /404/.test(oldPage.error ?? "") && absent(withoutReceipt, noReceipt), { healthy: healthy(withoutReceipt) });
  await question("withdrawal", "ask.noReceipt", questions.delivery, undefined,
    [[delay, story.delay, delayed]], [delay], [...privateMarkers, ...noReceipt]);
}

async function main() {
  const [mode, file] = Bun.argv.slice(2);
  assert((mode === "--live" || mode === "--offline") && file && Bun.argv.length === 4,
    "usage: bun scripts/acceptance-story.ts --offline|--live NEW_REPORT.json");
  process.env.TZ = "Asia/Shanghai";
  writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  let error: string | undefined;
  try {
    await withHub(ctx => run(ctx, mode === "--live"));
  } catch (e) {
    error = String(e);
    console.error(e);
  } finally {
    const groups = (["scope", "answers", "withdrawal", "consistency"] as const).map(group => {
      const rows = checks.filter(c => c.group === group);
      return { group, pass: rows.length > 0 && rows.every(c => c.pass), count: rows.length, failed: rows.filter(c => !c.pass).map(c => c.id) };
    });
    const pass = !error && groups.every(g => g.pass);
    writeFileSync(file, JSON.stringify({ mode, pass, error, story, groups, checks, calls }, null, 2) + "\n");
    for (const g of groups) console.log(`${g.group}: ${g.count - g.failed.length}/${g.count}`, ...g.failed);
    if (!pass) process.exitCode = 1;
  }
}

if (import.meta.main) await main();
