import organizeNowFixtures from "../../schema/fixtures/timeline-organize-now.json";
import { summaryLength } from "../src/i18n/units.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { toLocalIso, type RecordV1 } from "../../packages/record/index.ts";
import type { ReviewDetail, ReviewItem } from "../src/distill/day-review.ts";
import { DistillRequests } from "../src/distill/requests.ts";
import { localDateString, localDayStart } from "../src/local-date.ts";
import { dayStep, distillRound, distillTick, type LLM, type LoopState } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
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
let dayError: "schema_mismatch" | "rate_limit" | undefined;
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
  const { detail, drafts } = view(minute);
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
  expect(dayCalls()).toHaveLength(3);
  expect(inputTexts(dayCalls()[0]!)).toEqual(["已验收育苗盘。", "已校对花架尺寸。", "决定把水桶放到东门。", "请检查温室门锁。", "确认东边大门可以开启。"]);
  for (const req of dayCalls().slice(1)) {
    expect(inputTexts(req)).toEqual(["已验收育苗盘。", "已校对花架尺寸。", "决定把水桶放到东门。", "确认东边大门可以开启。"]);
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
    expect(dayCalls()).toHaveLength(3);
    expect(draftIds(view(1500))).toEqual([0, 1, 2, 4].map(i => results[i]!.id));
  }
});

test("只引同段次要证据仍拒收，混合调用计数准确，三次后停止重试", async () => {
  setModes("after_segment", "nightly");
  const primary = session(480, "synthetic-gauge", "[我] 水箱压力表已经完成校验。");
  const secondary = fixture({ source: "manual.note", t_start: new Date(at(480) + 30_000).toISOString(),
    title: "校验旁注", body: "辅助用的软管在第二个抽屉。" });
  save(primary, secondary);
  const logs: Record<string, unknown>[] = [];
  const step = (minute: number) => distillRound({ ...deps(at(minute)), log: line => logs.push(JSON.parse(line)) },
    { days: "all", enabledDefault: at(minute) });
  dayResponse = (req, output) => {
    const pending = materials(req).find(a => a.evidence.some(e => e.text.includes("压力表")))!;
    const supporting = pending.evidence.find(e => e.secondary && e.text.includes("软管"))!;
    expect(supporting.text).toContain("软管");
    output.items.find(item => item.activity === pending.key)!.refs = [supporting.key];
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
    { first_pass: 1, retried: 0, invalid_refs_secondary_only: 1, invalid_refs_unmatched: 0 },
    { first_pass: 1, retried: 1, invalid_refs_secondary_only: 1, invalid_refs_unmatched: 0 },
    { first_pass: 0, retried: 1, invalid_refs_secondary_only: 1, exhausted_invalid_refs: 1 },
  ]);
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
