import { afterEach, beforeEach, expect, test } from "bun:test";
import { toLocalIso } from "../../packages/record/index.ts";
import { fixture, setup } from "./helpers.ts";
import { DistillStore } from "../src/distill/store.ts";
import { assignStep, LIMITS, type LLM } from "../src/distill/run.ts";
import { assignmentWork, type AssignmentFrame } from "../src/distill/assignment-plan.ts";
import { withModelCooldown } from "../src/distill/cooldown.ts";
import { updateGeneral } from "../src/general-settings.ts";
import type { AssignOutput, FrameView } from "../src/distill/prompts.ts";
import type { LLMRequest } from "../src/llm/types.ts";

const start = new Date("2026-10-03T10:00:00").getTime(), now = start + 3_600_000;
const size = LIMITS.assignBatch;
let ctx: ReturnType<typeof setup>, store: DistillStore;
beforeEach(() => {
  ctx = setup();
  store = new DistillStore(ctx.db);
  updateGeneral(ctx.db, { language: "zh" });
});
afterEach(() => ctx.cleanup());

function seed(n: number) {
  store.upsertThread({ id: "a", title: "北馆布展", status: "active", last_ms: start - 1000 });
  store.upsertThread({ id: "b", title: "南馆布展", status: "active", last_ms: start });
  const records = Array.from({ length: n }, (_, i) => fixture({
    source: "android.audio", source_ref: "clip-" + i, kind: "span",
    body: i % 2 ? "我：南馆展架已经组装。" : "我：北馆展架已经组装。",
    t_start: toLocalIso(start + 30_000 * i), t_end: toLocalIso(start + 30_000 * i + 21_000),
  }));
  expect(ctx.db.ingest(records).accepted).toBe(n);
  ctx.db.db.transaction(() => {
    for (const [i, r] of records.entries()) store.createFrame({
      id: "frame-" + i, key: "audio:" + r.source_ref, record_ids: [r.id],
      t_start_ms: Date.parse(r.t_start), t_end_ms: Date.parse(r.t_end!), chars: r.body.length, private: 0, status: "new",
    });
  })();
  return records;
}

type Decision = AssignOutput["items"][number];
function model(inspect?: (items: Decision[], req: LLMRequest, call: number) => string | void) {
  const sent: string[][] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    const frames = JSON.parse(req.prompt.split("<data>\n").at(-1)!.split("\n</data>")[0]!) as FrameView[];
    sent.push(frames.map(f => req.refs![f.id]!));
    const items: Decision[] = frames.map(f => {
      const target = f.records[0]!.excerpt.includes("南馆") ? "b" : "a";
      const ref = Object.keys(req.refs!).find(k => req.refs![k] === target)!;
      return { frame_id: f.id, thread_id: ref, new_thread_title: null, ignore: false, confidence: 0.96 };
    });
    const error = inspect?.(items, req, sent.length);
    if (error) return { ok: false, error, ms: 1 };
    return { ok: true, data: { items: items.reverse() } as T, ms: 1 };
  } };
  return { sent, run: (backend = llm) => assignStep({ db: ctx.db, llm: backend }, store, now), llm };
}

test("两页录音只发一份候选，乱序回复仍逐段落库，第二轮不再发送", async () => {
  const records = seed(size * 2);
  const m = model();
  expect(await m.run()).toMatchObject({ calls: 1, assigned: size * 2, failed: 0 });
  expect(m.sent[0]).toEqual(records.map((_, i) => "frame-" + i));
  for (const [i, r] of records.entries()) {
    expect(ctx.db.db.prepare("SELECT thread_id FROM assignments WHERE frame_id=?").get("frame-" + i))
      .toEqual({ thread_id: i % 2 ? "b" : "a" });
    expect(ctx.db.get(r.id)?.body).toBe(r.body);
  }
  expect(await m.run()).toMatchObject({ calls: 0 });
});

test("前页新建候选后只重算后页，候选转正后同一批的后续引用也落到新事项", async () => {
  seed(size + 3);
  const m = model((items, req, call) => {
    if (call === 1) {
      items[size - 1]!.thread_id = null;
      items[size - 1]!.new_thread_title = "展架交付验收";
    } else {
      const ref = Object.keys(req.refs!).find(k => req.refs![k]!.startsWith("cand:"));
      expect(ref).toBeTruthy();
      for (const item of items) item.thread_id = ref!;
    }
  });
  expect(await m.run()).toMatchObject({ calls: 2, assigned: size + 3, created_threads: 1, ignored: 0, candidates: 0 });
  expect(m.sent[1]).toEqual(m.sent[0]!.slice(size));
  expect(ctx.db.db.prepare("SELECT count(*) AS n FROM assignments a JOIN threads t ON a.thread_id=t.id WHERE t.title=?")
    .get("展架交付验收")).toEqual({ n: 4 });
});

test.each(["missing", "duplicate", "conflict", "unknown", "content_refused:422", "schema_mismatch", "bad_request:413"])("合批异常退回原两页，不保留局部错误归属（%s）", async problem => {
  seed(size + 4);
  const m = model((items, _req, call) => {
    if (call !== 1) return;
    items[0]!.thread_id = null;
    items[0]!.ignore = true;
    if (problem === "missing") items.pop();
    else if (problem === "duplicate") items.at(-1)!.frame_id = items[1]!.frame_id;
    else if (problem === "unknown") items.push({ ...items[0]!, frame_id: "extra" });
    else if (problem === "conflict") items.at(-1)!.ignore = true;
    else return problem;
  });
  expect(await m.run()).toMatchObject({ calls: 3, assigned: size + 4, ignored: 0, failed: 0 });
  expect(m.sent.map(page => page.length)).toEqual([size + 4, size, 4]);
  expect(m.sent.slice(1).flat()).toEqual(m.sent[0]!);
});

test("网络和额度故障不放大请求，新片段留待下一轮", async () => {
  seed(size + 1);
  for (const error of ["network", "quota", "rate_limited:429", "auth", "bad_request:404", "server_error:529"]) {
    const m = model(() => error);
    expect(await m.run()).toMatchObject({ calls: 1, assigned: 0, failed: size + 1 });
  }
  expect(await model().run()).toMatchObject({ assigned: size + 1, failed: 0 });
});

test("新到的录音不能让刚被拦下的原批次重新发送，未拦截的部分照常归属", async () => {
  seed(size + 2);
  ctx.db.db.prepare("UPDATE frames SET status='ignored' WHERE t_start_ms>=?").run(start + size * 30_000);
  const blocked = model(() => "content_refused");
  expect(await blocked.run(withModelCooldown(blocked.llm, store, () => now))).toMatchObject({ calls: 1, failed: 0 });
  ctx.db.db.prepare("UPDATE frames SET status='new' WHERE status='ignored'").run();
  const rest = model();
  expect(await rest.run(withModelCooldown(rest.llm, store, () => now))).toMatchObject({ calls: 1, assigned: 2, failed: 0 });
  expect(rest.sent).toEqual([["frame-" + size, "frame-" + (size + 1)]]);
});

test("等待合批时人工移出事项，即使片段状态回到 new 也作废旧答案", async () => {
  const records = seed(size + 1);
  const m = model(() => {
    store.assign("frame-0", "a", "user", 1);
    store.detachRecord(records[0]!.id);
  });
  expect(await m.run()).toMatchObject({ assigned: 0, failed: size + 1 });
  expect(store.rejectedThreads("frame-0")).toEqual(["a"]);
  expect(ctx.db.db.prepare("SELECT COUNT(*) AS n FROM assignments").get()).toEqual({ n: 0 });
});

test("候选在等待期间被编辑，旧判断丢弃，不覆盖新内容", async () => {
  seed(size + 1);
  const m = model(() => { store.upsertThread({ ...store.thread("b")!, title: "南馆消防验收" }); });
  expect(await m.run()).toMatchObject({ assigned: 0, failed: size + 1 });
  expect(store.thread("b")?.title).toBe("南馆消防验收");
  expect(store.frames().every(f => f.status === "new")).toBe(true);
});

test("退回小批后仍漏答，只留漏掉的一段下轮重试", async () => {
  seed(size + 1);
  const m = model((items, _req, call) => { if (call < 3) items.pop(); });
  expect(await m.run()).toMatchObject({ calls: 3, assigned: size, ignored: 0 });
  const retry = model();
  expect(await retry.run()).toMatchObject({ calls: 1, assigned: 1 });
  expect(retry.sent[0]).toEqual(["frame-" + (size - 1)]);
});

test("等待合批期间的人工归属不会被覆盖，其余原文下轮接续", async () => {
  seed(size + 1);
  const m = model(() => { store.assign("frame-0", "b", "user", 1); });
  expect(await m.run()).toMatchObject({ calls: 1, assigned: 0, failed: size + 1 });
  expect(await model().run()).toMatchObject({ calls: 1, assigned: size });
  expect(ctx.db.db.prepare("SELECT thread_id,method FROM assignments WHERE frame_id='frame-0'").get())
    .toEqual({ thread_id: "b", method: "user" });
});

test("保留原分批预算、跨日、长间隔、私密、排除、AI 会话及手写材料的边界", () => {
  const audio: AssignmentFrame = {
    f: { id: "f", key: "audio:1", record_ids: ["r"], t_start_ms: start, t_end_ms: start, chars: 2, private: 0, status: "new" },
    v: { id: "f", key: "audio:1", start: "10:00", end: "10:00", private: false,
      records: [{ id: "r", title: "合成", source: "mac.audio", excerpt: "我：核对。" }] },
  };
  const plan = (other: AssignmentFrame, rejected: string[] = [], early = false, budget = LIMITS.assignChars) =>
    assignmentWork([[audio], [other]], rejected, early, budget);
  expect(plan(audio)).toHaveLength(1);
  expect(plan(audio, [], false, 1)).toHaveLength(2);
  expect(plan(audio, ["t"])).toHaveLength(2);
  expect(plan(audio, [], true)).toHaveLength(2);
  expect(plan({ ...audio, f: { ...audio.f, t_end_ms: start + 86_400_000 } })).toHaveLength(2);
  expect(plan({ ...audio, f: { ...audio.f, t_start_ms: start + 660_000, t_end_ms: start + 660_000 } })).toHaveLength(2);
  expect(plan({ ...audio, v: { ...audio.v, private: true } })).toHaveLength(2);
  for (const source of ["manual.note", "manual.correction", "codex.session", "note"]) {
    expect(plan({ ...audio, v: { ...audio.v, records: [{ ...audio.v.records[0]!, source }] } })).toHaveLength(2);
  }
});
