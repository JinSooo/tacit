/**
 * TZ=Asia/Shanghai bun scripts/benchmark-distill-multiday.ts > replay.jsonl
 *
 * Offline paired replay. Uses the production Hub for slicing, day/project
 * requests and reads. Manual assignment and a deterministic thread brief hold
 * upstream work constant. The copy-only responder sees only the request.
 */
import { strict as assert } from "node:assert";
import Ajv from "ajv";
import { fixture, setup } from "../hub/test/helpers.ts";
import { updateGeneral } from "../hub/src/general-settings.ts";
import { localDateString } from "../hub/src/local-date.ts";
import { dayStep, projectStep, sliceStep, type LLM } from "../hub/src/distill/run.ts";
import { DistillStore } from "../hub/src/distill/store.ts";
import type { LLMRequest } from "../hub/src/llm/types.ts";
import type { DayOutput } from "../hub/src/distill/prompts.ts";
import { toLocalIso, type RecordV1 } from "../packages/record/index.ts";

assert.equal(Bun.argv.length, 2, "This replay has no arguments or live model mode");
const project = "合成苔原展";
const privateText = "合成私密材料绝不进入整理";
const suggestion = "主展入口定为西侧吊桥。";
const minute = 60_000;
const at = (date: string, time: string) => Date.parse(`${date}T${time}:00`);
const days = [
  { date: "2026-10-05", arrival: "2026-10-06", earlyRead: false, facts: ["主展入口定为北门。", "主展封面定为松绿色。", "主展样册印量定为八十份。"] },
  { date: "2026-10-06", arrival: "2026-10-07", earlyRead: true, facts: ["主展照明定为暖光。", "主展讲解语言定为中文。", "主展样册印量定为六十份。"] },
  { date: "2026-10-07", arrival: "2026-10-08", earlyRead: false, facts: ["主展入口定为东门。", "主展索引定为按展区排序。", "主展照明定为自然光。"] },
  { date: "2026-10-08", arrival: "2026-10-09", earlyRead: true, facts: ["主展封面定为灰蓝色。", "主展开放时间定为工作日上午。", "主展讲解语言定为中英双语。"] },
] as const;

type Scenario = "light" | "heavy";
type Mode = "eager" | "on-demand";
type Evidence = { key: string; text: string; role?: string; secondary?: boolean };
type Activity = { key: string; summary_eligible: boolean; evidence: Evidence[] };
type VisibleItem = { title: string; description: string; evidence?: { id: string }[]; record_ids?: string[] };
type Draft = { record_ids?: string[] };
const encode = (value: unknown) => JSON.stringify(value);
const bytes = (value: string) => Buffer.byteLength(value);
const log = (event: string, data: object) => console.log(encode({ event, ...data }));
const ajv = new Ajv({ strict: false });

function session(ref: string, starts: number, body: string, sensitivity: RecordV1["sensitivity"] = "normal") {
  return fixture({
    kind: "span", source: "codex.session", source_ref: ref, title: ref.split("#")[0],
    body, sensitivity, t_start: toLocalIso(starts), t_end: toLocalIso(starts + 5 * minute),
    context: { repo: "/synthetic/exhibition" },
  });
}

function workload(scenario: Scenario) {
  return days.map((day, dayIndex) => {
    const start = at(day.date, "09:00");
    const main = day.facts.map((fact, i) => session(
      `展览统筹#${dayIndex * 3 + i}`, start + [0, 8, 360][i]! * minute,
      `[我] ${fact}\n\n[AI] 备选建议是：${suggestion} 你同意吗？`,
    ));
    const waves = [0, 1].map(wave => {
      const starts = start + (wave ? 360 : 0) * minute;
      const parallel = Array.from({ length: scenario === "heavy" ? 10 : 1 }, (_, i) => session(
        `展具盘点${i + 1}#${dayIndex * 2 + wave}`, starts + i * minute,
        `[我] 配套展具${dayIndex + 1}号区第${wave + 1}批第${i + 1}架已完成清点，底座与安装夹具已分开装箱，外箱已按所在展区登记。\n\n[AI] 收到。`,
      ));
      const core = wave ? main.slice(2) : main.slice(0, 2);
      const hidden = wave ? [] : [session(`内部便笺#${dayIndex}`, starts, `[我] ${privateText}。`, "private")];
      return {
        now: at(day.arrival, wave ? "10:00" : "09:00"),
        records: [...core, ...parallel, ...hidden],
        groups: [core, ...parallel.map(r => [r]), ...hidden.map(r => [r])],
        read: wave === 1 || day.earlyRead,
      };
    });
    return { ...day, main, waves };
  });
}

const clauses = (text: string) => text.match(/(?:主展|配套)[^。！？\n]+。/gu) ?? [];
const dataBlock = (prompt: string) => JSON.parse(prompt.split("<data>\n")[1]!.split("\n</data>")[0]!);

function respond(req: LLMRequest) {
  if (req.task === "day") {
    const { activities } = dataBlock(req.prompt) as { activities: Activity[] };
    const items = activities.map(activity => {
      const parts = activity.evidence.filter(e => !e.secondary && e.role === "user" && clauses(e.text).length);
      assert(parts.length, `No synthetic user statements in ${encode(activity)}`);
      const description = [...new Set(parts.flatMap(e => clauses(e.text)))].join("");
      return {
        activity: activity.key, description, refs: parts.map(e => e.key),
        title: description.split(/定为|已完成/)[0]!, content: "result" as const,
      };
    });
    const highlighted = items.filter((item, i) => item.description.includes("主展") && activities[i]!.summary_eligible);
    return {
      items, omissions: [],
      highlight: highlighted.length ? {
        activities: highlighted.map(item => item.activity), text: highlighted.map(item => item.description).join(""),
      } : null,
    } satisfies DayOutput;
  }
  if (req.task === "day_brief") {
    const activities = dataBlock(req.prompt) as { description: string }[];
    return { summary: activities.flatMap(a => clauses(a.description)).filter(t => t.startsWith("主展")).join("") };
  }
  if (req.task === "project") {
    const { threads } = dataBlock(req.prompt) as { threads: { brief: string }[] };
    return { goal: "筹备苔原展", status: threads.map(t => t.brief).join(""), people: [], resolutions: [] };
  }
  assert.equal(req.task, "project_brief");
  const { detail } = JSON.parse(req.prompt) as { detail: { status: string } };
  return { brief: detail.status };
}

function sourceRefs(records: RecordV1[]) {
  return records.map(r => r.source_ref!).sort();
}

function checkMidnightSlicing() {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const start = at(days[0].date, "23:53");
    const first = session("跨夜盘点#0", start, "[我] 盘点完北仓。");
    const second = session("跨夜盘点#1", start + 9 * minute, "[我] 盘点完东仓。");
    sliceStep(ctx.db, false, start - minute);
    assert.equal(ctx.db.ingest([first]).accepted, 1);
    assert.equal(sliceStep(ctx.db, false, start + 8 * minute).frames, 0);
    assert.equal(ctx.db.ingest([second]).accepted, 1);
    const closedAt = start + 24 * minute;
    assert.equal(sliceStep(ctx.db, false, closedAt - 1).frames, 0);
    assert.equal(sliceStep(ctx.db, false, closedAt).frames, 1);
    assert.deepEqual(store.frames().map(f => f.record_ids), [[first.id, second.id]]);
    assert.equal(sliceStep(ctx.db, false, closedAt + minute).frames, 0);
    log("midnight", { starts: [first.t_start, second.t_start], closedAt: toLocalIso(closedAt), groups: [sourceRefs([first, second])] });
  } finally {
    ctx.cleanup();
  }
}

async function replay(scenario: Scenario, mode: Mode, input: ReturnType<typeof workload>) {
  const ctx = setup();
  const label = { scenario, mode };
  try {
    const { db } = ctx;
    updateGeneral(db, { language: "zh" });
    const store = new DistillStore(db);
    const projectId = "exhibition", threadId = "coordination";
    store.upsertProject({ id: projectId, name: project, keys: { repos: [], hosts: [], chats: [] }, needs_regen: 0 });
    sliceStep(db, false, at(input[0]!.date, "00:00"));
    const arrived = new Map<string, RecordV1>();
    const projectSource = new Map<string, RecordV1>();
    const counts: Record<string, { calls: number; inputBytes: number; outputBytes: number }> = {};
    const checkpoints: Record<string, Record<string, boolean>> = {};
    for (const day of input) for (const [waveIndex, wave] of day.waves.entries()) {
      const waveLabel = { ...label, date: day.date, wave: waveIndex + 1 };
      const incoming = db.ingest(wave.records);
      assert.equal(incoming.accepted, wave.records.length, encode(incoming));
      for (const r of wave.records) arrived.set(r.id, r);
      const before = new Set(store.frames().map(f => f.id));
      assert.equal(sliceStep(db, false, wave.now).frames, wave.groups.length);
      const newFrames = store.frames().filter(f => !before.has(f.id));
      const groupRefs = newFrames.map(f => sourceRefs(f.record_ids.map(id => arrived.get(id)!)).join(",")).sort();
      assert.deepEqual(groupRefs, wave.groups.map(g => sourceRefs(g).join(",")).sort());
      assert.equal(sliceStep(db, false, wave.now).frames, 0, "Slicing again must not add duplicate frames");

      const mainIds = new Set(day.main.map(r => r.id));
      const core = wave.records.filter(r => mainIds.has(r.id));
      // Fixed upstream assignment and extractive brief based on stored user text, in both arms.
      for (const r of core) {
        const [key] = db.get(r.id)!.body.split("定为");
        projectSource.set(key!, r);
      }
      const brief = [...projectSource.values()].map(r => clauses(db.get(r.id)!.body.split("\n\n")[0]!)[0]).join("");
      store.upsertThread({ id: threadId, title: "展览统筹", status: "active", project_id: projectId,
        brief, last_ms: Date.parse(core.at(-1)!.t_end!), needs_regen: 0 });
      for (const frame of newFrames.filter(f => f.record_ids.some(id => mainIds.has(id)))) {
        store.assign(frame.id, threadId, "user", 1);
      }
      store.upsertProject({ ...store.project(projectId)!, needs_regen: 1 });

      const read = () => store.dayView(day.date, { now: wave.now, historicalDrafts: true, focus: false });
      const beforeView = read();
      const projectView = () => store.view("projects", projectId, "evidence")!;
      const publicCore = [...arrived.values()].filter(r => r.source_ref!.startsWith("展览统筹#"));
      assert.deepEqual(new Set(projectView().records.map((r: { id: string }) => r.id)), new Set(publicCore.map(r => r.id)));
      for (const r of arrived.values()) assert.equal(db.get(r.id)?.body, r.body);
      const current = publicCore.filter(r => localDateString(Date.parse(r.t_start)) === day.date);
      const readableIds = new Set([
        ...(beforeView?.drafts ?? []).flatMap((draft: Draft) => draft.record_ids ?? []),
        ...(beforeView?.detail?.items ?? []).flatMap((item: VisibleItem) => item.record_ids ?? []),
      ]);
      // A saved historical day only shows eligible late drafts. Raw access
      // above is still required for every arrival, regardless of draft policy.
      const visibleCoreBefore = current.filter(r => readableIds.has(r.id));
      if (!beforeView?.detail) assert.equal(visibleCoreBefore.length, current.length);
      const records = wave.records.map(r => ({ id: r.id, ref: r.source_ref, time: r.t_start, body: r.body, sensitivity: r.sensitivity }));
      log("slice", { ...waveLabel, records, groups: groupRefs, publicRawRecords: publicCore.length,
        draftsBefore: beforeView?.drafts?.length ?? 0, visibleCoreBefore: sourceRefs(visibleCoreBefore), read: wave.read });

      if (mode === "on-demand" && !wave.read) continue;
      const llm: LLM = { async complete<T>(req: LLMRequest) {
        assert(!encode(req).includes(privateText), "Private marker reached the responder");
        const raw = respond(req);
        const data = req.normalizeOutput ? req.normalizeOutput(raw) : raw;
        assert(ajv.validate(req.schema, data), ajv.errorsText());
        const problem = req.recheck?.(data);
        assert(!problem, problem ?? "");
        const inputBytes = bytes(req.system ?? "") + bytes(req.prompt) + bytes(encode(req.schema));
        const outputBytes = bytes(encode(raw));
        const meter = counts[req.task!] ??= { calls: 0, inputBytes: 0, outputBytes: 0 };
        meter.calls++;
        meter.inputBytes += inputBytes;
        meter.outputBytes += outputBytes;
        log("request", { ...waveLabel, task: req.task, inputBytes, outputBytes, prompt: req.prompt, output: raw });
        return { ok: true, data: data as T, ms: 0 };
      } };
      const deps = { db, llm, now: () => wave.now };
      assert((await dayStep(deps, store, day.date, wave.now)).ok);
      assert.equal(store.day(day.date)?.needs_regen, 0, "Day did not settle");
      const result = await projectStep(deps, store, wave.now);
      assert.equal(result.updated, 1, encode(result));
      assert.equal(store.project(projectId)?.needs_regen, 0);

      if (!wave.read) continue;
      const view = read()!;
      const items: VisibleItem[] = view.detail?.items ?? [];
      const projectResult = projectView();
      const texts = [view.brief, projectResult.detail?.status, projectResult.brief];
      assert(!encode([items, texts]).includes(privateText) && !encode([items, texts]).includes(suggestion));
      for (const item of items) for (const { id } of item.evidence ?? []) {
        const r = arrived.get(id);
        assert(r && r.sensitivity !== "private" && localDateString(Date.parse(r.t_start)) === day.date);
      }
      const checks: Record<string, boolean> = {};
      const publicGroups = day.waves.slice(0, waveIndex + 1).flatMap(w => w.groups)
        .filter(group => group[0]!.sensitivity !== "private");
      for (const group of publicGroups) {
        const ids = group.map(r => r.id).sort();
        checks[`segment/${sourceRefs(group).join(",")}`] = items.some(item =>
          encode(item.record_ids?.slice().sort()) === encode(ids) &&
          encode(item.evidence?.map(ref => ref.id).sort()) === encode(ids));
      }
      for (const [i, r] of current.entries()) {
        const fact = day.facts[i]!;
        checks[`items/${r.source_ref}`] = items.some(item => item.description.includes(fact) &&
          item.evidence?.some(e => e.id === r.id));
        checks[`day/${r.source_ref}`] = texts[0]?.includes(fact) ?? false;
      }
      // Build the grading oracle from fixture facts, independent of the brief and emitted requests.
      const seen = days.slice(0, days.findIndex(d => d.date === day.date)).flatMap(d => [...d.facts])
        .concat(day.facts.slice(0, current.length));
      const expected = new Map(seen.map(f => [f.split("定为")[0], f]));
      for (const [name, text] of [["detail", texts[1]], ["brief", texts[2]]] as const) {
        for (const fact of expected.values()) checks[`project-${name}/${fact}`] = text?.includes(fact) ?? false;
        for (const fact of seen.filter(f => expected.get(f.split("定为")[0]) !== f)) {
          checks[`project-${name}/omits-old/${fact}`] = !!text && !text.includes(fact);
        }
      }
      checkpoints[`${day.date}/${waveIndex + 1}`] = checks;
      log("read", { ...waveLabel, view: { overview: view.brief, items, projectDetail: projectResult.detail, projectBrief: projectResult.brief },
        checks, failures: Object.keys(checks).filter(k => !checks[k]) });
    }
    const now = input.at(-1)!.waves.at(-1)!.now;
    for (const day of input) {
      const view = store.dayView(day.date, { now, historicalDrafts: true, focus: false });
      const items: VisibleItem[] = view?.detail?.items ?? [];
      const checks: Record<string, boolean> = {};
      for (const [i, fact] of day.facts.entries()) {
        const record = day.main[i]!;
        checks[`items/${record.source_ref}`] = items.some(item => item.description.includes(fact) &&
          item.evidence?.some(ref => ref.id === record.id));
        checks[`day/${record.source_ref}`] = view?.brief?.includes(fact) ?? false;
      }
      checkpoints[`${day.date}/reread`] = checks;
      log("reread", { ...label, date: day.date, overview: view?.brief, checks });
    }
    const total = { calls: 0, inputBytes: 0, outputBytes: 0 };
    for (const meter of Object.values(counts)) {
      total.calls += meter.calls;
      total.inputBytes += meter.inputBytes;
      total.outputBytes += meter.outputBytes;
    }
    log("meter", { ...label, counts, total });
    return checkpoints;
  } finally {
    ctx.cleanup();
  }
}

log("settings", { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, days, model: "offline request-only extractor",
  proxy: "UTF-8 bytes of system + prompt + schema and mock JSON output; no provider envelope, tokens, caches or billing" });
checkMidnightSlicing();
for (const scenario of ["light", "heavy"] as const) {
  const input = workload(scenario);
  const eager = await replay(scenario, "eager", input);
  const onDemand = await replay(scenario, "on-demand", input);
  const paired = { bothPass: 0, eagerOnly: 0, onDemandOnly: 0, bothFail: 0 };
  assert.deepEqual(Object.keys(eager), Object.keys(onDemand));
  for (const [checkpoint, baseline] of Object.entries(eager)) {
    const candidate = onDemand[checkpoint]!;
    assert.deepEqual(Object.keys(baseline), Object.keys(candidate));
    for (const [check, pass] of Object.entries(baseline)) {
      paired[pass ? candidate[check] ? "bothPass" : "eagerOnly" : candidate[check] ? "onDemandOnly" : "bothFail"]++;
    }
  }
  log("paired", { scenario, checkpoints: Object.keys(eager).length, ...paired });
  if (paired.eagerOnly || paired.onDemandOnly || paired.bothFail) process.exitCode = 1;
}
