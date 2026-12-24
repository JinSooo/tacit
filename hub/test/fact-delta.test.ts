import { afterEach, beforeEach, expect, test } from "bun:test";
import { HubDB } from "../src/db.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { applyFactDelta, threadFactInput } from "../src/distill/fact-delta.ts";
import { projectRequest } from "../src/distill/project-request.ts";
import { digestStep, projectStep, type LLM } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import type { FrameView, ThreadOutput } from "../src/distill/prompts.ts";
import type { LLMRequest } from "../src/llm/index.ts";
import { fixture, setup } from "./helpers.ts";

const now = Date.parse("2026-09-12T10:00:00Z"), at = (n: number) => new Date(now + n * 60_000).toISOString();
const title = "核对花盆", text = "青砂花盆只交付两件样品。";
let ctx: ReturnType<typeof setup>, store: DistillStore;
beforeEach(() => {
  ctx = setup();
  updateGeneral(ctx.db, { language: "zh" });
  store = new DistillStore(ctx.db);
  store.upsertProject({ id: "p", name: "花园", keys: { repos: [], hosts: [], chats: [] }, needs_regen: 1 });
  store.upsertThread({ id: "t", title, domain: "work", project_hint: "p", project_id: "p",
    brief: text, status: "active", last_ms: now, needs_regen: 1 });
});
afterEach(() => ctx.cleanup());

function attach(n: number, body = text) {
  const record = fixture({ source: "manual.note", body, t_start: at(n) });
  ctx.db.ingest([record]);
  const t = Date.parse(at(n));
  store.createFrame({ id: record.id, record_ids: [record.id], key: "test", t_start_ms: t, t_end_ms: t,
    chars: body.length, private: 0, status: "new" });
  store.assign(record.id, "t", "user", 1);
  return record;
}

function views(...records: ReturnType<typeof attach>[]): FrameView[] {
  return [{ id: "f", key: "test", start: "09:00", end: "10:00", private: false, records: records.map(r =>
    ({ id: r.id, title, source: r.source, excerpt: r.body, recorded_at: r.t_start })) }];
}

type Delta = Pick<ThreadOutput, "new_facts" | "invalidate">;
const fact = (evidence: string[], message = text): Delta["new_facts"][number] =>
  ({ kind: "next", text: message, evidence, confidence: 0.9, reason: null });
const apply = (frames: FrameView[], new_facts: Delta["new_facts"], invalidate: Delta["invalidate"] = []) =>
  ctx.db.db.transaction(() => applyFactDelta(store, "t", frames, { new_facts, invalidate }, now))();

test("相同证据重复到达只记一次，同文不同依据、原因、时间和手写确认分别保留", () => {
  const a = attach(-3), b = attach(-2), c = attach(-1), frames = views(a, b, c);
  store.writeFact({ id: "manual", thread_id: "t", project_id: "p", origin: "user",
    ...fact([a.id, b.id]), reason: undefined, valid_at: b.t_start, created_at: at(0) });
  const changes = [fact([a.id, b.id]), fact([b.id, a.id]), fact([c.id]), { ...fact([c.id]), reason: "再次确认" }];
  expect(apply(frames, changes)).toMatchObject({ inserted: 3, dropped: 0 });
  const before = threadFactInput(store, "t").checkpoint;
  expect(apply(frames, changes, [{ fact_id: "manual", replaced_by: 2 }]).inserted).toBe(0);
  expect(threadFactInput(store, "t").changedSince(before)).toBe(false);
  expect(store.facts("thread_id", "t")).toHaveLength(4);
  expect(store.fact("manual")?.invalid_at).toBeNull();
  expect(JSON.stringify(before)).not.toContain(text);
});

test("复用已存在的替代项保留下标，拒绝错引、过期证据、自替代、循环和高置信推测", () => {
  const a = attach(-3), b = attach(-2), c = attach(-1), frames = views(a, b, c);
  const first = fact([a.id], "核对数量"), second = fact([b.id], "按两件打样");
  apply(frames, [first, second]);
  const [old, fresh] = store.facts("thread_id", "t").sort((x, y) => x.valid_at.localeCompare(y.valid_at));
  const bad = [fact([c.id, "unknown"]), { ...fact([c.id]), kind: "inference" as const }];
  expect(apply(frames, bad, [{ fact_id: old!.id, replaced_by: 0 }, { fact_id: fresh!.id, replaced_by: 1 }]))
    .toEqual({ inserted: 0, dropped: 1, invalidInference: 1 });
  apply(frames, [first, second], [{ fact_id: old!.id, replaced_by: 1 }, { fact_id: fresh!.id, replaced_by: 0 }]);
  apply(frames, [first], [{ fact_id: old!.id, replaced_by: 0 }]);
  apply(views(a), [first], [{ fact_id: fresh!.id, replaced_by: 0 }]);
  expect(store.facts("thread_id", "t")).toHaveLength(2);
  apply(frames, [...bad, second], [{ fact_id: old!.id, replaced_by: 2 }]);
  expect(store.fact(old!.id)?.superseded_by).toBe(fresh!.id);
  expect(store.facts("thread_id", "t").map(f => f.id)).toEqual([fresh!.id]);
});

test("用户移出事项的记录不再通过手写事实、改口候选或旧替代链进入模型", () => {
  const a = attach(-2), b = attach(-1, "青砂花盆不再交付样品。");
  for (const r of [a, b]) store.writeFact({ id: "fact-" + r.id, thread_id: "t", project_id: "p",
    origin: r === a ? "llm" : "user", kind: "decision", text: r.body, evidence: [r.id],
    valid_at: r.t_start, created_at: r.t_start });
  expect(store.projectDecisionFacts("p")).toHaveLength(2);
  ctx.db.db.prepare("INSERT INTO frame_rejections(frame_id,thread_id,at) VALUES(?,?,?)").run(b.id, "t", at(0));
  expect(store.decisionCandidates("p", "created_at", 12).map(f => f.text)).toEqual([a.body]);
  expect(store.projectDecisionFacts("p").map(f => f.text)).toEqual([a.body]);
  expect(projectRequest(store, "p", "花园", []).prompt).not.toContain(b.body);
  store.invalidateFact("fact-" + a.id, "fact-" + b.id, "user");
  expect(threadFactInput(store, "t").history).toEqual([]);
  expect(store.fact("fact-" + b.id)?.text).toBe(b.body);
});

function model(calls: LLMRequest[], answer: (req: LLMRequest) => unknown): LLM {
  return { summaryModelKey: async () => "test", async complete<T>(req: LLMRequest) {
    calls.push(req);
    const data = answer(req);
    if (data === null) return { ok: false, ms: 0, error: "network" };
    return { ok: true, ms: 0, summaryModelKey: "test", data: data as T };
  } };
}

test("在实际提炼事务中去重。只改同编号事实的文字或所引版本，也要重写明细", async () => {
  const a = attach(-2), b = attach(-1), calls: LLMRequest[] = [];
  const llm = model(calls, req => {
    if (req.task === "thread_brief") return { brief: text };
    const entry = { ...fact(["r1"]), supports: [{ record_id: "r1", text }] };
    return { title, domain: "work", in_project: true, status_hint: "active",
      detail: { goal: "打样", progress: text, quotes: [], artifacts: { files: [], urls: [], commands: [], people: [] } },
      new_facts: req.refs?.r1 ? [entry, entry] : [], invalidate: [] };
  });
  const run = () => {
    store.upsertThread({ ...store.thread("t")!, needs_regen: 1 });
    return digestStep({ db: ctx.db, llm }, store, now);
  };
  expect(await run()).toMatchObject({ facts: 1, updated: 1, calls: 2 });
  expect(store.facts("thread_id", "t")[0]?.evidence).toEqual([a.id]);
  expect(await run()).toMatchObject({ calls: 0, failed: 0 });
  ctx.db.db.prepare("UPDATE facts SET text=? WHERE thread_id='t'").run("只打样两件。");
  expect(await run()).toMatchObject({ calls: 1, failed: 0 });
  expect(calls.at(-1)!.prompt).toContain("只打样两件。");
  ctx.db.db.prepare("UPDATE facts SET evidence=? WHERE thread_id='t'").run(JSON.stringify([b.id]));
  expect(await run()).toMatchObject({ calls: 1, failed: 0 });
  expect(await run()).toMatchObject({ calls: 0, failed: 0 });
  expect(calls.map(c => c.task)).toEqual(["thread_digest", "thread_brief", "thread_digest", "thread_digest"]);
});

test("核对过的完成依据退出临时窗口，重启后只补失败的短摘要。新的补录仍需完整核对", async () => {
  const record = attach(-2), calls: LLMRequest[] = [];
  const decide = (id: string, r: typeof record) => store.writeFact({ id, thread_id: "t", project_id: "p",
    kind: "decision", text: r.body, origin: "llm", evidence: [r.id], valid_at: r.t_start, created_at: at(-1) });
  decide("original", record);
  const llm = model(calls, req => req.task === "project"
    ? { goal: "打样", status: text, people: [], resolutions: [], decision_replacements: [] }
    : calls.length === 2 ? null : { brief: text });
  expect(await projectStep({ db: ctx.db, llm }, store, now)).toMatchObject({ calls: 2, failed: 1 });
  expect(calls[0]!.prompt).toContain(record.body);
  expect(calls[0]!.prompt).not.toContain('"completion_evidence":[]');
  const db = new HubDB(ctx.file, ctx.config.dbKey);
  try {
    store = new DistillStore(db);
    const run = async () => {
      store.upsertProject({ ...store.project("p")!, needs_regen: 1 });
      return projectStep({ db, llm }, store, now + 60_000);
    };
    expect(await run()).toMatchObject({ calls: 1, failed: 0 });
    expect(calls.at(-1)!.task).toBe("project_brief");
    expect(await run()).toMatchObject({ calls: 0, failed: 0 });
    expect(JSON.stringify(store.getState("project_output:p"))).not.toContain(text);
    const late = attach(-5, "补录旧决定，样品采用青砂。");
    decide("late", late);
    expect(await run()).toMatchObject({ calls: 1, failed: 0 });
    expect(calls.at(-1)!.task).toBe("project");
    expect(calls.at(-1)!.prompt).toContain(late.body);
    expect(await run()).toMatchObject({ calls: 0, failed: 0 });
    store.hub.db.prepare("UPDATE facts SET text='修正同编号的旧决定。' WHERE id='late'").run();
    expect(await run()).toMatchObject({ calls: 1, failed: 0 });
  } finally { db.close(); }
});

test("等待提炼时原文被撤下，旧回复不能写入事实、引文或检查点", async () => {
  const r = attach(-1);
  const llm = model([], () => {
    expect(ctx.db.delete(r.id)).toBe(true);
    return { title, domain: "work", in_project: true, status_hint: "active",
      detail: { goal: "打样", progress: text, quotes: [{ text, record_id: "r1" }] },
      new_facts: [{ ...fact(["r1"]), supports: [{ record_id: "r1", text }] }], invalidate: [] };
  });
  expect(await digestStep({ db: ctx.db, llm }, store, now)).toMatchObject({ updated: 0, facts: 0 });
  expect(store.facts("thread_id", "t")).toEqual([]);
  expect(store.getState("digest:t")).toBeNull();
  expect(store.thread("t")?.brief).toBeNull();
  expect(store.thread("t")?.detail).toBeNull();
});

test("没有进入项目进展的推测不触发重写，手工事实和同毫秒到达的新完成依据仍参与核对", async () => {
  const calls: LLMRequest[] = [];
  const llm = model(calls, req => req.task === "project"
    ? { goal: "备样", status: text, people: [], resolutions: [], decision_replacements: [] } : { brief: text });
  const run = async (minute: number) => {
    calls.length = 0;
    store.upsertProject({ ...store.project("p")!, needs_regen: 1 });
    expect((await projectStep({ db: ctx.db, llm }, store, Date.parse(at(minute)))).failed).toBe(0);
    return calls.map(c => c.task);
  };
  const add = (n: number, body: string, kind: "decision" | "inference", origin: "llm" | "user") => {
    const r = attach(n, body);
    store.writeFact({ id: kind + "-" + n, origin, kind, text: body, project_id: "p", thread_id: "t",
      confidence: kind === "inference" ? 0.5 : 1, valid_at: r.t_start, created_at: r.t_start, evidence: [r.id] });
  };
  add(-1, text, "decision", "llm");
  expect(await run(0)).toEqual(["project", "project_brief"]);
  for (const n of [1, 2, 3]) {
    add(n, "可能改用磨砂外包装。", "inference", "llm");
    expect(await run(n)).toEqual([]);
  }
  expect(store.getState("project_evidence_at:p")).toBe(now);
  add(3, "新到的两件样品已放在温室。", "decision", "llm");
  expect(await run(4)).toEqual(["project"]);
  expect(calls[0]!.prompt).not.toContain('"completion_evidence":[]');
  expect(calls[0]!.prompt).toContain("已放在温室");
  expect(await run(5)).toEqual([]);
  add(6, "手工补记，保留青砂花盆。", "decision", "user");
  expect(await run(7)).toEqual(["project"]);
  expect(calls[0]!.prompt).toContain("手工补记");
});
