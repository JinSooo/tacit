import { createHash, randomUUID } from "node:crypto";
import { expect, test } from "bun:test";
import { toLocalIso } from "../../packages/record/index.ts";
import { recordStatistics } from "../src/ask-statistics.ts";
import { sceneQuotes } from "../src/ask-scenes.ts";
import type { AskEvidence } from "../src/ask.ts";
import { groundedQuote } from "../src/distill/quotes.ts";
import { distillExclusionPrefix } from "../src/distill/segment-exclusion.ts";
import { conversationDetail, conversationsIn, saveSummary, storedSummary } from "../src/conversations.ts";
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

// The watch and iPhone both send a span per utterance, with a distinct reference for each.
const watch = "watch-abcde234";
function sentences(texts: readonly string[], start = 4, device = watch) {
  const scene = randomUUID();
  return texts.map((text, i) => fixture({
    source: device === watch ? "watch.audio" : "android.audio", device, title: "对话记录",
    source_ref: createHash("sha256").update(`${scene}:${i}`).digest("hex"),
    context: { extra: { conversation_scene_id: scene } }, kind: "span", capture: { method: "asr" },
    t_start: at(start + i), t_end: at(start + i + 0.1),
    body: `[${at(start + i).slice(11, 19)}] ${i % 2 === 0 ? "我" : "对方 1"}：${text}`,
  }));
}

test.each(["手机", "电脑", "手机及电脑"])("手表和%s同场时合并回顾和时长，原文仍按设备分场", other => {
  const ctx = setup();
  try {
    const tail = "手表单独录到的补充说明放在展架下方。";
    const wrist = sentences([...shared, tail]);
    const phone = other === "电脑" ? [] : sentences(shared, 4, "ios-abcde234");
    const desktop = other === "手机" ? [] : [recording("windows.audio", "win-abcde234", 0, 8, linesAt(4, shared))];
    const records = [...desktop, ...phone, ...wrist];
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    const end = base + 40 * minute;
    const drafts = dayDrafts(ctx.db, base, end, { covered: new Set() });
    expect(drafts).toHaveLength(1);
    const seconds = desktop.length ? 486 : 30;
    expect(drafts[0]!.active_seconds).toBe(seconds);
    expect(new Set(drafts[0]!.sources)).toEqual(new Set(records.map(r => r.source)));
    expect(new Set(drafts[0]!.record_ids)).toEqual(new Set(records.map(r => r.id)));
    const { segments } = reviewPlan(ctx.db, base, end);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.evidence.map(entry => entry.text)).toEqual([...shared, tail]);
    expect(new Set(segments[0]!.records.map(r => r.id))).toEqual(new Set(records.map(r => r.id)));
    expect(conversationsIn(ctx.db, base, end)).toHaveLength(other === "手机及电脑" ? 3 : 2);
    const detail = conversationDetail(ctx.db, wrist[1]!.id);
    expect(detail.record_ids).toEqual(wrist.map(r => r.id));
    expect(detail.records.map(r => r.body)).toEqual(wrist.map(r => r.body));
    expect(detail.turns.flatMap(t => t.sources?.map(s => s.record_id))).toEqual(detail.record_ids);
    const input = { language: "zh" as const, question: "录音总时长", history: [] };
    expect(recordStatistics(ctx.db, input, end)).toMatchObject({
      sentences: [{ text: expect.stringContaining(`${seconds} 秒`) }],
    });
    expect(recordStatistics(ctx.db, { ...input, scope: { source: "watch.audio" } }, end)).toMatchObject({
      sentences: [{ text: expect.stringContaining("30 秒") }], evidence: [{ source: "watch.audio" }, { source: "watch.audio" }],
    });
  } finally { ctx.cleanup(); }
});

function withFraction(rows: ReturnType<typeof sentences>, fraction: string) {
  const precise = (stamp: string) => stamp.slice(0, 19) + fraction + stamp.slice(19);
  return rows.map(row => ({ ...row, t_start: precise(row.t_start), t_end: precise(row.t_end!) }));
}

test("同一句手机和手表在同一秒内起录，合场保留第一句和两份独立来源", () => {
  const ctx = setup();
  try {
    const phone = withFraction(sentences(shared, 4, "ios-abcde234"), ".250875");
    const wrist = withFraction(sentences(shared), ".741");
    expect(ctx.db.ingest([...phone, ...wrist]).accepted).toBe(8);
    const { segments } = reviewPlan(ctx.db, base, base + 40 * minute);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.records).toHaveLength(8);
    expect(segments[0]!.evidence.map(e => e.text)).toEqual([...shared]);
    expect(Date.parse(segments[0]!.evidence[0]!.at)).toBeGreaterThanOrEqual(Date.parse(phone[0]!.t_start));
    expect(conversationsIn(ctx.db, base, base + 40 * minute)).toHaveLength(2);
  } finally { ctx.cleanup(); }
});

test.each([[".010", ".510", ".600", 2], [".010", ".510", ".510", 2], [".010", ".510", ".110", 1]] as const)(
  "同场同秒短答按实际重叠区分，手机 %s 至 %s，手表 %s 开始", (from, to, wristAt, copies) => {
    const ctx = setup();
    try {
      const clock = at(8);
      const turn = (device: string, low: string, high: string) => {
        const rows = sentences([...shared, "不。"], 4, device);
        const last = rows[4]!;
        last.t_start = clock.slice(0, 19) + low + clock.slice(19);
        last.t_end = clock.slice(0, 19) + high + clock.slice(19);
        return rows;
      };
      const rows = [...turn("ios-abcde234", from, to), ...turn(watch, wristAt, ".990")];
      expect(ctx.db.ingest(rows).accepted).toBe(rows.length);
      const { segments } = reviewPlan(ctx.db, base, base + 40 * minute);
      expect(segments).toHaveLength(1);
      expect(segments[0]!.evidence.map(e => e.text)).toEqual([...shared, ...Array(copies).fill("不。")]);
      const evidence: AskEvidence[] = rows.map((r, i) => ({
        n: i + 1, id: r.id, record_id: r.id, version_id: r.id, title: r.title, source: r.source,
        quote: r.body!, t_start: r.t_start,
      }));
      sceneQuotes(ctx.db, evidence, "zh", line => line);
      expect(evidence[0]!.shared_utterances).toHaveLength(1);
      for (const i of [4, 9]) expect(evidence[i]!.shared_utterances ?? []).toHaveLength(2 - copies);
    } finally { ctx.cleanup(); }
  });

test("旧手机单句没有时钟前缀，保留带毫秒的实际起点", () => {
  const ctx = setup();
  try {
    const [row] = withFraction(sentences([shared[0]], 4, "ios-abcde234"), ".250");
    row!.body = "我：" + shared[0];
    expect(ctx.db.ingest([row!]).accepted).toBe(1);
    const plan = reviewPlan(ctx.db, base, base + 40 * minute);
    expect(plan.segments.flatMap(s => s.evidence.map(e => e.text))).toEqual([shared[0]]);
  } finally { ctx.cleanup(); }
});

test.each([0, 1, 250, 500, 999])("手表和手机录音在整秒后 %i 毫秒起录，仍须严格重叠过半才合场", ms => {
  for (const delta of [1, 3]) {
    const ctx = setup();
    try {
      // Both clients stamp the span with fractions but render a whole-second clock in the body.
      const rows = [...sentences(shared, 4 + delta / 60), ...sentences(shared, 4, "ios-abcde234")];
      const records = withFraction(rows, ms ? "." + String(ms).padStart(3, "0") : "");
      expect(ctx.db.ingest(records).accepted).toBe(8);
      const { segments } = reviewPlan(ctx.db, base, base + 40 * minute);
      expect(segments).toHaveLength(delta === 1 ? 1 : 2);
      expect(segments.flatMap(s => s.evidence)).toHaveLength(8);
    } finally { ctx.cleanup(); }
  }
});

test("同一项目同一人，错时的手机、两次相邻手表录音和不同原话的电脑各自成场", () => {
  const ctx = setup(), store = new DistillStore(ctx.db);
  try {
    const first = sentences(shared), second = sentences(shared, 8);
    const phone = sentences(shared, 0, "ios-abcde234");
    const desktop = recording("mac.audio", "mac-abcde234", 4, 8, linesAt(4, different));
    const records = [...phone, ...first, ...second, desktop];
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    store.upsertProject({ id: "garden", name: "合成苗圃", keys: { repos: [], hosts: [], chats: [] } });
    store.upsertThread({ id: "guide", title: "导览图", status: "active", project_id: "garden" });
    for (const r of records) {
      store.createFrame({ id: r.id, key: "audio:" + r.id, record_ids: [r.id], t_start_ms: Date.parse(r.t_start),
        t_end_ms: Date.parse(r.t_end!), chars: r.body.length, private: 0, status: "new" });
      store.assign(r.id, "guide", "rule", 1);
    }
    const end = base + 40 * minute;
    const expected = [phone, first, second, [desktop]].map(rows => rows.map(r => r.id));
    expect(conversationsIn(ctx.db, base, end, watch).map(g => g.record_ids)).toEqual(expected.slice(1, 3));
    const drafts = dayDrafts(ctx.db, base, end, { covered: new Set() });
    expect(drafts.map(d => d.record_ids)).toEqual(expect.arrayContaining(expected));
    expect(drafts).toHaveLength(4);
  } finally { ctx.cleanup(); }
});

test("手表修正沿用实际说话人，只用公开、未被排除的证据", () => {
  const ctx = setup();
  try {
    const wrist = sentences([...shared, ...different]);
    const updated = "更正后把纸质解说牌放在西侧的小木屋。";
    const edit = fixture({ source: "manual.correction", corrects: wrist[1]!.id, t_start: at(14),
      body: `[10:05:00] 对方 2：${updated}`, capture: { method: "manual" } });
    wrist[4]!.sensitivity = "private";
    const privateEdit = fixture({ ...edit, id: fixture().id, corrects: wrist[5]!.id, sensitivity: "private", body: different[1] });
    const desktop = recording("mac.audio", "mac-abcde234", 0, 8, linesAt(4, shared));
    const records = [...wrist, edit, privateEdit, desktop];
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    ctx.db.db.prepare("INSERT INTO distill_state(k,v) VALUES (?, 'true')").run(distillExclusionPrefix + wrist[6]!.id);
    const { segments } = reviewPlan(ctx.db, base, base + 40 * minute);
    const lines = segments.flatMap(s => s.evidence);
    expect(lines.find(e => e.text === updated)).toMatchObject({ role: "other", speaker: "对方 2", reference: { id: wrist[1]!.id } });
    expect(lines.some(e => e.text === shared[1] && e.reference.id === desktop.id)).toBe(true);
    for (const text of different.slice(0, 3)) expect(lines.some(e => e.text.includes(text))).toBe(false);
    expect(groundedQuote(wrist[0], shared[0])).toBe(true);
    expect(groundedQuote(wrist[1], shared[1])).toBe(false);
    expect(ctx.db.get(wrist[1]!.id)?.body).toBe(wrist[1]!.body);
    expect(conversationDetail(ctx.db, wrist[1]!.id).records[1]).toMatchObject({
      id: wrist[1]!.id, revision_id: edit.id, body: edit.body,
    });
  } finally { ctx.cleanup(); }
});
