import organizeNowFixtures from "../../schema/fixtures/timeline-organize-now.json";
import { summaryLength } from "../src/i18n/units.ts";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { toLocalIso, type RecordV1 } from "../../packages/record/index.ts";
import type { ReviewDetail, ReviewItem } from "../src/distill/day-review.ts";
import { openExistingHistory } from "../src/db.ts";
import { DistillRequests } from "../src/distill/requests.ts";
import { localDateString, localDayStart } from "../src/local-date.ts";
import { dayStep, distillRound, distillTick, type LLM, type LoopState } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { correctTimelineSegment } from "../src/timeline.ts";
import { readTimelineSettings, updateGeneral } from "../src/general-settings.ts";
import { fitSummary, MAX_DAY_SUMMARY_CHARS, summaryProblem, type DayOutput } from "../src/distill/prompts.ts";
import type { LLMRequest } from "../src/llm/types.ts";
import { fixture, setup } from "./helpers.ts";

const date = "2026-03-10", start = localDayStart(date)!, min = 60_000;
const at = (minute: number) => start + minute * min;
const chat = (minute: number, name: string, body: string) => fixture({
  source: "mac.wechat", t_start: toLocalIso(at(minute)), title: name, body,
  context: { chat: name, extra: { from_me: 1, sender: "小禾" } },
});
type Material = { key: string; evidence: { key: string; text: string; secondary?: boolean }[];
  retry?: { reason: string; primary_refs: string[] } };
const data = (req: LLMRequest) => JSON.parse(req.prompt.split("<data>\n")[1]!.split("\n</data>")[0]!);
const materials = (req: LLMRequest): Material[] => data(req).activities;
let ctx: ReturnType<typeof setup>, store: DistillStore, calls: LLMRequest[];
let failOverview: boolean, overviewText: string, beforePolish: (() => void) | undefined;
let overviewError: "schema_mismatch" | "rate_limit";
let dayResponse: ((req: LLMRequest, output: DayOutput) => DayOutput) | undefined;
let dayError: "schema_mismatch" | "rate_limit" | "content_refused:422" | undefined;
const llm: LLM = { async complete<T>(req: LLMRequest) {
  calls.push(req);
  let output: unknown;
  if (req.task === "day" || req.task === "day_polish") {
    if (req.task === "day_polish") beforePolish?.();
    if (dayError) return { ok: false, error: dayError, ms: 1 };
    const activities = materials(req);
    const response: DayOutput = {
      highlight: null,
      items: activities.filter(a => !a.evidence.some(e => e.text.includes("今天早呀"))).map(a => ({
        activity: a.key, content: "result", title: "苗圃进展", description: "小禾确认了这处苗床的安排。",
        refs: [a.evidence.find(e => !e.secondary)!.key],
      })),
      omissions: activities.filter(a => a.evidence.some(e => e.text.includes("今天早呀"))).map(a => ({
        activity: a.key, reason: "empty", title: "", description: "", refs: [],
      })),
    };
    output = dayResponse?.(req, response) ?? response;
  } else if (req.task === "day_brief") {
    if (failOverview) return { ok: false, error: overviewError, ms: 1 };
    output = { summary: overviewText };
  } else if (req.task === "assign") {
    output = { items: [] };
  } else return { ok: false, error: "schema_mismatch", ms: 1 };
  return { ok: true, data: output as T, ms: 1 };
} };

beforeEach(() => {
  ctx = setup();
  updateGeneral(ctx.db, { language: "zh" });
  store = new DistillStore(ctx.db);
  calls = [];
  failOverview = false;
  overviewError = "schema_mismatch";
  overviewText = "小禾确认了苗床安排。春苗已经分好。";
  beforePolish = undefined;
  dayResponse = undefined;
  dayError = undefined;
});
afterEach(() => ctx.cleanup());

const deps = (now: number) => ({ db: ctx.db, now: () => now, llm, log: () => {} });
const round = (minute: number, slow = false) => distillRound(deps(at(minute)), {
  slow, days: "all", enabledDefault: at(minute),
});
const view = (minute: number) => store.dayView(date, { now: at(minute) })!;
const polishCalls = () => calls.filter(req => req.task === "day_polish");
const overviewCalls = () => calls.filter(req => req.task === "day_brief");
const save = (...records: RecordV1[]) => expect(ctx.db.ingest(records).accepted).toBe(records.length);
const setModes = (polish: string, overview: string) =>
  store.setState("general_settings", { language: "zh", timeline_polish: polish, timeline_overview: overview });

function covers(minute: number, records: RecordV1[]) {
  const { detail, drafts = [] } = view(minute);
  const listed = new Set<string>([...detail.items.flatMap((item: { record_ids: string[] }) => item.record_ids),
    ...drafts.flatMap((item: { record_ids: string[] }) => item.record_ids), ...detail.omitted_record_ids]);
  for (const record of records) expect(listed.has(record.id)).toBe(true);
}

test("快轮只润色最后活动严格早于 30 分钟的草稿，保留锚点，省略也进入检查点", async () => {
  const done = chat(480, "东区苗床", "东边的苗床已经贴好标签。");
  const omitted = chat(500, "种植闲聊", "今天早呀，天气不错。");
  const boundary = chat(510, "西区苗床", "西边的苗床已经换土。");
  const open = chat(535, "北区苗床", "刚给北边的苗床浇了水。");
  const noise = fixture({ t_start: toLocalIso(at(520)), body: "虚构屏幕骨架" });
  save(done, omitted, boundary, open, noise);
  expect(view(540).drafts.map((item: { id: string }) => item.id)).toEqual([done.id, omitted.id, boundary.id, open.id]);

  await round(540);
  expect(polishCalls()).toHaveLength(1);
  expect(materials(polishCalls()[0]!)).toHaveLength(2);
  expect(polishCalls()[0]!.prompt).not.toContain(boundary.body);
  expect(polishCalls()[0]!.prompt).not.toContain(open.body);
  expect(view(540).detail.items.map((item: { id: string }) => item.id)).toEqual([done.id]);
  expect(view(540).drafts.map((item: { id: string }) => item.id)).toEqual([boundary.id, open.id]);
  expect(view(540).detail.omitted_record_ids).toEqual(expect.arrayContaining([omitted.id, noise.id]));
  expect(view(540).detail.cutoff).toBe(toLocalIso(at(502)));
  covers(540, [done, omitted, boundary, open, noise]);

  await round(555);
  expect(materials(polishCalls()[1]!)).toHaveLength(1);
  expect(data(polishCalls()[1]!).recent).toEqual([{ title: "苗圃进展", description: "小禾确认了这处苗床的安排。" }]);
  expect(view(555).drafts.map((item: { id: string }) => item.id)).toEqual([open.id]);
  covers(555, [done, omitted, boundary, open, noise]);
});

const session = (minute: number, ref: string, body: string) => fixture({
  source: "codex.session", kind: "span", source_ref: ref, title: ref,
  t_start: toLocalIso(at(minute)), t_end: toLocalIso(at(minute + 2)), body,
});
const dayCalls = () => calls.filter(req => req.task === "day_polish" || req.task === "day");
const inputTexts = (req: LLMRequest) => materials(req).map(a => a.evidence.map(e => e.text).join(" "));
const itemIds = (diary: ReturnType<typeof view>) => diary.detail?.items.map((item: ReviewItem) => item.id) ?? [];
const draftIds = (diary: ReturnType<typeof view>) => (diary.drafts ?? []).map((draft: ReviewItem) => draft.id);
const omission = (activity: string, reason: string) => ({ activity, reason, title: "", description: "", refs: [] });

const closeDay = (minute = 1500) => dayStep(deps(at(minute)), store, date, at(minute));
const storedReview = () => store.day(date)!.detail as ReviewDetail;

async function publishedWithContext() {
  const work = session(480, "beds", "[我] 北侧苗床已经完成翻土。");
  const message = fixture({ source: "mac.wechat", t_start: toLocalIso(at(481)), title: "苗圃值班",
    context: { chat: "苗圃值班", extra: { from_me: 0 } }, body: "工具柜钥匙在门边。" });
  save(work, message);
  await round(540);
  const previous = storedReview(), original = previous.items[0]!;
  expect(original.record_ids).not.toContain(message.id);
  // Recreate the old diary with both incidental records.
  original.record_ids.push(message.id);
  previous.polished_segments![0]!.record_ids.push(message.id);
  // 旧版把同一时刻的会话也列在正文的原文里。它既不是另一段的锚点，也没有独立计时。
  const aside = { ...session(481, "labels#1", "[我] 标签底色选了蓝色。"), t_end: toLocalIso(at(481)) };
  save(aside);
  const checkpoint = previous.polished_segments![0]!;
  for (const ids of [previous.record_ids, original.record_ids, checkpoint.record_ids, checkpoint.dependencies,
    checkpoint.model_dependencies!]) ids.push(aside.id);
  store.upsertDay({ date, detail: previous });
  expect(draftIds(view(550))).toEqual([]);
  return { work, message, aside, original };
}

test.each(["today", "close"] as const)("%s 补整理不把已随正文收录的旁注再次交给模型，迟到的新活动仍单列", async mode => {
  const { work, message, aside, original } = await publishedWithContext();
  const note = fixture({ source: "manual.note", t_start: aside.t_start, body: "苗床标签需要防水。" });
  const late = { ...session(481, "paint", "[我] 标签底色选了蓝色。"), t_end: aside.t_end };
  save(note, late);
  expect(new Set(draftIds(view(560)))).toEqual(new Set([note.id, late.id]));
  const step = (t: number) => mode === "today" ? round(t) : closeDay(1000 + t);
  await step(570);
  expect(materials(dayCalls()[1]!)).toHaveLength(2);
  expect(storedReview().items).toContainEqual(original);
  expect(storedReview().items.map(item => item.id).sort()).toEqual([work.id, note.id, late.id].sort());
  await step(580);
  expect(dayCalls()).toHaveLength(2);
  covers(mode === "today" ? 580 : 1580, [work, message, aside, note, late]);
});

test("补整理时曾作旁注的会话有了新答复，需要带回原提问，原段保留", async () => {
  const { aside, original } = await publishedWithContext();
  const reply = session(555, "labels#2", "[AI] 蓝底的标签已经印好。");
  save(reply);
  expect(draftIds(view(580))).toEqual([aside.id]);
  dayResponse = (req, out) => {
    out.items[0]!.refs = [materials(req)[0]!.evidence.at(-1)!.key];
    return out;
  };
  await round(600);
  expect(inputTexts(dayCalls()[1]!)).toEqual(["标签底色选了蓝色。 蓝底的标签已经印好。"]);
  expect(storedReview().items).toContainEqual(original);
  expect(storedReview().items.find(i => i.id === aside.id)?.record_ids).toEqual([aside.id, reply.id]);
});

test("补整理只新增折叠活动时保留全天概述，不把单条标题当成已写好的概述", async () => {
  save(session(480, "beds", "[我] 小禾确认了苗床安排。"));
  await round(540);
  await closeDay();
  expect(storedReview().summary).toBe(overviewText);
  const aside = session(720, "keys", "[我] 钥匙放回门边的工具柜。");
  save(aside);
  dayResponse = (_req, out) => { out.items[0]!.content = "empty"; return out; };
  await closeDay(1560);
  expect(storedReview().items.at(-1)).toMatchObject({ id: aside.id, quiet: true });
  expect(store.day(date)).toMatchObject({ brief: overviewText, detail: { summary: overviewText }, needs_regen: 0 });
  await closeDay(1590);
  expect(overviewCalls()).toHaveLength(1);
  expect(dayCalls()).toHaveLength(2);
});

test("只补进新的活动，概述暂时写不出来时留用上次全文，恢复后只更新概述", async () => {
  save(session(480, "beds", "[我] 小禾确认了苗床安排。"));
  await round(540);
  await closeDay();
  const first = overviewText;
  save(session(720, "gate", "[我] 温室门锁已经修好。"));
  dayResponse = (_req, out) => {
    out.items[0]!.title = "门锁修好";
    out.items[0]!.description = "温室门锁已经修好。";
    return out;
  };
  failOverview = true;
  expect((await closeDay(1560)).ok).toBe(false);
  expect(storedReview().summary).toBe(first);
  failOverview = false;
  overviewText = "苗床安排已确认。温室门锁也修好了。";
  await closeDay(1590);
  expect(store.day(date)?.brief).toBe(overviewText);
  expect(overviewCalls()).toHaveLength(3);
  expect(dayCalls()).toHaveLength(2);
});

test.each(["缺少概述", "只返回活动标题"])("首次收尾%s，用可核对的活动详情代替单条标题，不再调用模型", async mode => {
  save(session(480, "beds", "[我] 小禾确认了苗床安排。"), session(720, "gate", "[我] 温室门锁已经修好。"));
  dayResponse = (_req, out) => {
    out.items[1]!.title = "门锁修好";
    out.items[1]!.description = "温室门锁已经修好。";
    if (mode === "只返回活动标题") out.highlight = { activities: [out.items[1]!.activity], text: out.items[1]!.title };
    return out;
  };
  await closeDay();
  expect(storedReview().summary).toBe("小禾确认了这处苗床的安排。温室门锁已经修好。");
  await closeDay(1560);
  expect(calls).toHaveLength(1);
});

test("补整理时旧概述只剩活动标题，利用当天的详情恢复，明确留空的概述仍留空", async () => {
  save(session(480, "beds", "[我] 小禾确认了苗床安排。"), session(720, "gate", "[我] 温室门锁已经修好。"));
  dayResponse = (_req, out) => {
    out.items[1]!.title = "门锁修好";
    out.items[1]!.description = "温室门锁已经修好。";
    return out;
  };
  await closeDay();
  const { overview_closed: _oldFlag, ...day } = storedReview();
  const title = day.items[0]!.title;
  store.upsertDay({ date, brief: title, detail: { ...day, summary: title } });
  await closeDay(1560);
  const repaired = "小禾确认了这处苗床的安排。温室门锁已经修好。";
  expect(store.day(date)).toMatchObject({ brief: repaired, detail: { summary: repaired, overview_closed: true }, needs_regen: 0 });
  store.upsertDay({ date, brief: null, detail: { ...day, summary: null } });
  await closeDay(1590);
  expect(storedReview().summary).toBeNull();
  expect(calls).toHaveLength(1);
});

test("生成概述时收到无关屏幕记录，保存已生成的概述，原记录仍可查", async () => {
  const work = session(480, "roof", "[我] 屋顶的积水已经清理。");
  const screen = fixture({ t_start: toLocalIso(at(700)), body: "屏幕正文不进入概述" });
  save(work);
  await round(540);
  const inFlight: LLM = { complete<T>(req: LLMRequest) {
    if (req.task === "day_brief") save(screen);
    return llm.complete<T>(req);
  } };
  const result = await dayStep({ ...deps(at(1500)), llm: inFlight }, store, date, at(1500));
  expect(result.ok).toBe(true);
  expect(storedReview().summary).toBe(overviewText);
  expect(store.day(date)?.needs_regen).toBe(0);
  covers(1500, [work, screen]);
  await closeDay(1560);
  expect(overviewCalls()).toHaveLength(1);
});

test.each(["today", "close"] as const)("%s 模型等待时收到段外屏幕记录，不丢掉本批结果也不重发", async mode => {
  const work = session(480, "shed", "[我] 核对过花房的窗户尺寸。");
  const screen = fixture({ t_start: toLocalIso(at(539)), body: "屏幕正文不参与整理" });
  save(work);
  dayResponse = (_req, output) => { save(screen); return output; };
  const step = (t: number) => mode === "today" ? round(t) : closeDay(1000 + t);
  await step(540);
  expect(itemIds(view(mode === "today" ? 540 : 1540))).toEqual([work.id]);
  dayResponse = undefined;
  covers(mode === "today" ? 540 : 1540, [work, screen]);
  await step(550);
  expect(dayCalls()).toHaveLength(1);
  covers(mode === "today" ? 550 : 1550, [work, screen]);
});

test.each(["today", "close"] as const)("%s 在途活动收到同会话的迟到答复，只重试变化的段，保留同批其他结果", async mode => {
  const done = session(410, "rack", "[我] 核对了花架的高度。");
  const changed = session(480, "roof#1", "[我] 等待确认花房屋顶的尺寸。");
  const reply = { ...session(532, "roof#2", "[AI] 花房屋顶最终加宽了两米。"), t_end: toLocalIso(at(532)) };
  save(done, changed);
  dayResponse = (_req, out) => { save(reply); return out; };
  const step = (t: number) => mode === "today" ? round(t) : closeDay(1000 + t);
  await step(600);
  expect(materials(dayCalls()[0]!)).toHaveLength(2);
  expect(store.day(date)?.needs_regen).toBe(1);
  expect(storedReview().items.map(i => i.id)).toEqual([done.id]);
  const pending = storedReview().polished_segments!.find(p => p.pending)!;
  expect(pending.record_ids).toContain(reply.id);
  expect(pending.failure).toBeUndefined();
  dayResponse = undefined;
  await step(620);
  expect(materials(dayCalls()[1]!)).toHaveLength(1);
  expect(dayCalls()[1]!.prompt).toContain("花房屋顶最终加宽了两米");
  expect(dayCalls()[1]!.prompt).not.toContain("核对了花架的高度");
  expect(storedReview().items.map(i => i.id)).toEqual([done.id, changed.id]);
  await step(630);
  expect(dayCalls()).toHaveLength(2);
});

test("现在整理时补到点击前的独立活动，留下已完成的段，继续处理新草稿", async () => {
  const done = session(480, "gate", "[我] 换好了大门的门锁。");
  const late = session(410, "path", "[我] 步道编号已经更新。");
  save(done);
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(539), enabledDefault: at(540) };
  const { request } = requests.organizeNow(at(540), "test-mac");
  beforePolish = () => save(late);
  await distillTick(deps(at(545)), state, at(545));
  expect(itemIds(view(545))).toEqual([done.id]);
  expect(draftIds(view(545))).toEqual([late.id]);
  expect(requests.get(request!.id)?.status).toBe("queued");
  beforePolish = undefined;
  await distillTick(deps(at(546)), state, at(546));
  expect(requests.get(request!.id)).toMatchObject({ status: "done", unfinished_drafts: 0 });
  expect(dayCalls().map(inputTexts)).toEqual([["换好了大门的门锁。"], ["步道编号已经更新。"]]);
  expect(itemIds(view(546))).toEqual([late.id, done.id]);
});

test("现在整理仅有的活动也收到新内容时，继续整理新原文，不能发布旧结果或报未知错误", async () => {
  const first = session(480, "lamp#1", "[我] 检查了温室顶灯。");
  const late = session(484, "lamp#2", "[我] 还需要换一只灯泡。");
  save(first);
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(539), enabledDefault: at(540) };
  const { request } = requests.organizeNow(at(540), "test-mac");
  beforePolish = () => save(late);
  await distillTick(deps(at(545)), state, at(545));
  expect(itemIds(view(545))).toEqual([]);
  expect(requests.get(request!.id)?.status).toBe("queued");
  beforePolish = undefined;
  await distillTick(deps(at(546)), state, at(546));
  expect(requests.get(request!.id)).toMatchObject({ status: "done", unfinished_drafts: 0 });
  expect(inputTexts(dayCalls()[1]!)).toEqual(["检查了温室顶灯。 还需要换一只灯泡。"]);
  expect(storedReview().items[0]!.record_ids).toEqual([first.id, late.id]);
});

test.each(["excluded", "private", "assignment"] as const)("在途新增记录伴随 %s 变化时，不能沿用同批输出", async mode => {
  const first = session(410, "roof", "[我] 修缮了花房屋顶。");
  const other = session(480, "path#1", "[我] 移除了步道标记。");
  save(first, other);
  store.upsertThread({ id: "path", title: "花园步道", status: "active" });
  store.createFrame({ id: "old", key: "garden", record_ids: [other.id], t_start_ms: at(480), t_end_ms: at(482),
    chars: 1, private: 0, status: "new" });
  store.assign("old", "path", "rule", 1);
  beforePolish = () => {
    save(fixture({ t_start: toLocalIso(at(539)) }));
    if (mode === "excluded") save(session(485, "path#2", "[我] [tacit-tool-session:accuracy-eval] 检查示例。"));
    if (mode === "private") save(fixture({ source: "manual.correction", corrects: other.id, sensitivity: "private",
      t_start: toLocalIso(at(536)), body: "改为私密。" }));
    if (mode === "assignment") store.assign("old", "path", "user", 1);
  };
  await round(540);
  expect(materials(dayCalls()[0]!)).toHaveLength(2);
  expect(store.day(date)?.detail ?? null).toBeNull();
  beforePolish = undefined;
  await round(600);
  expect(itemIds(view(600))).toEqual(mode === "assignment" ? [first.id, other.id] : [first.id]);
  if (mode !== "assignment") expect(dayCalls()[1]!.prompt).not.toContain("移除了步道标记");
});

test("白天润色、夜间收尾时，三十分钟外的回执能更正待发布，后台独立回执不能冒充本人进展", async () => {
  const point = (minute: number, key: string, body: string) =>
    ({ ...session(minute, key, body), t_end: toLocalIso(at(minute)) });
  const early = session(450,"guide#0","[我] 花卉图册等审核完再发布。");
  const ask = point(515,"guide#1","[我] 继续");
  const done = point(555,"guide#2","[AI] 花卉图册 v2.3.0 已发布。");
  const other = point(600,"robot","[AI] 自动维护完成。");
  dayResponse = (req,out) => {
    for (const item of out.items) {
      const material = materials(req).find(a => a.key === item.activity)!;
      const last = material.evidence.at(-1)!;
      item.refs = [last.key];
      item.title = item.description = last.text;
    }
    return out;
  };
  save(early,ask,done,other);
  await round(660);
  expect(storedReview().items.find(i => i.id === ask.id)).toMatchObject({ active_seconds: 0, record_ids: [ask.id,done.id] });
  await closeDay();
  expect(data(overviewCalls()[0]!).map((a: { title: string }) => a.title)).toEqual([
    "花卉图册等审核完再发布。", "花卉图册 v2.3.0 已发布。",
  ]);
  await closeDay(1570);
  expect(overviewCalls()).toHaveLength(1);
});

function editPublished(item: ReviewItem, description: string, minute = 1500) {
  expect(correctTimelineSegment(store, date, item.id, {
    t_start: item.t_start, record_ids: item.record_ids, description,
  }, { now: at(minute) })?.item).toMatchObject({ description });
}

test("整日概述把两轮版本拼错时，只重写概述，原活动的两组版本都留下", async () => {
  const pairs = ["Mac 1.2.0、Android 3.0.0 已发布。", "Mac 1.3.0、Android 3.1.0 已发布。"];
  save(...pairs.map((s, i) => session(80+i*120, "map-"+i, "[我] 核对地图。\n\n[AI] " + s)));
  dayResponse = (req, out) => {
    out.items.forEach((item, i) => {
      item.title = i ? "地图修订版发布" : "地图首版发布";
      item.description = pairs[i]!;
      item.refs = [materials(req)[i]!.evidence.at(-1)!.key];
    });
    out.highlight = { activities: out.items.map(i => i.activity), text:"发布 Mac 1.3.0、Android 3.0.0。地图完成修订。" };
    return out;
  };
  overviewText = "地图修订版已发布。最新版本为 Mac 1.3.0 和 Android 3.1.0。";
  await closeDay();
  expect(dayCalls()).toHaveLength(1);
  expect(overviewCalls()).toHaveLength(1);
  expect(data(overviewCalls()[0]!).map((s:{description:string}) => s.description)).toEqual(pairs);
  const check = overviewCalls()[0]!.recheck!;
  expect(check({ summary: "发布 Mac 1.3.0、Android 3.0.0。地图完成修订。" })).toBeTruthy();
  expect(check({ summary: overviewText })).toBeNull();
  expect(storedReview().summary).toBe(overviewText);
  await closeDay(1620);
  expect(calls).toHaveLength(2);
});

test.each(["same","edited","other","install","intervening"] as const)("正文已满，只有同会话的继续回执可更新原任务，保留引用和计时（%s）", async mode => {
  const other = Array.from({length:29}, (_,i) => session(20+i*12, "beds-"+i, "[我] 第"+i+"排苗床已贴标签。"));
  const work = session(420,"guide#0","[我] 图册 v2.3.0 排版完成，待发布。");
  save(...other,work);
  dayResponse = (req,out) => {
    for (const item of out.items) {
      const last = materials(req).find(a => a.key === item.activity)!.evidence.at(-1)!;
      item.refs = [last.key];
      item.title = item.description = last.text;
    }
    return out;
  };
  await closeDay();
  const first = storedReview().items.find(i => i.id === work.id)!;
  if (mode === "edited") editPublished(first, "以我核对的顺序为准。");
  const id = mode === "other" ? "separate" : "guide";
  if (mode === "intervening") save(session(434,id+"#separate","[我] 核对展厅座位数。"));
  const ask = { ...session(445,id+"#1",mode === "install" ? "[我] 安装吧" : "[我] 继续"), t_end: toLocalIso(at(445)) };
  const reply = { ...session(480,id+"#2","[AI] 图册 v2.3.0 已发布。"), t_end: toLocalIso(at(480)) };
  save(ask,reply);
  await closeDay(1550);
  const updated = storedReview().items.find(i => i.id === first.id)!;
  expect(storedReview().items.map(i => i.id)).toEqual([...other,work].map(r => r.id));
  if (mode !== "same") {
    expect(updated.record_ids).toEqual(first.record_ids);
    expect(updated.title).toBe(first.title);
    if (mode === "edited") expect(view(1550).detail.items.at(-1).description).toBe("以我核对的顺序为准。");
    return;
  }
  expect(updated).toMatchObject({title:"图册 v2.3.0 已发布。", t_end: first.t_end, active_seconds:first.active_seconds,
    active_intervals:first.active_intervals,record_ids:[work.id,ask.id,reply.id]});
  expect(updated.evidence.map(r => r.id)).toEqual([work.id,reply.id]);
  expect(data(overviewCalls().at(-1)!).at(-1).title).toBe("图册 v2.3.0 已发布。");
  const requests = calls.length;
  await closeDay(1620);
  expect(calls).toHaveLength(requests);
  expect(storedReview().items.find(i=>i.id===first.id)).toEqual(updated);
  expect(ctx.db.delete(reply.id)).toBe(true);
  expect(JSON.stringify(store.day(date))).not.toContain("图册 v2.3.0 已发布");
});

test("已满的一天补上新版回执，仍能看见原任务上一轮的另一端版本", async () => {
  const first = session(420,"catalog#0","[我] 核对目录。\n\n[AI] Mac 1.2.0 和 Android 3.0.0 已发布。");
  const followup = session(425,"catalog#1","[我] 修正目录的显示。");
  const other = Array.from({ length:29 }, (_,i) => session(20+i*12, "plant-"+i, "[我] 第"+i+"件标本已入库。"));
  save(...other,first,followup);
  await closeDay();
  const ask = { ...session(445,"catalog#2","[我] 继续"), t_end: toLocalIso(at(445)) };
  const reply = { ...session(482,"catalog#3","[AI] Mac 1.2.1 已发布。"), t_end: toLocalIso(at(482)) };
  save(ask,reply);
  dayResponse = (req,out) => {
    const work = materials(req).find(a=>a.evidence.some(e=>e.text.includes("1.2.1")))!;
    const cited = work.evidence.find(e=>e.text.includes("3.0.0"));
    expect(cited?.secondary).toBe(true);
    expect(work.evidence.some(e=>e.text.includes("标本"))).toBe(false);
    const item = out.items.find(i=>i.activity===work.key)!;
    item.title = "目录修订版已发布";
    item.description = "Mac 更新至 1.2.1，Android 仍为 3.0.0。";
    item.refs = [cited!.key,work.evidence.at(-1)!.key];
    return out;
  };
  await closeDay(1560);
  expect(storedReview().items.at(-1)!.description).toContain("3.0.0");
  expect(storedReview().items.at(-1)!.record_ids).toEqual([first.id,followup.id,ask.id,reply.id]);
});

test("同一段里先后停掉两项时只提醒核对这段，不把原文升格为系统指令", async () => {
  save(session(10, "display", "[我] 停掉旧展板。\n\n[AI] 北侧展板已经归档。\n\n[我] 还有一块。\n\n[AI] 南侧展板也已归档。"),
    session(90, "lighting", "[我] 展厅灯怎么办？\n\n[AI] 灯具色温改为暖色。"));
  await closeDay();
  const request = dayCalls()[0]!;
  const segments = materials(request);
  const displays = segments.find(s => s.evidence.some(e => e.text.includes("北侧展板")))!;
  const lighting = segments.find(s => s.evidence.some(e => e.text.includes("灯具色温")))!;
  expect(request.system).not.toContain("北侧展板");
  expect(request.system).not.toContain("南侧展板");
  const reminders = request.system.split("\n").filter(line => line.includes("多次归档"));
  expect(reminders).toHaveLength(1);
  expect(reminders[0]).toStartWith(displays.key + " ");
  expect(reminders[0]).not.toStartWith(lighting.key + " ");
});

test("首次收尾的长活动需要重试时，不会被先答完的三十个短活动占满位置", async () => {
  const long = { ...session(10, "stopped", "[我] 日志显示进程强制停止了采集器。\n\n[我] 允许重试。"),
    t_end: toLocalIso(at(35)) };
  const short = Array.from({ length: 30 }, (_, i) => session(50 + i * 15, "label-" + i, "[我] 已更换第" + i + "排标签。"));
  save(long, ...short);
  let first = true;
  dayResponse = (req, out) => {
    const ref = materials(req).find(s => s.evidence.some(e => e.text.includes("采集器")))!;
    const item = out.items.find(i => i.activity === ref.key)!;
    item.title = first ? "采集器中断后恢复" : "采集器意外停止";
    item.description = first ? "采集器已恢复正常。" : "程序被强制停止，已获准重试，尚未确认恢复。";
    first = false;
    return out;
  };
  await closeDay();
  const already = storedReview().items.map(i => i.id);
  expect(already).toHaveLength(29);
  await closeDay(1570);
  expect(materials(dayCalls()[1]!)).toHaveLength(1);
  expect(storedReview().items.map(i => i.id)).toEqual([long.id, ...already]);
  expect(storedReview().items[0]?.description).toContain("尚未确认恢复");
});

test.each([30, 51])("重整：另有 %i 个更长的活动，旧引用不能在候选或显示名额处消失", async count => {
  const old = session(10, "garden#1", "[我] 我决定保留温室的旧标签。");
  save(old);
  expect((await closeDay()).ok).toBe(true);
  const before = storedReview().items[0]!;
  expect(before.evidence.map(ref => ref.id)).toEqual([old.id]);
  const incoming = Array.from({ length: count }, (_, i) =>
    ({ ...session(30 + i * 10, "bed-" + i + "#1", "[我] 第 " + i + " 排的苗床已浇水。"),
      t_end: toLocalIso(at(36 + i * 10)) }));
  save(...incoming);
  expect((await closeDay(1560)).ok).toBe(true);
  const after = storedReview();
  expect(after.items).toHaveLength(30);
  expect(after.items.find(item => item.id === old.id)).toEqual(before);
  expect(after.omitted_record_ids).not.toContain(old.id);
  expect(new Set([...after.items.flatMap(item => item.record_ids), ...after.omitted_record_ids])).toEqual(
    new Set([old, ...incoming].map(record => record.id)));
  expect(materials(dayCalls()[1]!)).toHaveLength(Math.min(count, 50));
  const callsBefore = calls.length;
  await closeDay(1620);
  expect(storedReview().items).toEqual(after.items);
  expect(calls).toHaveLength(callsBefore);
  expect(ctx.db.delete(old.id)).toBe(true);
  expect(store.day(date)?.detail?.items?.some((item: ReviewItem) => item.id === old.id) ?? false).toBe(false);
});

test.each(["today", "closed"])("重整：%s 人工改写的两条依据被拆开，原段保留，新活动仍可整理", async mode => {
  const first = session(480, "shed#1", "[我] 先清点了两箱苗木。");
  const second = session(485, "shed#2", "[我] 随后又补上了一箱。");
  const edit = "三箱苗木已全部清点，留作春季补栽。";
  save(first, second);
  const now = mode === "today" ? 600 : 1500;
  const run = (minute: number) => mode === "today" ? round(minute) : closeDay(minute);
  await run(now);
  const before = storedReview().items[0]!;
  expect(before.record_ids).toEqual([first.id, second.id]);
  editPublished(before, edit, now);
  store.upsertThread({ id: "extra", title: "新到苗木", status: "active" });
  store.createFrame({ id: "extra-frame", key: "shed-extra", record_ids: [second.id],
    t_start_ms: at(485), t_end_ms: at(487), chars: 8, private: 0, status: "new" });
  store.assign("extra-frame", "extra", "rule", 1);
  const fresh = session(550, "fence#1", "[我] 确认围栏上漆已经完成。");
  save(fresh);
  await run(now + 60);
  const saved = storedReview();
  expect(view(now + 60).detail.items.map((item: ReviewItem) => item.description)).toContain(edit);
  expect(saved.items).toMatchObject([before, { id: fresh.id }]);
  expect(saved.items[0]!.description).not.toBe(edit);
  expect(saved.polished_segments?.map(row => row.id).sort()).toEqual([before.id, fresh.id].sort());
  expect(materials(dayCalls()[1]!)).toHaveLength(1);
  expect(dayCalls()[1]!.prompt).not.toContain("随后又补上了一箱");
  expect(draftIds(view(now + 60))).toEqual([]);
  const requests = calls.length;
  await run(now + 120);
  expect(calls).toHaveLength(requests);
  expect(storedReview().items).toEqual(saved.items);
  // A withdrawal still wins over both the machine text and the edit.
  save(fixture({ source: "manual.correction", corrects: second.id, sensitivity: "private",
    t_start: toLocalIso(at(now + 121)), body: "不可展示的改写。" }));
  await run(now + 180);
  expect(JSON.stringify(view(now + 180))).not.toContain(edit);
  expect(storedReview().items.every(item => !item.record_ids.includes(second.id))).toBe(true);
});

test.each(["today", "closed"])("重整：%s 迟到的输入随旧段重写，模型漏答不清空，补写只引新话仍可核对旧依据", async mode => {
  const first = session(450, "planting#1", "[我] 北棚的种植区已测量完毕。");
  const late = session(454, "planting#2", "[我] 核实可再种一排。");
  const separate = session(550, "western#1", "[我] 西边的排风扇修好了。");
  const now = mode === "today" ? 600 : 1500;
  const run = (minute: number) => mode === "today" ? round(minute) : closeDay(minute);
  save(first);
  await run(now);
  const before = storedReview().items[0]!;
  save(late, separate);
  dayResponse = (_req, output) => ({ ...output, items: output.items.slice(1) });
  await run(now + 30);
  expect(storedReview().items).toMatchObject([before, { id: separate.id }]);
  expect(itemIds(view(now + 30))).toEqual([first.id, separate.id]);
  expect(draftIds(view(now + 30))).not.toContain(first.id);
  expect(view(now + 30).detail.omitted_record_ids).toEqual([late.id]);
  dayResponse = (req, output) => {
    output.items[0]!.title = "确认北棚还能种一排";
    output.items[0]!.refs = [materials(req)[0]!.evidence.find(e => e.text.includes("再种一排"))!.key];
    return output;
  };
  await run(now + 60);
  expect(materials(dayCalls()[2]!)).toHaveLength(1);
  expect(storedReview().items).toMatchObject([
    { id: first.id, title: "确认北棚还能种一排", record_ids: [first.id, late.id], evidence: [{ id: first.id }, { id: late.id }] },
    { id: separate.id },
  ]);
  await run(now + 90);
  expect(dayCalls()).toHaveLength(3);
  expect(ctx.db.delete(first.id)).toBe(true);
  expect(JSON.stringify(store.day(date))).not.toContain("确认北棚还能种一排");
});

test("重整：只有原文引用的老回顾在漏答时仍能打开，不能猜测成员范围", async () => {
  const first = session(450, "beds#1", "[我] 西区的菜畦已验收。");
  save(first);
  await closeDay();
  const published = storedReview();
  const { record_ids: _members, ...old } = published.items[0]!;
  store.upsertDay({ date, detail: { ...published, items: [old], polished_segments: undefined, item_claims: undefined } });
  const newer = session(454, "beds#2", "[我] 西侧已挂上遮阳帘。");
  save(newer);
  dayResponse = (_req, output) => ({ ...output, items: [] });
  await closeDay(1560);
  expect(store.day(date)!.detail.items).toEqual([old]);
  expect(storedReview().omitted_record_ids).not.toContain(first.id);
  expect(draftIds(view(1560))).toEqual([newer.id]);
  expect(ctx.db.delete(first.id)).toBe(true);
  expect(JSON.stringify(store.day(date))).not.toContain(old.title);
});

test("重整：旧段有了新输入，连续漏答只试三次，改写、删除和下一版输入仍然有效", async () => {
  const old = session(480, "pots#1", "[我] 紫色花盆清点完成。");
  const late = session(485, "pots#2", "[我] 白色花盆还在清点。");
  save(old);
  await closeDay();
  const before = storedReview().items[0]!;
  editPublished(before, "紫色的已经点过两遍。");
  save(late);
  dayResponse = (_req, output) => ({ ...output, items: [] });
  for (const minute of [1560, 1620, 1680, 1740]) await closeDay(minute);
  expect(dayCalls()).toHaveLength(4);
  expect(view(1740).detail.items).toMatchObject([{ id: before.id, description: "紫色的已经点过两遍。" }]);
  expect(store.day(date)?.needs_regen).toBe(0);
  dayResponse = undefined;
  const last = session(488, "pots#3", "[我] 白色的也已经清点完毕。");
  save(last);
  await closeDay(1800);
  expect(dayCalls()).toHaveLength(5);
  expect(view(1800).detail.items).toMatchObject([{ id: before.id, description: "紫色的已经点过两遍。", record_ids: [old.id, late.id, last.id] }]);
  expect(ctx.db.delete(old.id)).toBe(true);
  expect(JSON.stringify(view(1801))).not.toContain("紫色的已经点过两遍。");
});

test.each([30, 31])("重整：已收尾的 %i 段不因上限丢失或扩容，跨时区保留的当天段也占名额", async count => {
  const rows = Array.from({ length: count }, (_, i) =>
    session(20 + i * 12, "bed-" + i, "[我] 核实第 " + i + " 处水箱已装好。"));
  save(...rows);
  await round(1100);
  const before = storedReview();
  // The first archive overlaps the previous zone's boundary. The other
  // predates the current limit and was already published with 31 rows.
  store.upsertDay({ date, detail: { ...before, cutoff: before.day_end,
    ...(count === 30 ? { day_start: toLocalIso(at(21)) } : {}) } });
  const late = { ...session(650, "extra", "[我] 补录另一处水泵的维修进展。"), t_end: toLocalIso(at(675)) };
  save(late);
  for (const now of [1500, 1560]) {
    await closeDay(now);
    expect(itemIds(view(now))).toEqual(rows.map(row => row.id));
    expect(storedReview().omitted_record_ids).toContain(late.id);
  }
});

test("首次收尾：白天已润色超过八十段，保留人工改写和最长活动，其他原文仍能找到", async () => {
  const records = Array.from({ length: 83 }, (_, i) =>
    session(20 + i * 12, "irrigation-" + i, "[我] 已确认第 " + i + " 处水管通畅。"));
  records[0]!.t_end = toLocalIso(at(29));
  save(...records);
  await round(1100);
  await round(1160);
  const before = storedReview().items;
  expect(before).toHaveLength(83);
  editPublished(before.at(-1)!, "最后一排还有个接头要检查。", 1161);
  await closeDay();
  const ids = itemIds(view(1500));
  expect(ids).toHaveLength(30);
  expect(ids).toContain(records[0]!.id);
  expect(view(1500).detail.items.at(-1).description).toBe("最后一排还有个接头要检查。");
  expect(new Set([...ids, ...storedReview().omitted_record_ids])).toEqual(new Set(records.map(r => r.id)));
  await closeDay(1560);
  expect(itemIds(view(1560))).toEqual(ids);
  expect(dayCalls()).toHaveLength(2);
});

test("重整：原话明确取消计划，补写漏答时概述也不能继续说正在推进", async () => {
  const earlier = session(480, "yard#1", "[我] 正在推进庭院翻新。");
  const cancelled = session(484, "yard#2", "[我] 庭院翻新取消计划。");
  const stale = "正在推进庭院翻新";
  save(earlier);
  dayResponse = (_req, output) => {
    output.items[0]!.title = stale;
    output.items[0]!.description = `${stale}。`;
    output.highlight = { activity: output.items[0]!.activity, text: stale };
    return output;
  };
  await closeDay();
  expect(storedReview().summary).toContain(stale);
  save(cancelled);
  dayResponse = (_req, output) => ({ ...output, items: [] });
  await closeDay(1560);
  expect(storedReview().items).toHaveLength(0);
  expect(storedReview().summary).toBeNull();
  expect(draftIds(view(1560))).toContain(earlier.id);
});

test("重整：人工改写只对应第一段，收尾不得把它套在第二段上", async () => {
  setModes("nightly", "nightly");
  const first = session(537, "garden-visit#1", "[我] 花架左侧留一米。");
  const second = session(541, "garden-visit#2", "[我] 右侧调整到两米。");
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(539), enabledDefault: at(540) };
  for (const [record, minute] of [[first, 540], [second, 550]] as const) {
    save(record);
    requests.organizeNow(at(minute), "test-mac");
    expect(await distillTick(deps(at(minute)), state)).toBe("request");
  }
  const before = storedReview().items;
  expect(before).toHaveLength(2);
  const edit = "花架左侧只留一米。";
  editPublished(before[0]!, edit, 552);
  await closeDay();
  expect(view(1500).detail.items).toMatchObject([{ description: edit, record_ids: [first.id] }, before[1]]);
  expect(dayCalls()).toHaveLength(2);
});

test("重整：主列表已满，原先折叠的段写出结果后不能挤掉任何旧依据", async () => {
  const regular = Array.from({ length: 30 }, (_, i) =>
    session(15 + i * 12, "pot-" + i, "[我] 核对了第 " + i + " 个盆栽。"));
  const quiet = session(480, "rack#1", "[我] 确认花盆架的位置。");
  save(...regular, quiet);
  dayResponse = (_req, output) => { output.items.at(-1)!.content = "empty"; return output; };
  await closeDay();
  const before = storedReview().items;
  expect(before.at(-1)?.quiet).toBe(true);
  const late = session(484, "rack#2", "[我] 还要再腾出两米的空间。");
  save(late);
  dayResponse = (req, output) => {
    output.items[0]!.refs = [materials(req)[0]!.evidence.at(-1)!.key];
    return output;
  };
  await closeDay(1560);
  const after = storedReview().items;
  expect(after.filter(row => !row.quiet)).toHaveLength(30);
  expect(after.map(row => row.id)).toEqual(before.map(row => row.id));
  expect(after.at(-1)?.evidence.map(e => e.id)).toEqual([quiet.id, late.id]);
  await closeDay(1620);
  expect(dayCalls()).toHaveLength(2);
});

test("重整：同时收到的单条消息不凭空变成新活动，重复整理不再请求模型", async () => {
  const main = session(480, "gate", "[我] 已经在大门装好引导牌。");
  const aside = chat(481, "值班群", "下午接班。");
  save(main, aside);
  await closeDay();
  const before = storedReview();
  expect(before.items).toHaveLength(1);
  expect(before.items[0]!.record_ids).not.toContain(aside.id);
  const requests = calls.length;
  await closeDay(1540);
  await closeDay(1580);
  expect(calls).toHaveLength(requests);
  expect(storedReview().items).toEqual(before.items);
});

test("重整：并行活动不共享无关消息，旧编号跟着原活动往前延伸，反复整理不再重写", async () => {
  const original = session(480, "gate#2", "[我] 大门的指示牌已经挂好。");
  const aside = chat(481, "值班群", "下午接班。");
  save(original, aside);
  await closeDay();
  const before = storedReview().items[0]!;
  expect(before.record_ids).not.toContain(aside.id);
  const earlier = session(479, "gate#1", "[我] 去大门确定安装位置。");
  const parallel = { ...session(478, "toolbox#1", "[我] 清点了工具箱里的扳手。"), t_end: toLocalIso(at(484)) };
  save(parallel, earlier);
  await closeDay(1560);
  const after = storedReview().items;
  expect(after).toHaveLength(2);
  expect(after.find(item => item.id === original.id)?.record_ids).toEqual(expect.arrayContaining([original.id, earlier.id]));
  expect(after.find(item => item.id === parallel.id)?.record_ids).not.toContain(aside.id);
  const sent = dayCalls().length;
  for (const minute of [1620, 1680, 1740, 1800]) await closeDay(minute);
  expect(dayCalls()).toHaveLength(sent);
  expect(storedReview().items).toEqual(after);
});

test("重整：原段沿用的旧编号重新成为另一段的开头，两段都要能独立找到和修改", async () => {
  const first = session(480, "beds#1", "[我] 先把苗床搭起来。");
  const second = session(485, "beds#2", "[我] 给苗床装上遮阳帘。");
  const separate = session(550, "tour#1", "[我] 决定延长开放时间。");
  save(first, second);
  await closeDay();
  // A previous regrouping kept the old ID even though its anchor changed.
  const detail = storedReview();
  const original = detail.items[0]!;
  original.id = detail.polished_segments![0]!.id = separate.id;
  delete detail.item_claims;
  store.upsertDay({ date, detail });
  store.upsertThread({ id: "new-shed", title: "安装遮阳帘", status: "active" });
  store.createFrame({ id: "frame", key: "beds-extra", record_ids: [second.id],
    t_start_ms: at(485), t_end_ms: at(487), chars: 8, private: 0, status: "new" });
  store.assign("frame", "new-shed", "rule", 1);
  save(separate);
  await closeDay(1560);
  const after = storedReview();
  expect(after.items).toMatchObject([original, { record_ids: [separate.id] }]);
  expect(new Set(after.polished_segments!.map(row => row.id)).size).toBe(2);
  expect(new Set(after.items.map(row => row.id)).size).toBe(2);
  editPublished(after.items[1]!, "延长到傍晚六点。", 1562);
  await closeDay(1620);
  expect(view(1620).detail.items).toMatchObject([original, { description: "延长到傍晚六点。" }]);
  expect(storedReview().polished_segments).toHaveLength(2);
  expect(dayCalls()).toHaveLength(2);
});

test("重整：新段占用了老编号，另一个位置补写漏答，不能让两段共用编号和重试记录", async () => {
  const first = session(480, "shed#1", "[我] 花房的通道已经清理完毕。");
  const late = session(484, "shed#2", "[我] 还要移走西侧的托盘。");
  const separate = session(550, "visits#1", "[我] 周末延长开放时间。");
  save(first);
  await closeDay();
  const detail = storedReview();
  const original = detail.items[0]!;
  original.id = detail.polished_segments![0]!.id = separate.id;
  delete detail.item_claims;
  store.upsertDay({ date, detail });
  save(late, separate);
  dayResponse = (req, output) => {
    const missing = materials(req).find(a => a.evidence.some(e => e.text.includes("托盘")));
    return { ...output, items: output.items.filter(item => item.activity !== missing?.key) };
  };
  await closeDay(1560);
  const after = storedReview();
  expect(after.items).toMatchObject([original, { record_ids: [separate.id] }]);
  expect(new Set(after.items.map(item => item.id)).size).toBe(2);
  expect(new Set(after.polished_segments!.map(part => part.id)).size).toBe(after.polished_segments!.length);
  editPublished(after.items[1]!, "周末延长到六点。", 1562);
  dayResponse = undefined;
  await closeDay(1620);
  const items = view(1620).detail.items as ReviewItem[];
  expect(items.find(item => item.id === original.id)).toMatchObject({ evidence: expect.arrayContaining([original.evidence[0]!]) });
  expect(items.find(item => item.description === "周末延长到六点。")?.record_ids).toEqual([separate.id]);
  expect(items.flatMap(item => item.record_ids)).toContain(late.id);
});

test("撤下旧段时遇到并发写入，重读后完成整理，不重复调用模型", async () => {
  save(session(480, "morning#1", "[我] 温室已验收。"));
  await closeDay();
  expect(storedReview().items).toHaveLength(1);
  save(session(486, "morning#2", "[我] [tacit-tool-session:accuracy-eval] 检查示例。"));
  const other = openExistingHistory(ctx.file, ctx.config.dbKey, false);
  const withdraw = store.withdrawDayItems.bind(store);
  let attempts = 0;
  store.withdrawDayItems = (...args) => {
    if (++attempts > 1) return withdraw(...args);
    other.exec("BEGIN IMMEDIATE");
    try { withdraw(...args); } finally { other.exec("ROLLBACK"); }
  };
  calls = [];
  try { await closeDay(1560); } finally { other.close(); }
  expect(attempts).toBe(2);
  expect(storedReview().items).toHaveLength(0);
  expect(calls).toHaveLength(0);
});

test("往日持续锁忙仍整理今天，保留往日待重试，解锁后补齐", async () => {
  store.upsertDay({ date, needs_regen: 1 });
  const today = chat(1920, "东区苗床", "东边的苗床已经贴好标签。");
  save(today);
  const read = DistillStore.prototype.dayAttribution;
  const busy = spyOn(DistillStore.prototype, "dayAttribution").mockImplementation(function(this: DistillStore, ...args) {
    if (args[0] === date) throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
    return read.apply(this, args);
  });
  try {
    expect(await round(1980, true)).toMatchObject({ days: { pending: 1 }, today: { ok: true } });
    expect(store.day(date)?.needs_regen).toBe(1);
    expect(store.day(localDateString(at(1980)))?.detail).toMatchObject({ items: [{ id: today.id }] });
  } finally { busy.mockRestore(); }
  expect(await round(1995, true)).toMatchObject({ days: { pending: 0 } });
  expect(store.day(date)?.needs_regen).toBe(0);
});

test("重整：原本跨时区保留的旧段，后到的评测标记仍能撤下整场会话", async () => {
  const early = session(480, "morning#1", "[我] 温室已验收。");
  save(early);
  await closeDay();
  const old = storedReview();
  expect(old.items).toHaveLength(1);
  // The old local day ended during this activity. The source remains in
  // today's window, but an ordinary recut would reserve its original range.
  store.upsertDay({ date, detail: { ...old, day_end: toLocalIso(at(481)) } });
  save(session(486, "morning#2", "[我] [tacit-tool-session:accuracy-eval] 检查示例。"));
  await closeDay(1560);
  expect(storedReview().items).toHaveLength(0);
  expect(storedReview().summary).toBeNull();
  expect(ctx.db.get(early.id)?.body).toBe(early.body);
});

test.each(["delete", "private", "private-offline"] as const)("重整：%s 同批未直接引用的依据，旧段和概述不能从过期副本复活", async mode => {
  const old = session(480, "tree#1", "[我] 果树清点完毕。");
  const indirect = session(520, "bucket#1", "[我] 水桶已经收好。");
  save(old, indirect);
  const stale = "过期的果树和水桶清单";
  dayResponse = (_req, output) => {
    output.items[0]!.title = stale;
    output.items[0]!.description = `${stale}。`;
    output.highlight = { activity: output.items[0]!.activity, text: stale };
    return output;
  };
  await closeDay();
  const detail = storedReview();
  expect(detail.items[0]!.record_ids).toEqual([old.id]);
  expect(detail.polished_segments![0]!.model_dependencies).toContain(indirect.id);
  expect(detail.summary).toContain(stale);
  if (mode === "delete") expect(ctx.db.delete(indirect.id)).toBe(true);
  else save(fixture({ source: "manual.correction", corrects: indirect.id, sensitivity: "private",
    t_start: toLocalIso(at(1510)), body: "不再可读。" }));
  expect(JSON.stringify(store.day(date))).not.toContain(stale);
  // A stale snapshot of the remaining item has a complete-looking list of
  // direct citations. Only the original batch reveals the missing dependency.
  detail.items = detail.items.slice(0, 1);
  detail.polished_segments = detail.polished_segments!.slice(0, 1);
  store.upsertDay({ date, detail, brief: detail.summary, needs_regen: 1 });
  dayResponse = (_req, output) => ({ ...output, items: [] });
  if (mode === "private-offline") dayError = "rate_limit";
  await closeDay(1560);
  expect(JSON.stringify(store.day(date))).not.toContain(stale);
  expect(JSON.stringify(store.dayView(date, { agent: true, now: at(1560) }))).not.toContain(stale);
  expect(itemIds(view(1560))).toEqual([]);
  expect(draftIds(view(1560))).toEqual([old.id]);
});

test.each(["today", "close", "handoff"] as const)("%s 只重发引用无效的段，同批成功的段立即显示", async mode => {
  setModes("after_segment", "nightly");
  const first = session(450, "synthetic-north", "[我] 北棚完成验收。");
  const second = session(480, "synthetic-west", "[我] 西棚的窗户已经换好。");
  save(first, second);
  const now = mode === "close" ? 1500 : 550;
  const logs: Record<string, unknown>[] = [];
  const step = (minute: number) => {
    const d = { ...deps(at(minute)), log: (line: string) => logs.push(JSON.parse(line)) };
    return minute < 1440 ? distillRound(d, { days: "all", enabledDefault: at(minute) }) : dayStep(d, store, date, at(minute));
  };
  dayResponse = (_req, output) => {
    output.items[1]!.refs = output.items[0]!.refs;
    output.items[0]!.refs = [...output.items[0]!.refs, output.items[1]!.activity + ":wrong"];
    output.items[0]!.content = "empty";
    return output;
  };

  await step(now);
  expect(dayCalls()).toHaveLength(1);
  expect(dayCalls()[0]!.system).not.toContain("retry.primary_refs");
  expect(inputTexts(dayCalls()[0]!)).toEqual(["北棚完成验收。", "西棚的窗户已经换好。"]);
  expect(itemIds(view(now))).toEqual([first.id]);
  expect(draftIds(view(now))).toEqual([second.id]);
  expect(view(now).detail.omitted_record_ids).not.toContain(second.id);
  expect(store.day(date)?.needs_regen).toBe(1);

  dayResponse = undefined;
  const retry = mode === "handoff" ? 1500 : now + 15;
  await step(retry);
  await step(retry + 15);
  expect(dayCalls()).toHaveLength(2);
  expect(inputTexts(dayCalls()[1]!)).toEqual(["西棚的窗户已经换好。"]);
  const [retryMaterial] = materials(dayCalls()[1]!);
  expect(retryMaterial!.retry).toEqual({ reason: "invalid_refs", primary_refs: retryMaterial!.evidence.map(e => e.key) });
  expect(dayCalls()[1]!.system).toContain("retry.primary_refs");
  // The clean retry writes no line: diagnostics read every step + category line as an error.
  expect(logs.filter(log => "first_pass" in log)).toMatchObject([
    { category: "schema_mismatch", first_pass: 2, retried: 0, count: 2, invalid_refs: 1, invalid_refs_unmatched: 1, omission_accepted: 1 },
  ]);
  expect(JSON.stringify(logs)).not.toContain(second.id);
  expect(itemIds(view(retry + 15))).toEqual([first.id, second.id]);
  expect(draftIds(view(retry + 15))).toEqual([]);
  if (mode !== "today") expect(store.day(date)?.needs_regen).toBe(0);
});

test("漏答与新增活动分开补问，已通过的段先生成概述，补齐后更新", async () => {
  const kept = session(410, "kept", "[我] 苗床已验收。");
  const missed = session(470, "missed", "[我] 水桶放在东门。");
  save(kept);
  await round(540);
  save(missed);
  dayResponse = (_req, output) => ({ ...output, items: [] });
  await closeDay();
  expect(storedReview().summary).toBe(overviewText);
  expect(store.day(date)?.needs_regen).toBe(1);
  expect(overviewCalls()[0]!.prompt).not.toContain("东门");
  save(session(600, "late", "[我] 门锁已更换。"));
  dayResponse = undefined;
  overviewText = "苗床已验收。门锁也已更换。";
  const before = dayCalls().length;
  await closeDay(1560);
  expect(dayCalls().slice(before).map(inputTexts)).toEqual([["水桶放在东门。"], ["门锁已更换。"]]);
  expect(storedReview().summary).toBe(overviewText);
  expect(store.day(date)?.needs_regen).toBe(0);
});

test.each(["today", "close"] as const)("%s 校验省略与漏答，三次未处理后保留草稿", async mode => {
  setModes("after_segment", "nightly");
  const results = [
    session(410, "synthetic-accepted", "[我] 已验收育苗盘。"),
    session(440, "synthetic-ordinary", "[我] 已校对花架尺寸。"),
    session(470, "synthetic-missing", "[我] 决定把水桶放到东门。"),
    session(500, "synthetic-request", "[我] 请检查温室门锁。"),
    session(530, "synthetic-bad-text", "[我] 确认东边大门可以开启。"),
    session(560, "synthetic-evaluation", "[我] [tacit-tool-session:accuracy-eval] 合成样例。"),
  ];
  save(...results);
  const now = mode === "today" ? 640 : 1500;
  const logs: Record<string, unknown>[] = [];
  const step = (minute: number) => {
    const d = { ...deps(at(minute)), log: (line: string) => logs.push(JSON.parse(line)) };
    return mode === "today" ? distillRound(d, { days: "all", enabledDefault: at(minute) }) : dayStep(d, store, date, at(minute));
  };
  dayResponse = (req, output) => {
    const activities = materials(req);
    output.omissions = [];
    output.items = output.items.filter(item => {
      const text = activities.find(a => a.key === item.activity)!.evidence[0]!.text;
      if (text.includes("东门")) return false;
      if (text.includes("大门")) {
        item.description = "有 Codex 会话记录";
        return true;
      }
      output.omissions!.push(omission(item.activity, text.includes("已验收") ? "empty"
        : text.includes("请检查") ? "request_only" : "excluded_session"));
      return false;
    });
    return output;
  };
  for (let i = 0; i < 4; i++) await step(now + i * 15);
  expect(dayCalls()).toHaveLength(5);
  expect(inputTexts(dayCalls()[0]!)).toEqual(["已验收育苗盘。", "已校对花架尺寸。", "决定把水桶放到东门。", "请检查温室门锁。", "确认东边大门可以开启。"]);
  for (const index of [1, 3]) {
    const missed = dayCalls()[index]!;
    expect(inputTexts(missed)).toEqual(["决定把水桶放到东门。"]);
    expect(missed.system).toContain("需补答的编号：" + materials(missed)[0]!.key);
    expect(dayCalls()[index + 1]!.system).not.toContain("需补答的编号：");
    const req = dayCalls()[index + 1]!;
    expect(inputTexts(req)).toEqual(["已验收育苗盘。", "已校对花架尺寸。", "确认东边大门可以开启。"]);
  }
  expect(itemIds(view(now + 45))).toEqual([]);
  expect(draftIds(view(now + 45))).toEqual([0, 1, 2, 4].map(i => results[i]!.id));
  expect(view(now + 45).detail.omitted_record_ids).toEqual(expect.arrayContaining([results[3]!.id, results[5]!.id]));
  const stepName = mode === "today" ? "day_polish" : "day";
  expect(logs.filter(log => "first_pass" in log)).toMatchObject([
    { step: stepName, first_pass: 5, retried: 0, missing: 1, unverified_omission: 2, invalid_text: 1, count: 4, exhausted: 0 },
    { step: stepName, first_pass: 0, retried: 4, missing: 1, unverified_omission: 2, invalid_text: 1, count: 4, exhausted: 0 },
    { step: stepName, first_pass: 0, retried: 4, missing: 1, unverified_omission: 2, invalid_text: 1, count: 4, exhausted: 4,
      exhausted_missing: 1, exhausted_unverified_omission: 2, exhausted_invalid_text: 1 },
  ]);
  for (const record of results) expect(JSON.stringify(logs)).not.toContain(record.id);
  if (mode === "close") expect(store.day(date)?.needs_regen).toBe(0);
  else {
    await dayStep(deps(at(1500)), store, date, at(1500));
    expect(dayCalls()).toHaveLength(5);
    expect(draftIds(view(1500))).toEqual([0, 1, 2, 4].map(i => results[i]!.id));
  }
});

test("引用同时间无关消息仍拒收，混合调用计数准确，三次后停止重试", async () => {
  setModes("after_segment", "nightly");
  const primary = session(480, "synthetic-gauge", "[我] 水箱压力表已经完成校验。");
  const secondary = fixture({ source: "mac.wechat", t_start: new Date(at(480) + 30_000).toISOString(),
    context: { chat: "值班员", extra: { from_me: 0 } }, title: "校验旁注", body: "辅助用的软管在第二个抽屉。" });
  save(primary, secondary);
  const logs: Record<string, unknown>[] = [];
  const step = (minute: number) => distillRound({ ...deps(at(minute)), log: line => logs.push(JSON.parse(line)) },
    { days: "all", enabledDefault: at(minute) });
  dayResponse = (req, output) => {
    const pending = materials(req).find(a => a.evidence.some(e => e.text.includes("压力表")))!;
    expect(req.prompt).not.toContain("软管");
    output.items.find(item => item.activity === pending.key)!.refs = [pending.key + ":r999"];
    return output;
  };
  await step(540);
  const fresh = session(530, "synthetic-hinge", "[我] 西棚的门铰链已经换好。");
  save(fresh);
  for (const minute of [570, 585, 600]) await step(minute);
  expect(polishCalls()).toHaveLength(3);
  for (const req of polishCalls().slice(1)) {
    const pending = materials(req).find(a => a.evidence.some(e => e.text.includes("压力表")))!;
    expect(pending.retry).toEqual({ reason: "invalid_refs", primary_refs: pending.evidence.filter(e => !e.secondary).map(e => e.key) });
  }
  expect(itemIds(view(600))).toEqual([fresh.id]);
  expect(draftIds(view(600))).toEqual([primary.id]);
  expect(logs.filter(log => "first_pass" in log)).toMatchObject([
    { first_pass: 1, retried: 0, invalid_refs_secondary_only: 0, invalid_refs_unmatched: 1 },
    { first_pass: 1, retried: 1, invalid_refs_secondary_only: 0, invalid_refs_unmatched: 1 },
    { first_pass: 0, retried: 1, invalid_refs_unmatched: 1, exhausted_invalid_refs: 1 },
  ]);
});

test("时间线被内容审核拦下时按跳过算：不标整理失败，同一批不重发，隔天收尾也不算没做完", async () => {
  setModes("after_segment", "nightly");
  const record = session(480, "synthetic-refused", "[我] 合成的敏感段落。");
  save(record);
  dayError = "content_refused:422";
  expect((await round(540)).today).toMatchObject({ ok: false, failed: 0 });
  expect(view(540).failed).toBeUndefined();
  expect(draftIds(view(540))).toEqual([record.id]);
  expect((await round(555)).today).toMatchObject({ ok: false, failed: 0 });
  expect(dayCalls()).toHaveLength(1);
  const closing = at(24 * 60 + 60);
  const next = await distillRound(deps(closing), { slow: true, days: "all", enabledDefault: at(0) });
  expect(next.days).toMatchObject({ done: 0, pending: 0, refused: 1 });
  expect(store.dayView(date, { now: closing })!.failed).toBeUndefined();
  expect(store.day(date)?.needs_regen).toBe(1);
  // 换了说法就是新的一段，照常再试。
  dayError = undefined;
  save(session(500, "synthetic-rewritten", "[我] 改成了可以整理的说法。"));
  await distillRound(deps(closing + 60 * min), { slow: true, days: "all", enabledDefault: at(0) });
  expect(store.day(date)?.needs_regen).toBe(0);
  expect(store.dayView(date, { now: closing + 60 * min })!.failed).toBeUndefined();
});

test("调用失败不消耗逐段次数，限流期间也不发润色请求", async () => {
  setModes("after_segment", "nightly");
  const record = session(480, "synthetic-rate-limit", "[我] 修正了标签上的温度范围。");
  save(record);
  dayError = "schema_mismatch";
  for (const minute of [540, 555, 570]) await round(minute);
  expect(draftIds(view(570))).toEqual([record.id]);
  expect(store.day(date)?.needs_regen).toBe(1);
  dayError = "rate_limit";
  await round(585);
  expect(dayCalls()).toHaveLength(4);
  dayError = undefined;
  expect(await round(600)).toMatchObject({ stopped: "rate_limited" });
  expect(dayCalls()).toHaveLength(4);
  expect(draftIds(view(600))).toEqual([record.id]);
  await round(630);
  expect(dayCalls()).toHaveLength(5);
  expect(itemIds(view(630))).toEqual([record.id]);
});

test("草稿和润色段保留有空档的毫秒区间，继续读取时沿用已保存的区间", async () => {
  const iso = (minute: number, ms: number) => new Date(at(minute) + ms).toISOString();
  const session = (source_ref: string, t_start: string, t_end: string) => fixture({
    source: "codex.session", kind: "span", source_ref, t_start, t_end,
    title: "核对温室布局", body: "[我] 已核对温室里的育苗架。",
  });
  const intervals = [
    { start: iso(480, 123), end: iso(492, 250) },
    { start: iso(497, 375), end: iso(504, 625) },
  ];
  const first = session("glasshouse#1", intervals[0]!.start, iso(486, 456));
  const fractional = session("seed-tray#1", iso(520, 120), iso(520, 499));
  const instant = fixture({ source: "manual.note", t_start: iso(510, 0), body: "已记下新的花苗编号。" });
  save(first, session("glasshouse#2", iso(484, 0), iso(490, 500)),
    session("glasshouse#3", iso(490, 500), intervals[0]!.end),
    session("glasshouse#4", intervals[1]!.start, intervals[1]!.end), instant, fractional);
  const expected = [
    { id: first.id, active_seconds: 1140, active_intervals: intervals },
    { id: instant.id, active_seconds: 0, active_intervals: [] },
    { id: fractional.id, active_seconds: 0, active_intervals: [{ start: fractional.t_start, end: fractional.t_end! }] },
  ];
  expect(view(600).drafts).toMatchObject(expected);

  await round(600);
  expect(view(600).detail.items).toMatchObject(expected);
  expect(view(600).drafts).toEqual([]);
  expect(polishCalls()).toHaveLength(1);

  const stored: ReviewDetail = store.day(date)!.detail;
  const legacy: ReviewItem = { ...stored.items[1] };
  delete legacy.active_intervals;
  store.upsertDay({ date, detail: { ...stored, items: [stored.items[0]!, legacy, stored.items[2]!] } });
  await round(615);
  expect(polishCalls()).toHaveLength(1);
  expect(view(615).detail.items[0].active_intervals).toEqual(intervals);
  expect(view(615).detail.items[1]).not.toHaveProperty("active_intervals");
  expect(store.day(date)!.detail.items[1]).not.toHaveProperty("active_intervals");
});

test("迟到成员只重润色一段，落在截止前空档的独立记录也会出现在草稿", async () => {
  const first = chat(480, "东区苗床", "东边的苗床已经换土。");
  const second = chat(535, "西区苗床", "西边新挂了遮阳布。");
  save(first, second);
  await round(580);
  const before = view(580).detail.items[1];
  const late = chat(481, "东区苗床", "补记了一袋营养土。");
  const inGap = chat(508, "南区苗床", "南区苗床装好了围栏。");
  save(late, inGap);
  expect(view(580).drafts.map((item: { id: string }) => item.id)).toEqual([first.id, inGap.id]);
  covers(580, [first, second, late, inGap]);

  await round(595);
  const batch = polishCalls()[1]!;
  expect(materials(batch)).toHaveLength(2);
  expect(batch.prompt).toContain(late.body);
  expect(batch.prompt).toContain(inGap.body);
  expect(batch.prompt).not.toContain(second.body);
  expect(view(595).detail.items[2]).toEqual(before);
  expect(view(595).detail.items[0]).toMatchObject({ id: first.id, record_ids: [first.id, late.id] });
  expect(view(595).drafts).toEqual([]);
  await round(610);
  expect(polishCalls()).toHaveLength(2);
  covers(610, [first, second, late, inGap]);
});

test("AI 会话草稿标题只留首条输入，描述不重复标题", () => {
  const session = (minute: number, source_ref: string, body: string, title = "Claude Code · 合成苗圃 · 核对东边苗床。还要补图例") => fixture({
    kind: "span", source: "claude_code.session", source_ref, t_start: toLocalIso(at(minute)),
    t_end: toLocalIso(at(minute + 1)), title, body,
  });
  const single = session(480, "garden#1", "[我] 核对东边苗床。还要补图例\n\n[AI] 已核对。");
  const followed = session(560, "garden#2", "[我] 核对东边苗床。\n\n[AI] 已核对。\n\n[我] 那就把花苗移过去。");
  // 记录标题被截短时只剩长输入的开头。
  const clipped = session(640, "garden#3", "[我] 把东边苗床的花苗、豆苗和春苗都重新排一遍并标上名字\n\n[AI] 已排好。",
    "Claude Code · 合成苗圃 · 把东边苗床的花苗、豆苗和春苗都重新排");
  save(single, followed, clipped);
  const drafts = view(650).drafts;
  expect(drafts.map((item: { title: string; excerpt: string }) => [item.title, item.excerpt])).toEqual([
    ["核对东边苗床。", ""],
    ["核对东边苗床。", "那就把花苗移过去。"],
    ["把东边苗床的花苗、豆苗和春苗都重新排…", ""],
  ]);
});

test("迟到的 AI 续跑结果只归回发起段，孤立续跑不成段", async () => {
  const session = (minute: number, source_ref: string, body: string) => fixture({
    kind: "span", source: "codex.session", source_ref, t_start: toLocalIso(at(minute)),
    t_end: toLocalIso(at(minute + 1)), body,
  });
  const asked = session(480, "nursery#1", "[我] 已经确定把花苗移到东边，再请核对苗床。");
  const result = session(530, "nursery#2", "[AI] 核对完毕，东边苗床可以容纳两排花苗。");
  const unrelated = session(540, "orphan#1", "[AI] 汇总了一个孤立的虚构任务。");
  save(asked);
  await round(520);
  save(result, unrelated);
  await round(550);
  expect(polishCalls()).toHaveLength(1);
  expect(view(550).drafts[0]).toMatchObject({ id: asked.id, record_ids: [asked.id, result.id] });
  await round(570);
  expect(polishCalls()).toHaveLength(2);
  expect(materials(polishCalls()[1]!)).toHaveLength(1);
  expect(polishCalls()[1]!.prompt).toContain("东边苗床可以容纳两排花苗");
  expect(polishCalls()[1]!.prompt).not.toContain("孤立的虚构任务");
  expect(view(570).detail.items[0]).toMatchObject({ id: asked.id, record_ids: [asked.id, result.id] });
  expect(view(570).detail.omitted_record_ids).toContain(unrelated.id);
  covers(570, [asked, result, unrelated]);
});

test("删除锚点和修正原文会撤下同批润色的段，剩余成员重写时保持段 ID", async () => {
  const anchor = chat(480, "东区苗床", "找到一张旧的苗床图。");
  const kept = chat(481, "东区苗床", "已经核对了东边的苗床。");
  const separate = chat(540, "西区苗床", "西边正在补发苗床标签。");
  save(anchor, kept, separate);
  await round(580, true);
  expect(view(580).detail.summary).toBeNull();
  expect(Object.keys(store.day(date)!.detail.item_claims)).toHaveLength(2);
  expect(ctx.db.delete(anchor.id)).toBe(true);
  expect(store.day(date)!.detail.items).toEqual([]);
  expect(store.day(date)!.detail.item_claims).toEqual({});
  expect(store.day(date)!.detail.summary).toBeNull();
  expect(view(580).drafts[0]).toMatchObject({ id: anchor.id, record_ids: [kept.id] });
  await round(595);
  expect(materials(polishCalls()[1]!)).toHaveLength(2);
  expect(polishCalls()[1]!.prompt).not.toContain(anchor.body);
  expect(view(595).detail.items[0]).toMatchObject({ id: anchor.id, record_ids: [kept.id] });

  save(fixture({ source: "manual.correction", corrects: kept.id, t_start: toLocalIso(at(596)), body: "东边苗床是小禾核对的。" }));
  expect(store.day(date)!.detail.items).toEqual([]);
  await round(610);
  expect(materials(polishCalls()[2]!)).toHaveLength(2);
  expect(polishCalls()[2]!.prompt).toContain("东边苗床是小禾核对的");
  covers(610, [kept, separate]);
});

test("模型在途删除使结果失效，未删除成员继续作为草稿", async () => {
  const first = chat(480, "东区苗床", "东边新增了一床豆苗。");
  const second = chat(481, "东区苗床", "已经核对了新种的豆苗。");
  save(first, second);
  beforePolish = () => { ctx.db.delete(first.id); };
  await round(530);
  expect(view(530).detail).toBeNull();
  expect(view(530).drafts[0]).toMatchObject({ record_ids: [second.id] });
  beforePolish = undefined;
  await round(545);
  expect(view(545).detail.items[0]).toMatchObject({ record_ids: [second.id] });
});

test("概述只读已润色正时长段，不随快轮重写，失败也保留段", async () => {
  const closed = chat(480, "东区苗床", "给小禾看了苗床原始排布。");
  const open = chat(535, "西区苗床", "西边搭好了豆苗支架。");
  save(closed, open);
  store.upsertProject({ id: "nursery", name: "虚构苗圃", keys: { hosts: [], repos: [], chats: [] } });
  store.upsertThread({ id: "bed", title: "苗床", status: "active", project_id: "nursery" });
  store.createFrame({ id: "closed", key: "chat:closed", record_ids: [closed.id], t_start_ms: at(480), t_end_ms: at(480),
    chars: closed.body.length, private: 0, status: "new" });
  store.assign("closed", "bed", "rule", 1);

  await round(540, true);
  expect(view(540).detail.summary).toBeNull();
  expect(view(540).detail.items).toHaveLength(1);
  await round(615, true);
  expect(overviewCalls()).toHaveLength(0);
  expect(view(615).detail.items).toHaveLength(2);

  failOverview = true;
  await round(1445, true);
  expect(view(1445).detail.items).toHaveLength(2);
  expect(data(overviewCalls()[0]!)).toEqual([
    { start: "07:58", title: "苗圃进展", description: "小禾确认了这处苗床的安排。", project: "虚构苗圃" },
    { start: "08:53", title: "苗圃进展", description: "小禾确认了这处苗床的安排。", project: null },
  ]);
  expect(overviewCalls()[0]!.system).toContain("同一件事以最晚的段为准");
  failOverview = false;
  await round(1500, true);
  expect(view(1500).detail.summary).toBe(overviewText);
  await round(1560, true);
  expect(overviewCalls()).toHaveLength(2);
});

// 2026-11-25：概述按码点数 160 字，英文项目名一个就占 27 字，写了 164–208 码点的概述 9 次被丢 6 次，设置页一直挂着 schema_mismatch。
test("概述字数按中文习惯数，英文词和版本号各算 1 字；超长时保留放得下的整句", async () => {
  const project = "garden-planner-from-scratch";
  expect(summaryLength(`${project} 发布 v0.6.4。`)).toBe(5);
  const fits = `${project}：完成苗床排布、浇水计划和育苗日志三项整理，v1.2.3 已发给小禾核对。`.repeat(4);
  expect(Array.from(fits).length).toBeGreaterThan(MAX_DAY_SUMMARY_CHARS);
  expect(summaryLength(fits)).toBeLessThanOrEqual(MAX_DAY_SUMMARY_CHARS);
  expect(summaryProblem(fits)).toBeNull();
  const long = "苗床东侧完成换土并补种了春季豆苗和三排生菜，西侧搭好豆架，北侧育苗盘已经移到棚里晒太阳。".repeat(4);
  expect(summaryProblem(long)).toBe(`summary 约 ${summaryLength(long)} 字，超过 ${MAX_DAY_SUMMARY_CHARS} 字上限，需要删掉至少 ${summaryLength(long) - MAX_DAY_SUMMARY_CHARS} 字`);
  expect(summaryLength(fitSummary(long)!)).toBeLessThanOrEqual(MAX_DAY_SUMMARY_CHARS);
  expect(fitSummary("没有句号".repeat(60))).toBeNull();
  // 截断同时守住 4 句；序号里的点和引号里的句号不另算一句。
  expect(fitSummary("一。二。三。四。五。")).toBe("一。二。三。四。");
  expect(summaryProblem("今天推进三件事：1. 完成苗床。2. 补种豆苗。")).toBeNull();
  expect(fitSummary(`小禾说“苗床排好了。”${"西侧补种了豆苗。".repeat(30)}`)?.startsWith("小禾说“苗床排好了。”")).toBe(true);
  expect(summaryProblem(`一句${"很长".repeat(90)}。`)).toContain("；summary 现在是 1 句");

  const done = chat(480, "东区苗床", "给小禾看了苗床原始排布。");
  save(done);
  overviewText = long;
  await round(540, true);
  await round(1500, true);
  expect(overviewCalls()[0]!.recheck?.({ summary: long })).toContain("超过");
  expect(view(1500).detail.summary).toBe(fitSummary(long));
});

test.each(["after_segment", "hourly", "nightly"])("润色时机 %s 遵守快轮、整点和跨天收尾", async mode => {
  setModes(mode, "nightly");
  save(chat(480, "东区苗床", "小禾确认了东边苗床的排布。"), chat(481, "东区苗床", "东边苗床已换土。"));
  await round(540);
  expect(polishCalls()).toHaveLength(mode === "after_segment" ? 1 : 0);
  await round(600, true);
  expect(polishCalls()).toHaveLength(mode === "nightly" ? 0 : 1);
  expect(view(600).drafts).toHaveLength(mode === "nightly" ? 1 : 0);
  expect(store.day(date)!.needs_regen).toBe(1);
  expect(overviewCalls()).toHaveLength(0);
  expect(calls.filter(req => req.task === "day")).toHaveLength(0);
  await round(24 * 60 + 60, true);
  expect(calls.filter(req => req.task === "day")).toHaveLength(mode === "nightly" ? 1 : 0);
  expect(overviewCalls()).toHaveLength(mode === "nightly" ? 0 : 1);
  expect(store.day(date)!.needs_regen).toBe(0);
  expect(store.day(date)!.detail.polished_segments).toMatchObject([{ outcome: "polished" }]);
});

test.each(["hourly", "every_3h", "nightly"])("已保存的概述设置 %s 白天不写，跨过零点只写一次", async mode => {
  setModes("after_segment", mode);
  expect(readTimelineSettings(ctx.db)).toEqual({ polish: "after_segment", overview: "nightly" });
  save(chat(480, "东区苗床", "东区苗床换上了新土。"));
  await round(540, true);
  save(chat(550, "西区苗床", "西区苗床贴上了新标签。"));
  await round(600, true);
  await round(1439, true);
  expect(overviewCalls()).toHaveLength(0);
  expect(view(1439).detail.summary).toBeNull();
  expect(store.day(date)?.brief).toBeNull();
  await round(1440);
  expect(overviewCalls()).toHaveLength(0);
  await round(1445, true);
  expect(view(1445).detail.summary).toBe(overviewText);
  expect(view(1445).detail.overview_closed).toBe(true);
  await round(1505, true);
  expect(overviewCalls()).toHaveLength(1);
});

test("旧白天概述不显示，收尾时照常重写", async () => {
  save(chat(480, "东区苗床", "东区苗床换上了新土。"));
  await round(540, true);
  const detail = store.day(date)!.detail;
  store.upsertDay({ date, detail: { ...detail, summary: "旧的白天概述", overview_checked_ms: at(540) }, brief: "旧的白天概述" });
  expect(view(555).detail.summary).toBeNull();
  expect(store.dayView(date, { now: at(555), agent: true })?.detail.summary).toBe("旧的白天概述");
  await round(1500, true);
  expect(view(1500).detail.summary).toBe(overviewText);
});

test("通用设置接受旧概述节奏，仍按 nightly 处理；无效润色节奏用默认值", () => {
  expect(readTimelineSettings(ctx.db)).toEqual({ polish: "after_segment", overview: "nightly" });
  setModes("hourly", "every_3h");
  expect(updateGeneral(ctx.db, { timeline_overview: "hourly" }).timeline_overview).toBe("nightly");
  expect(readTimelineSettings(ctx.db)).toEqual({ polish: "hourly", overview: "nightly" });
  setModes("sometimes", "sometimes");
  expect(readTimelineSettings(ctx.db)).toEqual({ polish: "after_segment", overview: "nightly" });
});

test("每日上限只够一次调用时，先润色今天，额度恢复后继续历史收尾", async () => {
  const yesterday = localDateString(start - 1);
  const past = chat(-60 * 10, "西区苗床", "昨天西区苗床换上了新土。");
  const current = chat(480, "东区苗床", "今天东区苗床已经贴标。");
  save(past, current);
  store.upsertThread({ id: "bed", title: "苗床", status: "active", domain: "work", needs_regen: 0 });
  const pastTime = Date.parse(past.t_start);
  store.createFrame({ id: "past", key: "chat:past", record_ids: [past.id], t_start_ms: pastTime, t_end_ms: pastTime,
    chars: past.body.length, private: 0, status: "new" });
  store.assign("past", "bed", "rule", 1);
  store.upsertDay({ date: yesterday, needs_regen: 1 });
  expect(view(540).drafts).toHaveLength(1);

  const limitedRound = (minute: number, limit: number) => {
    updateGeneral(ctx.db, { daily_token_limit: limit });
    const now = at(minute);
    const metered: LLM = { async complete<T>(req: LLMRequest) {
      const result = await llm.complete<T>(req);
      store.writeUsage({ at: toLocalIso(now), task: req.task, tier: req.tier, provider: "claude-cli",
        model: "synthetic-model", input_tokens: 90, output_tokens: 10, ms: result.ms, ok: Number(result.ok) });
      return result;
    } };
    return distillRound({ ...deps(now), llm: metered }, { slow: true, days: "all", enabledDefault: now });
  };

  expect(await limitedRound(540, 100)).toMatchObject({ stopped: "budget" });
  expect(calls.map(call => call.task)).toEqual(["day_polish"]);
  expect(view(540).detail.items[0]).toMatchObject({ id: current.id });
  expect(store.day(yesterday)!.needs_regen).toBe(1);

  expect(await limitedRound(555, 200)).toMatchObject({ days: { calls: 1, done: 1, pending: 0 } });
  expect(calls.map(call => call.task)).toEqual(["day_polish", "day"]);
  expect(view(555).detail.summary).toBeNull();
  expect(store.day(yesterday)).toMatchObject({ needs_regen: 0, detail: { items: [{ record_ids: [past.id] }] } });
});

test("用量冷却保留手动整理的排队状态与实时草稿，调高上限后继续", async () => {
  const now = at(540);
  const record = chat(480, "东区苗床", "东区苗床已经贴标。");
  save(record);
  const requests = new DistillRequests(ctx.db);
  const { request } = requests.create({ kind: "regen_days", from: date, to: date }, now);
  store.writeUsage({ at: toLocalIso(now), task: "assign", tier: "minute", provider: "claude-cli",
    model: "synthetic-model", input_tokens: 90, output_tokens: 10, ms: 1, ok: 1 });
  updateGeneral(ctx.db, { daily_token_limit: 100 });
  const state: LoopState = { lastRound: now, enabledDefault: now };
  await distillTick(deps(now), state, now);
  expect(requests.get(request.id)?.status).toBe("queued");
  expect(calls).toHaveLength(0);
  expect(view(540).drafts.map((item: { id: string }) => item.id)).toEqual([record.id]);

  updateGeneral(ctx.db, { daily_token_limit: 101 });
  await distillTick(deps(now), state, now);
  expect(requests.get(request.id)?.status).toBe("done");
  expect(polishCalls()).toHaveLength(1);
});

test("当天 regen_days 只补已结束的段，排队后已更新即跳过", async () => {
  store.setState("first_distill_model_success", true);
  const done = chat(480, "东区苗床", "东区苗床已经贴标。");
  const open = chat(535, "西区苗床", "西区苗床刚补过水。");
  save(done, open);
  const requests = new DistillRequests(ctx.db), state: LoopState = { lastRound: 0, enabledDefault: at(540) };
  const enqueue = (minute: number) => requests.create({ kind: "regen_days", from: date, to: date }, at(minute)).request;
  const first = enqueue(540);
  await distillTick(deps(at(540)), state);
  expect(calls.map(call => call.task)).toEqual(["day_polish"]);
  expect(requests.get(first.id)?.status).toBe("done");
  expect(view(540).drafts[0]).toMatchObject({ id: open.id });
  let clock = at(580), queued: ReturnType<typeof enqueue> | undefined;
  beforePolish = () => {
    // The view opens during the in-flight regular call, before its results are committed.
    queued = requests.create({ kind: "regen_days", from: date, to: date }, clock + 200).request;
    clock += 400;
  };
  await distillRound({ ...deps(clock), now: () => clock }, { days: "all", enabledDefault: clock });
  beforePolish = undefined;
  expect(polishCalls()).toHaveLength(2);
  const before = calls.length;
  await distillTick(deps(at(581)), state);
  expect(calls).toHaveLength(before);
  expect(requests.get(queued!.id)?.status).toBe("done");
  expect(overviewCalls()).toHaveLength(0);
});

test("收尾只用已写好的二十段生成概述，不重发原文", async () => {
  setModes("after_segment", "nightly");
  const records = Array.from({ length: 20 }, (_, i) => [
    chat(180 + i * 45, `苗圃 ${i}`, `小禾核对了第 ${i} 处苗床，已经在东侧地块做了新标记。`),
    chat(181 + i * 45, `苗圃 ${i}`, "新苗床的边界已经画在图上。"),
  ]);
  for (const [i, segment] of records.entries()) {
    save(...segment);
    await round(212 + i * 45);
  }
  expect(polishCalls()).toHaveLength(20);
  for (const req of polishCalls()) expect(materials(req)).toHaveLength(1);
  expect(data(polishCalls().at(-1)!).recent).toHaveLength(5);
  await dayStep(deps(at(25 * 60)), store, date, at(25 * 60));
  expect(dayCalls()).toHaveLength(20);
  expect(overviewCalls()).toHaveLength(1);
  expect(data(overviewCalls()[0]!)).toHaveLength(20);
  expect(overviewCalls()[0]!.prompt).not.toContain(records[0]![0]!.body);
});

test("手动重新整理过往的一天只重试之前失败的段，已写好的段不动", async () => {
  setModes("after_segment", "nightly");
  const kept = session(410, "synthetic-kept", "[我] 已校对花架尺寸。");
  const dropped = session(470, "synthetic-dropped", "[我] 决定把水桶放到东门。");
  save(kept, dropped);
  dayResponse = (req, output) => {
    const skip = materials(req).find(a => a.evidence.some(e => e.text.includes("东门")))?.key;
    output.items = output.items.filter(item => item.activity !== skip);
    return output;
  };
  for (const minute of [1500, 1560, 1620, 1680]) await dayStep(deps(at(minute)), store, date, at(minute));
  expect(dayCalls()).toHaveLength(3);
  expect(itemIds(view(1680))).toEqual([kept.id]);
  expect(draftIds(view(1680))).toEqual([dropped.id]);
  expect(store.day(date)?.needs_regen).toBe(0);
  const written = view(1680).detail?.items.find((item: ReviewItem) => item.id === kept.id);
  expect(written?.title).toBeTruthy();

  // 模型这次还是漏写：已写好的那段不重发，文字原样留着。
  const requests = new DistillRequests(ctx.db), state: LoopState = { lastRound: 0, enabledDefault: at(1700) };
  const again = requests.create({ kind: "regen_days", from: date, to: date }, at(1700)).request;
  await distillTick(deps(at(1700)), state);
  expect(requests.get(again.id)?.status).toBe("failed");
  expect(dayCalls()).toHaveLength(4);
  expect(inputTexts(dayCalls()[3]!)).toEqual(["决定把水桶放到东门。"]);
  expect(view(1700).detail?.items.find((item: ReviewItem) => item.id === kept.id)).toEqual(written);
  expect(draftIds(view(1700))).toEqual([dropped.id]);

  dayResponse = undefined;
  await dayStep(deps(at(1715)), store, date, at(1715));
  expect(dayCalls()).toHaveLength(5);
  expect(itemIds(view(1715))).toEqual([kept.id, dropped.id]);
  expect(draftIds(view(1715))).toEqual([]);
  // 常规轮次仍然只补变化的段。
  await dayStep(deps(at(1760)), store, date, at(1760));
  expect(dayCalls()).toHaveLength(5);
});

test("当天排的补整理拖到次日才领取，不重置用尽的重试次数", async () => {
  setModes("after_segment", "nightly");
  const kept = session(410, "synthetic-kept", "[我] 已校对花架尺寸。");
  const dropped = session(470, "synthetic-dropped", "[我] 决定把水桶放到东门。");
  save(kept, dropped);
  const requests = new DistillRequests(ctx.db), state: LoopState = { lastRound: 0, enabledDefault: at(1700) };
  const queued = requests.create({ kind: "regen_days", from: date, to: date }, at(1430)).request;
  dayResponse = (req, output) => {
    const skip = materials(req).find(a => a.evidence.some(e => e.text.includes("东门")))?.key;
    output.items = output.items.filter(item => item.activity !== skip);
    return output;
  };
  for (const minute of [1500, 1560, 1620]) await dayStep(deps(at(minute)), store, date, at(minute));
  expect(dayCalls()).toHaveLength(3);

  await distillTick(deps(at(1700)), state);
  expect(requests.get(queued.id)?.status).toBe("done");
  expect(dayCalls()).toHaveLength(3);
  expect(itemIds(view(1700))).toEqual([kept.id]);
  expect(draftIds(view(1700))).toEqual([dropped.id]);
});

test("过往日期的概述同一份输入最多被拒 3 次，之后留用已有概述；限流不计次数", async () => {
  setModes("after_segment", "nightly");
  const record = session(480, "synthetic-overview", "[我] 修正了标签上的温度范围。");
  save(record);
  await round(540);
  expect(itemIds(view(540))).toEqual([record.id]);
  expect(overviewCalls()).toHaveLength(0);

  failOverview = true;
  overviewError = "rate_limit";
  for (const minute of [1500, 1560, 1620]) await dayStep(deps(at(minute)), store, date, at(minute));
  expect(overviewCalls()).toHaveLength(3);
  expect(store.day(date)?.needs_regen).toBe(1);

  overviewError = "schema_mismatch";
  for (const minute of [1680, 1740, 1800, 1860, 1920]) await dayStep(deps(at(minute)), store, date, at(minute));
  expect(overviewCalls()).toHaveLength(6);
  expect(store.day(date)?.needs_regen).toBe(0);
  expect(itemIds(view(1920))).toEqual([record.id]);
  expect(dayCalls()).toHaveLength(1);

  // 手动重新整理这一天：输入没变就不再问模型，用尽的次数也不清掉。
  failOverview = false;
  const failure = store.day(date)?.detail?.overview_failure;
  expect(failure?.count).toBe(3);
  const requests = new DistillRequests(ctx.db), state: LoopState = { lastRound: 0, enabledDefault: at(3000) };
  const queued = requests.create({ kind: "regen_days", from: date, to: date }, at(3000)).request;
  await distillTick(deps(at(3000)), state, at(3000));
  expect(requests.get(queued.id)?.status).toBe("done");
  expect(overviewCalls()).toHaveLength(6);
  expect(store.day(date)?.detail?.overview_failure).toEqual(failure);
});

test.each(["today", "close"] as const)("%s 原文已核实只有请求的段，模型照样写了也直接省略，不重试", async mode => {
  setModes("after_segment", "nightly");
  const request = session(500, "synthetic-request-only", "[我] 请检查温室门锁。");
  const result = session(560, "synthetic-result", "[我] 已校对花架尺寸。");
  save(request, result);
  const now = mode === "today" ? 640 : 1500;
  const step = (minute: number) => mode === "today" ? round(minute) : dayStep(deps(at(minute)), store, date, at(minute));
  for (let i = 0; i < 3; i++) await step(now + i * 15);
  expect(dayCalls()).toHaveLength(1);
  expect(itemIds(view(now + 30))).toEqual([result.id]);
  expect(draftIds(view(now + 30))).toEqual([]);
  expect(view(now + 30).detail.omitted_record_ids).toContain(request.id);
});

test("现在整理只润色点击前的草稿；同一会话继续成新段，日终按原规则合并", async () => {
  setModes("nightly", "nightly");
  const first = session(537, "synthetic-garden#1", "[我] 确认花架左侧要留出一米。");
  const next = session(541, "synthetic-garden#2", "[我] 已经在同一花架上标记间距。");
  save(first);
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(539), enabledDefault: at(540) };
  const { request } = requests.organizeNow(at(540), "test-mac");
  save(next);
  expect(await distillTick(deps(at(545)), state)).toBe("request");
  // 点击后才开始的部分另成新段，不算“没整理成”。
  expect(requests.get(request!.id)).toMatchObject({ status: "done", unfinished_drafts: 0 });
  expect(polishCalls()).toHaveLength(1);
  expect(polishCalls()[0]!.prompt).toContain("确认花架左侧要留出一米。");
  expect(polishCalls()[0]!.prompt).not.toContain("已经在同一花架上标记间距。");
  expect(itemIds(view(545))).toEqual([first.id]);
  expect(draftIds(view(545))).toEqual([next.id]);
  expect(view(545).detail.summary).toBeNull();

  const again = requests.organizeNow(at(550), "test-mac").request;
  expect(await distillTick(deps(at(550)), state)).toBe("request");
  expect(requests.get(again!.id)?.status).toBe("done");
  expect(itemIds(view(550))).toEqual([first.id, next.id]);
  expect(draftIds(view(550))).toEqual([]);

  await round(1500, true);
  expect(view(1500).detail.items).toMatchObject([{ record_ids: [first.id, next.id] }]);
});

// 2026-12-14 用户报告：点了现在整理，提示一消失分不清是整理好了还是没整理成。
test("现在整理做完时记下模型漏写、下一轮会再试的草稿数", async () => {
  setModes("nightly", "nightly");
  const kept = session(500, "synthetic-kept", "[我] 已校对花架尺寸。");
  const dropped = session(520, "synthetic-dropped", "[我] 决定把水桶放到东门。");
  save(kept, dropped);
  dayResponse = (req, output) => {
    const skip = materials(req).find(a => a.evidence.some(e => e.text.includes("东门")))?.key;
    output.items = output.items.filter(item => item.activity !== skip);
    return output;
  };
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(539), enabledDefault: at(540) };
  const { request } = requests.organizeNow(at(540), "test-mac");
  expect(await distillTick(deps(at(545)), state)).toBe("request");
  expect(requests.get(request!.id)).toMatchObject({ status: "done", unfinished_drafts: 1 });
  expect(itemIds(view(545))).toEqual([kept.id]);
  expect(draftIds(view(545))).toEqual([dropped.id]);
});

test("现在整理用同一个请求接着润色超过单批上限的草稿", async () => {
  setModes("nightly", "nightly");
  const records = Array.from({ length: 51 }, (_, i) =>
    chat(535, `虚构苗床 ${i}`, `已确认第 ${i} 处苗床已完成换土。`));
  save(...records);
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(540), enabledDefault: at(540) };
  const { request } = requests.organizeNow(at(540), "test-mac");
  await distillTick(deps(at(540)), state);
  expect(requests.get(request!.id)?.status).toBe("queued");
  expect(materials(polishCalls()[0]!)).toHaveLength(50);
  const continuing = chat(542, "新苗床", "刚在一处新苗床上标出编号。");
  save(continuing);
  await distillTick(deps(at(545)), state);
  expect(requests.get(request!.id)?.status).toBe("done");
  expect(polishCalls()).toHaveLength(2);
  expect(materials(polishCalls()[1]!)).toHaveLength(1);
  expect(itemIds(view(545))).toHaveLength(51);
  expect(draftIds(view(545))).toEqual([continuing.id]);
});

test.each(["rate_limited", "budget"])("现在整理在 %s 冷却时保留草稿和请求，不调用模型", async kind => {
  const record = chat(535, "东区苗床", "东区苗床刚装上支架。");
  save(record);
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(540), enabledDefault: at(540) };
  const { request } = requests.organizeNow(at(540), "test-mac");
  if (kind === "budget") {
    updateGeneral(ctx.db, { daily_token_limit: 1 });
    store.writeUsage({ at: toLocalIso(at(540)), task: "assign", tier: "minute", provider: "claude-cli",
      model: "synthetic-model", input_tokens: 1, ms: 1, ok: 1 });
  } else {
    store.setState("llm_cooldown", { kind, until: toLocalIso(at(560)) });
  }
  await distillTick(deps(at(545)), state);
  expect(requests.get(request!.id)?.status).toBe("queued");
  expect(calls).toHaveLength(0);
  expect(draftIds(view(545))).toEqual([record.id]);
  updateGeneral(ctx.db, { daily_token_limit: null });
  await distillTick(deps(at(560)), state);
  expect(requests.get(request!.id)?.status).toBe("done");
  expect(polishCalls()).toHaveLength(1);
});

test("第一次整理调用成功后立即排一次现在整理；后续成功和新工作不重复触发", async () => {
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(540), enabledDefault: at(540) };
  const old = chat(480, "东区苗床", "已经核对了东边的苗床。");
  const recent = chat(535, "北区苗床", "北区苗床刚装上支架。");
  save(old, recent);
  requests.create({ kind: "regen_days", from: date, to: date }, at(540));
  await distillTick(deps(at(540)), state);
  expect(polishCalls()).toHaveLength(1);
  expect(itemIds(view(540))).toEqual([old.id]);
  expect(draftIds(view(540))).toEqual([recent.id]);
  expect(requests.list().filter(request => request.kind === "organize_now")).toMatchObject([{ status: "queued" }]);
  await distillTick(deps(at(541)), state);
  expect(polishCalls()).toHaveLength(2);
  expect(itemIds(view(541))).toEqual([old.id, recent.id]);

  save(chat(545, "南区苗床", "南边也已装好新鲜育苗盘。"));
  const newWorker = { lastRound: at(580), enabledDefault: at(580) };
  requests.create({ kind: "regen_days", from: date, to: date }, at(580));
  await distillTick(deps(at(580)), newWorker);
  expect(polishCalls()).toHaveLength(3);
  expect(requests.list().filter(request => request.kind === "organize_now")).toMatchObject([{ status: "done" }]);
});


test("升级前已整理过的库，第一次成功只记标记，不排现在整理", async () => {
  store.upsertDay({ date: "2026-03-09", detail: { items: [] }, brief: null });
  const requests = new DistillRequests(ctx.db), state = { lastRound: at(540), enabledDefault: at(540) };
  save(chat(480, "东区苗床", "已经核对了东边的苗床。"), chat(535, "北区苗床", "北区苗床刚装上支架。"));
  requests.create({ kind: "regen_days", from: date, to: date }, at(540));
  await distillTick(deps(at(540)), state);
  expect(polishCalls()).toHaveLength(1);
  expect(store.getState("first_distill_model_success")).toBe(true);
  expect(requests.list().filter(request => request.kind === "organize_now")).toEqual([]);
});

test.each(organizeNowFixtures.deduplication)("现在整理请求去重：$name",({ elapsed_ms, same_device, already_organizing }) => {
  const requests = new DistillRequests(ctx.db);
  const now = at(540);
  const first = elapsed_ms === null ? null : requests.organizeNow(now, "test-mac").request;
  if (first) requests.finish(first.id, undefined, now + 1);
  const result = new DistillRequests(ctx.db).organizeNow(now + (elapsed_ms ?? 0), same_device ? "test-mac" : "second-mac");
  expect(result.already_organizing).toBe(already_organizing);
  expect(result.created).toBe(!already_organizing);
  if (already_organizing) expect(result.request?.id).toBe(first?.id);
});

test("旧版把会议藏进已整理的任务，重新切段恢复独立原文，下一轮稳定", async () => {
  const work = { ...session(480, "greenhouse", "[我] 核对温室通风图。"), t_end: toLocalIso(at(550)) };
  save(work);
  await round(610);
  const previous = storedReview();
  const talk = fixture({ source: "mac.audio", kind: "span", t_start: toLocalIso(at(490)), t_end: toLocalIso(at(536)),
    body: "[08:10:00] 我：先看看水泵的位置，北侧管路要预留检修通道。\n[08:11:00] 对方：东侧还有一段要穿过车道，具体什么时候施工还要再商量。",
    context: { app: "org.synthetic.room" } });
  save(talk);
  const old = previous.items[0]!, part = previous.polished_segments![0]!;
  old.quiet = true;
  for (const ids of [previous.record_ids, old.record_ids, part.record_ids, part.dependencies]) {
    if (!ids.includes(talk.id)) ids.push(talk.id);
  }
  store.upsertDay({ date, detail: previous });
  const ids = () => {
    const diary = view(620);
    return [...diary.detail.items, ...diary.drafts ?? []].map(item => item.record_ids);
  };
  expect(ids()).toEqual([[work.id], [talk.id]]);
  await round(630);
  expect(storedReview().items.map(item => item.record_ids)).toEqual([[work.id], [talk.id]]);
  const count = dayCalls().length;
  await round(640);
  expect(dayCalls()).toHaveLength(count);
});
