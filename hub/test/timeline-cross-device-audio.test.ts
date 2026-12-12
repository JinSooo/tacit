import { expect, test } from "bun:test";
import { toLocalIso } from "../../packages/record/index.ts";
import { conversationsIn, saveSummary, storedSummary } from "../src/conversations.ts";
import { composeReview, dayDrafts, reviewPlan } from "../src/distill/day-review.ts";
import { dayStep, type LLM } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { createHandler } from "../src/server.ts";
import { emptyDayOutput, fixture, setup } from "./helpers.ts";

const date = "2026-11-16";
const base = Date.parse(date + "T10:00:00");
const minute = 60_000;
const at = (minutes: number) => toLocalIso(base + minutes * minute);
const shared = [
  "新版苗圃导览图沿着东侧围栏标出了入园路线。",
  "纸质解说牌放在温室入口旁边的木制展示架。",
  "湿度校准的结果已经登记在蓝色封面的记录册。",
  "开放日把志愿者引导手册交给入口的值班同学。",
] as const;
const different = [
  "合成渔船返回港湾后把银色锚链卷在甲板下面。",
  "山顶观测站收到了从南面飘来的微弱无线信号。",
  "陶瓷花瓶的表面刻着弯曲的河流和冬天的星星。",
  "送货司机沿着海堤绕行到废弃风车后面的小路。",
] as const;

type Utterance = readonly [minutes: number, text: string];
const linesAt = (at: number, texts: readonly string[]): Utterance[] => texts.map((text, i) => [at + i, text]);
const recording = (source: string, device: string, from: number, to: number, lines: Utterance[]) => fixture({
  source, device, kind: "span", t_start: at(from), t_end: at(to), capture: { method: "asr" },
  body: lines.map(([minutes, text], i) => `[${at(minutes).slice(11, 19)}] ${i % 2 === 0 ? "我" : "对方 1"}：${text}`).join("\n"),
});
const pair = (second: Utterance[] = linesAt(4, shared), phoneStart = 3, phoneSource = "android.audio") => [
  recording("mac.audio", "synthetic-desktop", 0, 10, linesAt(4, shared)),
  recording(phoneSource, "synthetic-remote", phoneStart, phoneStart + 10, second),
] as const;
const briefOverlap = (phoneStart: number) => {
  const lines = linesAt(6, shared);
  return [recording("mac.audio", "synthetic-desktop", 0, 10, lines),
    recording("android.audio", "synthetic-remote", phoneStart, phoneStart + 10, lines)];
};

test.each([
  ["不同的对话", pair(linesAt(4, different))],
  ["只录到同一个开场，随后是不同的对话", [
    recording("mac.audio", "synthetic-desktop", 0, 10, [...linesAt(3, shared.slice(0, 3)),
      ...linesAt(6, ["玻璃温室里铺好试种区的麻布小路。", "绿色水管接到雨水收集桶的侧孔。", "样本放在通风架下的白色塑料盒。", "幼苗的入库清单已经逐株签字。"])]),
    recording("android.audio", "synthetic-remote", 3, 13, [...linesAt(3, shared.slice(0, 3)), ...linesAt(6, different)]),
  ]],
  ["重叠不到一半", briefOverlap(6)],
  ["刚好重叠一半", briefOverlap(5)],
] as const)("%s 时各成一段", (_label, records) => {
  const ctx = setup();
  try {
    expect(ctx.db.ingest([...records]).accepted).toBe(2);
    const drafts = dayDrafts(ctx.db, base, base + 40 * minute, { covered: new Set() });
    expect(drafts.map(({ record_ids }) => record_ids)).toEqual(records.map(({ id }) => [id]));
    const plan = reviewPlan(ctx.db, base, base + 40 * minute);
    expect(plan.segments.map(({ records }) => records.map(({ id }) => id))).toEqual(records.map(({ id }) => [id]));
  } finally { ctx.cleanup(); }
});

test("一台设备离说话人更近、多听到很多话时仍算同一场", () => {
  // Regression: requiring each side to cover half of the other rejected every
  // real pair, because the nearer device hears far more speech.
  const ctx = setup();
  try {
    const nearOnly = [...different, "仓库北门的旧推车已经换上了新的橡胶轮子。", "下午的茶歇改在二楼会议室的落地窗旁边。",
      "打印好的签到表夹在前台左侧的黑色文件夹里。", "备用的延长线放进了工具柜最下面一层抽屉。"];
    const near: Utterance[] = shared.flatMap((text, i) => [[1 + i * 2, text], [2 + i * 2, nearOnly[i * 2]!], [2 + i * 2, nearOnly[i * 2 + 1]!]] as Utterance[]);
    const records = [
      recording("mac.audio", "synthetic-desktop", 0, 10, near),
      recording("android.audio", "synthetic-remote", 0, 10, shared.map((text, i) => [1 + i * 2, text] as const)),
    ];
    expect(ctx.db.ingest(records).accepted).toBe(2);
    const drafts = dayDrafts(ctx.db, base, base + 40 * minute, { covered: new Set() });
    expect(drafts.map(({ record_ids }) => record_ids)).toEqual([records.map(r => r.id)]);
  } finally { ctx.cleanup(); }
});

test("Windows 录音也可参与同一场，时间重叠只算一次", () => {
  const ctx = setup();
  try {
    const records = pair(linesAt(4, shared), 3, "windows.audio");
    expect(ctx.db.ingest([...records]).accepted).toBe(2);
    const drafts = dayDrafts(ctx.db, base, base + 40 * minute, { covered: new Set() });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      record_ids: records.map(r => r.id), sources: ["mac.audio", "windows.audio"], active_seconds: 13 * 60,
    });
  } finally { ctx.cleanup(); }
});

test.each(["both", "mac", "phone", "neither"] as const)("同场录音使用可用的总结并保留两份原文 (%s)", async summaries => {
  const ctx = setup(), store = new DistillStore(ctx.db);
  try {
    updateGeneral(ctx.db, { language: "zh" });
    const [mac, phone] = pair([...linesAt(4, shared), ...linesAt(11, different.slice(0, 2))]);
    expect(ctx.db.ingest([mac, phone]).accepted).toBe(2);
    const [macGroup, phoneGroup] = conversationsIn(ctx.db, base, base + 40 * minute);
    const macSummary = { title: "核对导览路线", summary: "更新了温室入口的导览路线。", points: [] };
    const phoneSummary = { title: "交接开放日手册", summary: "在开放日前交接了值班手册。", points: [] };
    if (summaries === "both" || summaries === "mac") expect(saveSummary(ctx.db, macGroup!, macSummary)).toBe(true);
    if (summaries === "both" || summaries === "phone") expect(saveSummary(ctx.db, phoneGroup!, phoneSummary)).toBe(true);

    const drafts = dayDrafts(ctx.db, base, base + 40 * minute, { covered: new Set() });
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({
      record_ids: [mac.id, phone.id], sources: ["mac.audio", "android.audio"], active_seconds: 13 * 60,
      active_intervals: [{ start: new Date(at(0)).toISOString(), end: new Date(at(13)).toISOString() }],
    });

    const fallback = { title: "筹备开放日", summary: "确定了温室的参观路线。", points: [] };
    const llm: LLM = { async complete<T>(request: import("../src/llm/index.ts").LLMRequest) {
      expect(request.task).toBe("day");
      const { activities } = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(request.prompt)![1]!);
      expect(activities).toHaveLength(1);
      const [activity] = activities;
      return { ok: true, data: { ...emptyDayOutput, items: [{
        activity: activity.key, title: fallback.title, description: fallback.summary, refs: [activity.evidence[0].key],
      }] } as T, ms: 1 };
    } };
    expect(await dayStep({ db: ctx.db, llm }, store, date, base + 40 * minute, { allowModel: summaries === "neither" }))
      .toEqual({ ok: true, calls: summaries === "neither" ? 1 : 0 });
    const expected = summaries === "neither" ? fallback : summaries === "mac" ? macSummary : phoneSummary;
    const handler = createHandler({ db: ctx.db, token: ctx.config.token });
    const get = (path: string) => handler(new Request(`http://127.0.0.1:47823${path}`, {
      headers: { host: "127.0.0.1:47823", authorization: `Bearer ${ctx.config.token}` },
    }));
    const view = await (await get(`/v1/days/${date}`)).json();
    expect(view.detail.items).toHaveLength(1);
    expect(view.detail.items[0]).toMatchObject({
      title: expected.title, description: expected.summary, record_ids: [mac.id, phone.id],
      sources: ["mac.audio", "android.audio"], active_seconds: 13 * 60,
    });
    for (const record of [mac, phone]) {
      const original = await (await get(`/v1/records/${record.id}`)).json();
      expect(original).toMatchObject({ id: record.id, body: record.body });
    }
    if (summaries === "both") {
      expect(storedSummary(ctx.db, macGroup!)).toMatchObject(macSummary);
      expect(storedSummary(ctx.db, phoneGroup!)).toMatchObject(phoneSummary);
    }
  } finally { ctx.cleanup(); }
});

test("两份同场录音在 30 段上限里只占一个名额", () => {
  const ctx = setup();
  try {
    const records = pair();
    const sessions = Array.from({ length: 29 }, (_, i) => fixture({
      source: "codex.session", source_ref: `synthetic-session-${i}`, kind: "span",
      t_start: at(20 + i * 5), t_end: at(22 + i * 5), body: `[我] 合成展台的导览文件已完成第 ${i + 1} 项核对。`,
    }));
    expect(ctx.db.ingest([...records, ...sessions]).accepted).toBe(31);
    const end = base + 180 * minute;
    const plan = reviewPlan(ctx.db, base, end);
    expect(plan.segments).toHaveLength(30);
    const result = composeReview(plan.segments, { ...emptyDayOutput,
      items: plan.segments.map(segment => ({ activity: segment.key, title: "合成展台筹备", description: "核对了展台的导览文件。",
        refs: [`${segment.key}:${segment.evidence[0]!.key}`] })),
    }, end, at(180), plan.omittedRecordIds, plan.dependencyRecordIds);
    const ids = result.items.flatMap(item => item.record_ids);
    expect(result.items).toHaveLength(30);
    expect(new Set(ids)).toEqual(new Set([...records, ...sessions].map(r => r.id)));
  } finally { ctx.cleanup(); }
});

test("两端相同发言只取一次，同一人改口和手机独有的尾句仍可核对", () => {
  const ctx = setup();
  try {
    const tail = "定稿由五百份改成三百份。";
    const [mac, phone] = pair([...linesAt(4, shared), [11, tail]]);
    expect(ctx.db.ingest([mac, phone]).accepted).toBe(2);
    const { segments } = reviewPlan(ctx.db, base, base + 40 * minute);
    expect(segments).toHaveLength(1);
    const lines = segments[0]!.evidence.map(e => e.text);
    for (const text of shared) expect(lines.filter(line => line === text)).toHaveLength(1);
    expect(lines).toContain(tail);
    expect(segments[0]!.records.map(row => row.id)).toEqual([mac.id, phone.id]);
    expect(ctx.db.get(phone.id)?.body).toContain(tail);
  } finally { ctx.cleanup(); }
});
