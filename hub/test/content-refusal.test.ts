// 模型服务按内容审核拒绝一批时，只跳过被拒的那一段，同批其他段照常整理。
// 2026-12-15 的实测：当天润色 40 次调用有 37 次被拒，一段被拦就让整天停在草稿；一条事项的详细版从此不再更新。
// 全部用虚构数据和假模型。
import { afterEach, beforeEach, expect, test } from "bun:test";
import { toLocalIso, type RecordV1 } from "../../packages/record/index.ts";
import { clearContentRefusals, CONTENT_REFUSALS_KEY } from "../src/distill/cooldown.ts";
import type { ReviewDetail } from "../src/distill/day-review.ts";
import type { DayOutput, FrameView } from "../src/distill/prompts.ts";
import { DistillRequests } from "../src/distill/requests.ts";
import { dayStep, digestStep, distillRound, distillTick, touchThread, type LLM } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { localDayStart } from "../src/local-date.ts";
import type { LLMRequest } from "../src/llm/types.ts";
import { contentRevision } from "../src/runtime-log.ts";
import { fixture, setup } from "./helpers.ts";

const date = "2026-03-10", start = localDayStart(date)!, min = 60_000;
const at = (minute: number) => start + minute * min;
const overview = "小禾整理了苗圃。各处苗床已经核对。";

let ctx: ReturnType<typeof setup>, store: DistillStore;
let sent: LLMRequest[], clock: number;
/** 返回错误码就让这次调用失败。 */
let fail: (text: string, req: LLMRequest) => string | undefined;
let beforeReply: ((text: string) => void) | undefined;

const data = (req: LLMRequest) => JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(req.prompt)![1]!);
/** 一次请求里带了哪些段或片段，用正文认。 */
const texts = (req: LLMRequest): string[] => req.task === "thread_digest"
  ? (data(req) as FrameView[]).map(frame => frame.records.map(r => r.excerpt).join(" "))
  : data(req).activities.map((a: { evidence: { text: string }[] }) => a.evidence.map(e => e.text).join(" "));

const llm: LLM = { async complete<T>(req: LLMRequest) {
  const isDay = req.task === "day" || req.task === "day_polish", isDigest = req.task === "thread_digest";
  if (req.task === "day_brief") { sent.push(req); return { ok: true, data: { summary: overview } as T, ms: 1 }; }
  if (req.task === "thread_brief") { sent.push(req); return { ok: true, data: { brief: "苗圃改造有了进展。" } as T, ms: 1 }; }
  if (!isDay && !isDigest) return { ok: true, data: { items: [] } as T, ms: 1 };
  sent.push(req);
  const call_id = `call-${sent.length}`, text = texts(req).join("\n");
  ctx.db.db.prepare("INSERT INTO runtime_calls(id,at,at_ms,kind,revision) VALUES(?,?,?,'model',?)")
    .run(call_id, toLocalIso(clock), clock, contentRevision(ctx.db));
  beforeReply?.(text);
  const error = fail(text, req);
  if (error) return { ok: false, error, ms: 1, call_id };
  if (isDay) {
    const output: DayOutput = { highlight: null, omissions: [], items: data(req).activities.map(
      (a: { key: string; evidence: { key: string; text: string; secondary?: boolean }[] }) => ({
        activity: a.key, content: "result", title: "苗圃进展", description: a.evidence[0]!.text,
        refs: [a.evidence.find(e => !e.secondary)!.key] })) };
    return { ok: true, data: output as T, ms: 1, call_id };
  }
  const previous = JSON.parse(/"progress":("(?:[^"\\]|\\.)*")/.exec(req.prompt)?.[1] ?? '""') as string;
  return { ok: true, ms: 1, call_id, data: { title: "苗圃改造", domain: "work", in_project: false, status_hint: "active",
    new_facts: [], invalidate: [], detail: { goal: "改造苗圃", progress: [previous, text].filter(Boolean).join("\n"),
      artifacts: { files: [], urls: [], commands: [], people: [] }, quotes: [] } } as T };
} };

beforeEach(() => {
  ctx = setup();
  updateGeneral(ctx.db, { language: "zh" });
  store = new DistillStore(ctx.db);
  store.setState("general_settings", { language: "zh", timeline_polish: "after_segment", timeline_overview: "nightly" });
  sent = [];
  fail = text => text.includes("敏感") ? "content_refused:422" : undefined;
  beforeReply = undefined;
});
afterEach(() => ctx.cleanup());

const deps = (now: number) => { clock = now; return { db: ctx.db, now: () => now, llm, log: () => {} }; };
const round = (minute: number, slow = false) => distillRound(deps(at(minute)), { slow, days: "all", enabledDefault: at(minute) });
const close = (minute: number) => dayStep(deps(at(minute)), store, date, at(minute));
const save = (...records: RecordV1[]) => expect(ctx.db.ingest(records).accepted).toBe(records.length);
const session = (minute: number, ref: string, text: string) => fixture({
  source: "codex.session", kind: "span", source_ref: ref, title: ref,
  t_start: toLocalIso(at(minute)), t_end: toLocalIso(at(minute + 2)), body: `[我] ${text}`,
});
const threeSegments = () => {
  const records = [session(400, "north", "北棚完成验收。"), session(440, "blocked", "敏感的合成段落。"), session(480, "west", "西棚换好了窗户。")] as const;
  save(...records);
  return records;
};
const dayCalls = () => sent.filter(req => req.task === "day" || req.task === "day_polish").map(texts);
const overviews = () => sent.filter(req => req.task === "day_brief").length;
const detail = () => store.day(date)!.detail as ReviewDetail;
const published = () => detail().items.map(item => item.id);
const drafts = (minute: number) => (store.dayView(date, { now: at(minute) })!.drafts ?? []).map((d: { id: string }) => d.id);
const checkpoint = (id: string) => detail().polished_segments!.find(segment => segment.id === id);
const applied = (state: string) => (ctx.db.db.prepare("SELECT id FROM runtime_calls WHERE application_state=? ORDER BY rowid")
  .all(state) as { id: string }[]).map(row => row.id);
const clearRefusals = () => store.setState(CONTENT_REFUSALS_KEY, null);

test("当天三段里一段被内容审核拒绝：另外两段发布，被拒的留草稿、不扣重试次数，之后不再发它", async () => {
  const [north, blocked, west] = threeSegments();
  expect((await round(560)).today).toEqual({ calls: 5, ok: true, refused: 1, failed: 0 });
  const [a, b, c] = ["北棚完成验收。", "敏感的合成段落。", "西棚换好了窗户。"];
  expect(dayCalls()).toEqual([[a, b, c], [a, b], [a], [b], [c]]);
  expect(published()).toEqual([north.id, west.id]);
  expect(drafts(560)).toEqual([blocked.id]);
  expect(store.dayView(date, { now: at(560) })!.failed).toBeUndefined();
  // 每个写成的子调用都算已采用。
  expect(applied("applied")).toEqual(["call-3", "call-5"]);

  expect((await round(575)).today).toEqual({ calls: 0, ok: true, refused: 1, failed: 0 });
  const late = session(530, "east", "东棚装好了支架。");
  save(late);
  await round(590);
  expect(dayCalls().slice(5)).toEqual([["东棚装好了支架。"]]);
  expect(published()).toEqual([north.id, west.id, late.id]);
  expect(checkpoint(blocked.id)?.failure).toBeUndefined();

  // 保存模型设置会清空缓存：这一段再试一次。
  clearRefusals();
  fail = () => undefined;
  await round(605);
  expect(dayCalls().slice(6)).toEqual([["敏感的合成段落。"]]);
  expect(published()).toContain(blocked.id);
  expect(drafts(605)).toEqual([]);
});

test("过往日期收尾时一段被拒：其他段和概述照常写，这天算收尾完成", async () => {
  const [north, blocked, west] = threeSegments();
  const closing = await distillRound(deps(at(1500)), { slow: true, days: "all", enabledDefault: at(0) });
  expect(closing.days).toEqual({ calls: 6, done: 1, pending: 0 });
  expect(published()).toEqual([north.id, west.id]);
  expect(drafts(1500)).toEqual([blocked.id]);
  expect(store.day(date)).toMatchObject({ needs_regen: 0, brief: overview });
  expect(overviews()).toBe(1);
  expect(checkpoint(blocked.id)?.failure).toBeUndefined();
  expect(store.dayView(date, { now: at(1500) })!.failed).toBeUndefined();

  // 又收到一段补传的记录：只发新的。
  const late = session(700, "east", "东棚装好了支架。");
  save(late);
  store.upsertDay({ date, needs_regen: 1 });
  expect(await close(1560)).toMatchObject({ ok: true });
  expect(dayCalls().slice(5)).toEqual([["东棚装好了支架。"]]);
  expect(store.day(date)?.needs_regen).toBe(0);
});

test("白天已发布其他段，收尾时只剩一段仍被拒：照常写概述，不留待整理", async () => {
  const [north, blocked] = threeSegments();
  await round(560);
  expect(published()).toContain(north.id);
  clearRefusals();
  expect(await close(1500)).toEqual({ calls: 2, ok: true });
  expect(dayCalls().at(-1)).toEqual(["敏感的合成段落。"]);
  expect(store.day(date)).toMatchObject({ needs_regen: 0, brief: overview });
  expect(drafts(1500)).toEqual([blocked.id]);
});

test("整批每一段都被拒：当天和收尾都按被拒返回，留作草稿，不标失败也不重发", async () => {
  const records = [session(400, "one", "敏感段甲。"), session(440, "two", "敏感段乙。")];
  save(...records);
  expect((await round(560)).today).toEqual({ calls: 3, ok: false, error: "content_refused", refused: 2, failed: 0 });
  expect((await round(575)).today).toEqual({ calls: 0, ok: false, error: "content_refused", refused: 2, failed: 0 });
  const closing = await distillRound(deps(at(1500)), { slow: true, days: "all", enabledDefault: at(0) });
  expect(closing.days).toEqual({ calls: 0, done: 0, pending: 0, refused: 1 });
  expect(sent).toHaveLength(3);
  expect(drafts(1500)).toEqual(records.map(r => r.id));
  expect(store.dayView(date, { now: at(1500) })!.failed).toBeUndefined();
});

test.each(["today", "close"] as const)("%s 拆分中途超时：写成的照常发布，超时的下一轮单独再发、不扣次数，被拒的不再发", async mode => {
  const [north, blocked, west] = threeSegments();
  const step = (minute: number) => mode === "today" ? round(minute) : close(1000 + minute);
  const now = (minute: number) => mode === "today" ? minute : 1000 + minute;
  fail = text => text.includes("敏感") ? "content_refused:422" : text === "西棚换好了窗户。" ? "timeout" : undefined;
  await step(560);
  expect(published()).toEqual([north.id]);
  expect(new Set(drafts(now(560)))).toEqual(new Set([blocked.id, west.id]));
  expect(checkpoint(west.id)?.failure).toBeUndefined();
  expect(store.dayView(date, { now: at(now(560)) })!.failed).toBeUndefined();
  if (mode === "close") expect(store.day(date)?.needs_regen).toBe(1);

  fail = text => text.includes("敏感") ? "content_refused:422" : undefined;
  await step(575);
  expect(dayCalls().slice(5)).toEqual([["西棚换好了窗户。"]]);
  expect(published()).toEqual([north.id, west.id]);
  expect(drafts(now(575))).toEqual([blocked.id]);
  if (mode === "close") expect(store.day(date)).toMatchObject({ needs_regen: 0, brief: overview });
});

test("拆开后没有一段写成时，按超时返回；这天照旧标记没做完", async () => {
  save(session(400, "one", "敏感段甲。"), session(440, "two", "西棚换好了窗户。"));
  fail = text => text.includes("敏感") ? "content_refused:422" : "timeout";
  expect(await close(1500)).toEqual({ calls: 3, ok: false, error: "timeout" });
  expect(store.day(date)?.needs_regen).toBe(1);
  expect(store.dayView(date, { now: at(1500) })!.failed).toBe(true);
});

test("拆分中途遇到限流：整轮停下，已写成的子调用记为未采用，恢复后不再带被拒的段", async () => {
  const [north, blocked, west] = threeSegments();
  fail = text => text.includes("敏感") ? "content_refused:422" : text === "西棚换好了窗户。" ? "rate_limited" : undefined;
  expect((await round(560)).stopped).toBe("rate_limited");
  expect(applied("discarded")).toEqual(["call-3"]);
  expect(applied("applied")).toEqual([]);
  expect(drafts(560)).toEqual([north.id, blocked.id, west.id]);
  fail = text => text.includes("敏感") ? "content_refused:422" : undefined;
  await round(600);
  expect(dayCalls().slice(5)).toEqual([["北棚完成验收。", "西棚换好了窗户。"]]);
  expect(published()).toEqual([north.id, west.id]);
});

test("拆分中途删掉记录：不再把旧材料发出去，已写成的也不采用", async () => {
  const [north, blocked, west] = threeSegments();
  beforeReply = text => { if (text === "北棚完成验收。") ctx.db.delete(west.id); };
  await round(560);
  expect(dayCalls()).toHaveLength(3);
  expect(applied("applied")).toEqual([]);
  expect(store.day(date)?.detail?.items ?? []).toEqual([]);
  beforeReply = undefined;
  await round(575);
  expect(dayCalls().slice(3).flat()).not.toContain("西棚换好了窗户。");
  expect(published()).toEqual([north.id]);
  expect(drafts(575)).toEqual([blocked.id]);
});

test("被拦的是随请求带上的前文时，不能把新的段记成被拒", async () => {
  save(session(400, "north", "北棚完成验收。"));
  await round(440);
  const next = session(450, "west", "西棚换好了窗户。");
  save(next);
  fail = (_text, req) => data(req).recent?.length ? "content_refused:422" : undefined;
  expect((await round(500)).today).toMatchObject({ calls: 2, ok: true, failed: 0 });
  expect(published()).toContain(next.id);
});

test("点“现在整理”：被拒的段不说成“下一轮自动再试”，只剩被拒的段时照实返回被拒", async () => {
  const [north, blocked, west] = threeSegments();
  store.setState("general_settings", { language: "zh", timeline_polish: "nightly", timeline_overview: "nightly" });
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(499), enabledDefault: at(0) };
  const organize = async (minute: number) => {
    const { request } = requests.organizeNow(at(minute), "test-mac");
    await distillTick(deps(at(minute + 1)), state);
    return requests.get(request!.id);
  };
  expect(await organize(500)).toMatchObject({ status: "done", unfinished_drafts: 0 });
  expect(published()).toEqual([north.id, west.id]);
  expect(drafts(501)).toEqual([blocked.id]);
  expect(await organize(510)).toMatchObject({ error: "content_refused" });
  expect(dayCalls()).toHaveLength(5);
});

// ---------------- 事项详细版 ----------------

/** 每段记录各成一个片段，片段就是模型一次处理的最小单位。 */
function addFrame(id: string, minute: number, text: string) {
  const record = session(minute, id, text);
  save(record);
  store.createFrame({ id, key: "app:codex", record_ids: [record.id], t_start_ms: at(minute), t_end_ms: at(minute + 2),
    chars: text.length, private: 0, status: "new" });
  store.assign(id, "t", "user", 1);
  touchThread(store, "t", store.frames().find(frame => frame.id === id)!);
}
function seedThread(...items: string[]) {
  store.upsertThread({ id: "t", title: "苗圃改造", status: "active", domain: "work", needs_regen: 1 });
  items.forEach((text, i) => addFrame(`f${i + 1}`, 400 + i * 40, text));
}
const digest = (minute: number) => digestStep(deps(at(minute)), store, at(minute));
const digestCalls = () => sent.filter(req => req.task === "thread_digest").map(req => texts(req).map(t => t.replace("[我] ", "")));
const progress = () => (store.thread("t")!.detail as { progress: string }).progress;
const mark = () => store.getState<{ frames: string[]; parts?: string[] }>("digest:t");

test("事项三个片段里一个被拒：其余写进详细版和一句话，不再待整理；清空缓存又有新片段时再试", async () => {
  seedThread("北棚完成验收。", "敏感的合成片段。", "西棚换好了窗户。");
  expect(await digest(560)).toMatchObject({ calls: 6, updated: 1, failed: 0, refused: 1 });
  expect(digestCalls()).toEqual([["北棚完成验收。", "敏感的合成片段。", "西棚换好了窗户。"],
    ["北棚完成验收。", "敏感的合成片段。"], ["北棚完成验收。"], ["敏感的合成片段。"], ["西棚换好了窗户。"]]);
  expect(progress()).toContain("北棚完成验收。");
  expect(progress()).toContain("西棚换好了窗户。");
  expect(store.thread("t")).toMatchObject({ needs_regen: 0, brief: "苗圃改造有了进展。" });
  expect(mark()?.frames).toEqual(["f1", "f3"]);

  expect(await digest(575)).toMatchObject({ calls: 0, failed: 0 });
  // 缓存还在：新片段照常写，被拒的不带上。
  addFrame("f4", 600, "东棚装好了支架。");
  expect(await digest(640)).toMatchObject({ calls: 2, updated: 1, failed: 0, refused: 1 });
  expect(digestCalls().slice(5)).toEqual([["东棚装好了支架。"]]);
  expect(store.thread("t")?.needs_regen).toBe(0);

  clearRefusals();
  fail = () => undefined;
  addFrame("f5", 660, "南棚铺好了地膜。");
  expect(await digest(700)).toMatchObject({ updated: 1, failed: 0 });
  expect(digestCalls().slice(6)).toEqual([["敏感的合成片段。", "南棚铺好了地膜。"]]);
  expect(progress()).toContain("敏感的合成片段。");
  expect(progress()).toContain("北棚完成验收。");
  expect(mark()?.frames.toSorted()).toEqual(["f1", "f2", "f3", "f4", "f5"]);
});

test("事项的片段全部被拒：还没有详细版时留着待整理、不重发；已有详细版时保留原文并照常收口", async () => {
  seedThread("敏感片段甲。", "敏感片段乙。");
  expect(await digest(560)).toMatchObject({ calls: 3, updated: 0, failed: 0, refused: 1 });
  expect(await digest(575)).toMatchObject({ calls: 0, updated: 0, failed: 0, refused: 1 });
  expect(store.thread("t")).toMatchObject({ needs_regen: 1, brief: null });
  addFrame("f3", 600, "东棚装好了支架。");
  expect(await digest(640)).toMatchObject({ calls: 2, updated: 1, failed: 0, refused: 1 });
  addFrame("f4", 660, "敏感片段丙。");
  expect(await digest(700)).toMatchObject({ calls: 2, updated: 1, failed: 0, refused: 1 });
  expect(progress()).toContain("东棚装好了支架。");
  expect(progress()).not.toContain("敏感");
  expect(store.thread("t")).toMatchObject({ needs_regen: 0, brief: "苗圃改造有了进展。" });
  expect(mark()?.frames).toEqual(["f3"]);
});

test("长片段拆成几份、只有一份被拒：写成的份数保留，不算整个片段处理完，来了新片段也不重建", async () => {
  seedThread("北棚的合成记录。".repeat(5_500) + "敏感的收尾。");
  expect(await digest(560)).toMatchObject({ updated: 1, failed: 0, refused: 1 });
  const before = sent.filter(req => req.task === "thread_digest").length;
  expect(before).toBeGreaterThan(1);
  expect(mark()).toMatchObject({ frames: [], parts: [expect.any(String)] });
  expect(store.thread("t")).toMatchObject({ needs_regen: 0, brief: "苗圃改造有了进展。" });
  addFrame("f2", 600, "东棚装好了支架。");
  expect(await digest(640)).toMatchObject({ calls: 2, updated: 1, failed: 0, refused: 1 });
  expect(digestCalls().slice(before)).toEqual([["东棚装好了支架。"]]);
  expect(progress()).toContain("北棚的合成记录。");
  expect(mark()).toMatchObject({ frames: ["f2"], parts: [expect.any(String)] });
});

test("事项拆分中途超时：写成的片段保留，下一轮只补超时的，不再发被拒的", async () => {
  seedThread("北棚完成验收。", "敏感的合成片段。", "西棚换好了窗户。");
  fail = text => text.includes("敏感") ? "content_refused:422" : text === "[我] 西棚换好了窗户。" ? "timeout" : undefined;
  expect(await digest(560)).toMatchObject({ calls: 5, updated: 0, failed: 1, refused: 1 });
  expect(store.thread("t")?.needs_regen).toBe(1);
  expect(mark()?.frames).toEqual(["f1"]);
  fail = text => text.includes("敏感") ? "content_refused:422" : undefined;
  expect(await digest(575)).toMatchObject({ calls: 2, updated: 1, failed: 0, refused: 1 });
  expect(digestCalls().slice(5)).toEqual([["西棚换好了窗户。"]]);
  expect(store.thread("t")?.needs_regen).toBe(0);
  expect(progress()).toContain("北棚完成验收。");
});

// ---------------- 保存模型设置后再试一次 ----------------

test("保存模型设置后，绕开被拒段收了尾的那一天重新待整理，被拒的那一段再发一次", async () => {
  const [, blocked] = threeSegments();
  const slow = (minute: number) => distillRound(deps(at(minute)), { slow: true, days: "all", enabledDefault: at(0) });
  await slow(1500);
  expect(store.day(date)?.needs_regen).toBe(0);
  expect(drafts(1500)).toEqual([blocked.id]);
  const before = dayCalls().length;
  // 没换模型时，收了尾的这一天不会再有人去发那一段。
  await slow(1560);
  expect(dayCalls()).toHaveLength(before);

  clearContentRefusals(ctx.db);
  expect(store.getState(CONTENT_REFUSALS_KEY)).toBeNull();
  expect(store.day(date)?.needs_regen).toBe(1);
  fail = () => undefined;
  expect((await slow(1620)).days).toMatchObject({ done: 1, pending: 0 });
  expect(dayCalls().slice(before)).toEqual([["敏感的合成段落。"]]);
  expect(published()).toContain(blocked.id);
  expect(drafts(1620)).toEqual([]);
  expect(store.day(date)?.needs_regen).toBe(0);
});

test("保存模型设置后，绕开被拒片段收了口的事项重新待整理，被拒的片段再发一次", async () => {
  seedThread("北棚完成验收。", "敏感的合成片段。", "西棚换好了窗户。");
  await digest(560);
  expect(store.thread("t")?.needs_regen).toBe(0);
  const before = digestCalls().length;
  // 没换模型、也没有新内容时，这条事项不再处理。
  expect(await digest(575)).toMatchObject({ calls: 0 });

  clearContentRefusals(ctx.db);
  expect(store.thread("t")?.needs_regen).toBe(1);
  fail = () => undefined;
  expect(await digest(600)).toMatchObject({ updated: 1, failed: 0 });
  expect(digestCalls().slice(before)).toEqual([["敏感的合成片段。"]]);
  expect(progress()).toContain("敏感的合成片段。");
  expect(store.thread("t")?.needs_regen).toBe(0);
  expect(mark()?.frames.toSorted()).toEqual(["f1", "f2", "f3"]);
});

test("清空拦截记录不动没被拦过的日期和事项，放弃的事项也不重新待整理", async () => {
  seedThread("北棚完成验收。", "敏感的合成片段。");
  await digest(560);
  store.upsertThread({ ...store.thread("t")!, status: "abandoned" });
  store.upsertThread({ id: "other", title: "别的事", status: "active", domain: "work", needs_regen: 0 });
  store.upsertDay({ date: "2026-03-09", needs_regen: 0 });
  clearContentRefusals(ctx.db);
  expect(store.thread("t")?.needs_regen).toBe(0);
  expect(store.thread("other")?.needs_regen).toBe(0);
  expect(store.day("2026-03-09")?.needs_regen).toBe(0);
});
