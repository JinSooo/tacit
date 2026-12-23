import { readDayEvidence } from "../src/distill/day-evidence.ts";
import { expect, test } from "bun:test";
import { toLocalIso, type RecordV1 } from "../../packages/record/index.ts";
import { reviewPlan, type DraftItem } from "../src/distill/day-review.ts";
import { dayStep, type LLM } from "../src/distill/run.ts";
import { Projection } from "../src/devices/projection.ts";
import { touchProjectionDay } from "../src/devices/projection-store.ts";
import { localDateString, localDayBounds, localDayStart, localDayStartAt } from "../src/local-date.ts";
import type { LLMRequest } from "../src/llm/types.ts";
import { DistillStore } from "../src/distill/store.ts";
import { startServer } from "../src/server.ts";
import { correctTimelineSegment } from "../src/timeline.ts";
import { emptyDayOutput, fixture, setup } from "./helpers.ts";

const date = "2026-02-06", midnight = Date.parse(`${date}T00:00:00`);
const min = 60_000, now = midnight + 18 * 60 * min;
const at = (minute: number) => toLocalIso(midnight + minute * min);
const note = (minute: number, body: string) =>
  fixture({ source: "manual.note", t_start: at(minute), title: "苗圃手记", body });
const chat = (minute: number, body: string, fromMe: 0 | 1 = 1, name = "苗圃群") =>
  fixture({ source: "mac.wechat", t_start: at(minute), body,
    context: { app: "com.example.Chat", chat: name, extra: { from_me: fromMe } } });
const session = (minute: number, sourceRef: string, body: string, tool?: string) =>
  fixture({ source: "codex.session", source_ref: sourceRef, title: "核对育苗布局", t_start: at(minute),
    kind: "span", t_end: at(minute + 2), body, ...(tool ? { context: { extra: { tool } } } : {}) });
const drafts = (store: DistillStore): DraftItem[] => store.dayView(date, { now })?.drafts;

test("当天未整理时也返回草稿，追加同活动记录后沿用整理段的锚点", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const first = chat(480, "育苗盘放在东边。");
    const second = chat(482, "已经贴好育苗标签。");
    expect(ctx.db.ingest([first]).accepted).toBe(1);
    expect(store.dayView(date, { now })).toMatchObject({ date, detail: null, drafts: [{
      id: first.id, title: "苗圃群", excerpt: "育苗盘放在东边。",
      record_ids: [first.id], sources: ["mac.wechat"], apps: [{ source: "mac.wechat", app: "com.example.Chat" }],
    }] });
    expect(ctx.db.ingest([second]).accepted).toBe(1);
    const firstRefresh = drafts(store);
    const secondRefresh = store.dayView(date, { now: now + 30_000 })?.drafts;
    expect(firstRefresh).toHaveLength(1);
    expect(firstRefresh[0]).toMatchObject({ id: first.id, record_ids: [first.id, second.id], active_seconds: 360 });
    expect(secondRefresh).toEqual(firstRefresh);
    expect(reviewPlan(ctx.db, midnight, now).segments[0]?.id).toBe(firstRefresh[0]?.id);
  } finally { ctx.cleanup(); }
});

test("只写了标题的补写也出现在时间线上", () => {
  const ctx = setup();
  try {
    const entry = { ...note(480, ""), title: "定了周六的骑行路线" };
    expect(ctx.db.ingest([entry]).accepted).toBe(1);
    expect(drafts(new DistillStore(ctx.db))).toMatchObject([{ id: entry.id, title: entry.title, record_ids: [entry.id], sources: ["manual.note"] }]);
  } finally { ctx.cleanup(); }
});

test("补写到往日的记录先作为草稿出现在那天，整理进去后不再重复", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db), nextDay = now + 24 * 60 * min;
    const day = () => store.dayView(date, { now: nextDay });
    expect(day()).toBeNull();
    const added = { ...note(600, "和园丁约好周六来换土。"), title: "约好换土" };
    const hidden = { ...note(610, "只给自己看。"), sensitivity: "private" as const };
    expect(ctx.db.ingest([added, hidden]).accepted).toBe(2);
    // 那天还没有整理结果时也能看到。
    expect(day()).toMatchObject({ date, detail: null, drafts: [{ id: added.id, late: true, title: "约好换土", record_ids: [added.id] }] });
    expect(day()!.drafts).toHaveLength(1);
    expect(store.dayView(date, { agent: true, now: nextDay })).toBeNull();

    const reviewed = { summary: null, timeline: [], items: [], cutoff: at(1440), ...localDayBounds(midnight) };
    store.upsertDay({ date, detail: { ...reviewed, record_ids: [], omitted_record_ids: [] } });
    expect(day()!.drafts).toHaveLength(1);
    store.upsertDay({ date, detail: { ...reviewed, record_ids: [added.id], omitted_record_ids: [] } });
    expect(day()).not.toHaveProperty("drafts");
  } finally { ctx.cleanup(); }
});

test("往日无整理结果时用当天的草稿，整理成功后原位换成正式段", async () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db), nextDay = localDayStartAt(now, 1) + 9 * 60 * min;
    const day = () => store.dayView(date, { now: nextDay, historicalDrafts: true });
    const activity = session(480, "greenhouse#history", "[我] 北边苗床的标签已核对，全部与清单相符。");
    const hidden = { ...note(610, "只给自己看的苗床编号。"), sensitivity: "private" as const };
    expect(ctx.db.ingest([activity, hidden]).accepted).toBe(2);
    const [draft] = drafts(store);
    expect(day()).toMatchObject({ date, ...localDayBounds(midnight), detail: null, drafts: [{ ...draft!, late: true }] });
    expect(day()?.drafts).toHaveLength(1);
    expect(store.day(date)).toBeNull();
    expect(store.dayView(date, { agent: true, now: nextDay, historicalDrafts: true })).toBeNull();

    const llm: LLM = {
      async complete<T>({ prompt }: LLMRequest) {
        const { activities } = JSON.parse(/<data>\n([\s\S]*)\n<\/data>/.exec(prompt)![1]!) as {
          activities: { key: string; evidence: { key: string }[] }[];
        };
        return { ok: true, ms: 1, data: { ...emptyDayOutput, items: activities.map(entry => ({
          activity: entry.key, content: "result", title: "Check seedbed labels", description: "The north seedbed labels match the inventory.",
          refs: entry.evidence.map(evidence => evidence.key),
        })) } as T };
      },
    };
    expect(await dayStep({ db: ctx.db, llm }, store, date, nextDay)).toEqual({ ok: true, calls: 1 });
    expect(day()?.detail.items).toMatchObject([{ id: draft!.id, title: "Check seedbed labels", record_ids: [activity.id] }]);
    expect(day()).not.toHaveProperty("drafts");

    expect(ctx.db.ingest([session(780, "greenhouse#new", "[我] 检查南边苗床的浇水安排。")]).accepted).toBe(1);
    expect(day()).toEqual(store.dayView(date, { now: nextDay }));
    expect(day()).not.toHaveProperty("drafts");
  } finally { ctx.cleanup(); }
});

test("配对投影保持当天草稿和往日补写，并带上最近未整理往日的草稿", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db), nextDay = localDayStartAt(now, 1) + 9 * 60 * min;
    const activity = session(480, "greenhouse#projection", "[我] 核对温室的育苗盘编号。");
    expect(ctx.db.ingest([activity]).accepted).toBe(1);
    touchProjectionDay(ctx.db.db, date);
    const projected = (at: number) => new Projection(ctx.db, at).pull("fixture-viewer", { cursor: 0 })
      .changes.find(change => change.kind === "day" && change.id === date);
    expect(projected(now)).toMatchObject({ op: "upsert", data: { drafts: [{ id: activity.id }] } });
    expect(projected(now)?.data).not.toHaveProperty("drafts.0.late");
    const expected = { id: activity.id, record_ids: [activity.id], late: true };
    expect(projected(nextDay)).toMatchObject({ op: "upsert",
      data: { ...localDayBounds(midnight), detail: null, drafts: [expected] } });
    expect(store.dayView(date, { now: nextDay, historicalDrafts: true })?.drafts).toMatchObject([expected]);
    const outsideWindow = localDayStartAt(now, 30);
    expect(projected(outsideWindow)).toMatchObject({ op: "delete" });

    const entry = note(600, "补记苗床已经换土。");
    expect(ctx.db.ingest([entry]).accepted).toBe(1);
    expect(projected(nextDay)).toMatchObject({ op: "upsert", data: {
      detail: null, drafts: [expected, { id: entry.id, late: true }],
    } });
    expect(projected(outsideWindow)).toMatchObject({ op: "upsert", data: { detail: null, drafts: [{ id: entry.id, late: true }] } });
    store.upsertDay({ date, detail: { summary: null, items: [], record_ids: [entry.id] } });
    expect(projected(nextDay)?.data).toMatchObject({ detail: { items: [] } });
    expect(projected(nextDay)?.data).not.toHaveProperty("drafts");
  } finally { ctx.cleanup(); }
});

// 用户报告：没说几句的录音在时间线上单独占一行“一场对话”，整理好之后才知道是零碎内容。
test("没说几句的录音，草稿先标为零碎；还在说、说得多、会议、已归事项和改写过的照常显示", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const talk = (minute: number, lines: string[], context?: RecordV1["context"]) => fixture({ source: "mac.audio", kind: "span",
      t_start: at(minute), t_end: at(minute + 1), ...(context ? { context } : {}),
      body: lines.map((line, i) => `[${at(minute).slice(11, 17)}${String(i * 5).padStart(2, "0")}] ${line}`).join("\n") });
    const brief = talk(480, ["我：那个伞放门口了吗？", "对方：放了，两把都在。"]);
    const long = talk(530, ["我：苗床的标签我们改成按行编号，东边用绿色，西边用黄色。", "对方：可以，那我周四下午把新的标签打出来，顺便把旧的收走。"]);
    const meeting = talk(580, ["我：今天先到这里。"], { app: "com.example.Meeting" });
    const owned = talk(630, ["我：花种已经到了。"]);
    const edited = talk(680, ["我：周六上午去取。"]);
    const ongoing = talk(now / min - midnight / min - 5, ["我：先看看天气。"]);
    const said = chat(730, "好的，周六见。");
    expect(ctx.db.ingest([brief, long, meeting, owned, edited, ongoing, said]).accepted).toBe(7);
    store.upsertProject({ id: "nursery", name: "虚构苗圃", keys: { repos: [], hosts: [], chats: [] } });
    store.upsertThread({ id: "seeds", status: "active", project_id: "nursery", title: "订花种" });
    store.createFrame({ id: "seeds-frame", key: "audio:seeds", record_ids: [owned.id], t_start_ms: Date.parse(owned.t_start),
      t_end_ms: Date.parse(owned.t_end!), chars: owned.body.length, private: 0, status: "new" });
    store.assign("seeds-frame", "seeds", "rule", 1);
    const quiet = (view: DraftItem[]) => view.filter(item => item.quiet).map(item => item.record_ids[0]);
    expect(quiet(drafts(store))).toEqual([brief.id, edited.id]);
    expect(drafts(store)).toHaveLength(7);
    const target = drafts(store).find(item => item.record_ids[0] === edited.id)!;
    expect(correctTimelineSegment(store, date, target.id, { description: "周六上午去取花种。", t_start: target.t_start,
      record_ids: target.record_ids, expected_description: target.excerpt }, { now })).not.toBeNull();
    expect(quiet(drafts(store))).toEqual([brief.id]);
    expect(drafts(store).find(item => item.id === target.id)).toMatchObject({ excerpt: "周六上午去取花种。" });
    // 十分钟后没再接着说，就算说完了。
    expect(quiet(store.dayView(date, { now: now + 10 * min })?.drafts)).toEqual([brief.id, ongoing.id]);
    touchProjectionDay(ctx.db.db, date);
    const sent = new Projection(ctx.db, now).pull("fixture-viewer", { cursor: 0 })
      .changes.find(change => change.kind === "day" && change.id === date)?.data as { drafts: DraftItem[] };
    expect(quiet(sent.drafts)).toEqual([brief.id]);
  } finally { ctx.cleanup(); }
});

test("截止时间只留下跨界录音的后半段，已整理的点记录不会再次出现", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const cutoff = 540;
    const earlier = note(cutoff, "刚把苗床标好。");
    const coveredFractional = { ...note(cutoff, "核对过的手记。"), t_start: new Date(midnight + cutoff * min + 800).toISOString() };
    const audio = fixture({ source: "mac.audio", kind: "span", t_start: at(cutoff - 2), t_end: at(cutoff + 3),
      body: `[${at(cutoff - 1).slice(11, 19)}] 我：刚换了育苗盘。\n[${at(cutoff + 1).slice(11, 19)}] 我：分好了两排豆苗。` });
    const newest = note(cutoff + 60, "取来了一包花种。");
    expect(ctx.db.ingest([earlier, coveredFractional, audio, newest]).accepted).toBe(4);
    store.upsertProject({ id: "nursery", name: "虚构苗圃", keys: { repos: [], hosts: [], chats: [] } });
    store.upsertThread({ id: "seedlings", status: "active", project_id: "nursery", title: "调整育苗排布" });
    store.createFrame({ id: "audio-frame", key: "audio:fixture", record_ids: [audio.id], t_start_ms: Date.parse(audio.t_start),
      t_end_ms: Date.parse(audio.t_end!), chars: audio.body.length, private: 0, status: "new" });
    store.assign("audio-frame", "seedlings", "rule", 1);
    store.upsertDay({ date, detail: { cutoff: at(cutoff), items: [{
      id: audio.id, title: "更换育苗盘", description: "把豆苗的托盘换了一次。", t_start: at(cutoff - 2), t_end: at(cutoff),
      active_seconds: 120, sources: ["mac.audio"], record_ids: [earlier.id, audio.id, coveredFractional.id], project_id: "nursery",
      evidence: [{ id: audio.id, at: audio.t_start, source: audio.source, title: audio.title }],
    }] } });
    const response = store.dayView(date, { now })!;
    expect(response.detail.items.map((item: { id: string }) => item.id)).toEqual([audio.id]);
    expect(response.detail.items[0]).not.toHaveProperty("active_intervals");
    expect(response.drafts).toHaveLength(2);
    expect(response.drafts[0]).toMatchObject({
      id: `${audio.id}:${Date.parse(at(cutoff))}`, title: "一场对话", excerpt: "分好了两排豆苗。",
      t_start: at(cutoff), t_end: at(cutoff + 3), active_seconds: 180,
      active_intervals: [{ start: new Date(at(cutoff)).toISOString(), end: new Date(at(cutoff + 3)).toISOString() }],
      record_ids: [audio.id], project_id: "nursery", thread_id: "seedlings",
    });
    expect(response.drafts[1].record_ids).toEqual([newest.id]);
    expect(JSON.stringify(response.drafts)).not.toContain("刚换了育苗盘");
    expect(store.dayView(date, { agent: true, now })).not.toHaveProperty("drafts");
    expect(store.dayView(date, { now: now + 24 * 60 * min })).not.toHaveProperty("drafts");
  } finally { ctx.cleanup(); }
});

test("草稿排除各类噪声和私密原文及修正，同时打开的无关窗口不混入原文", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const corrected = note(760, "修正前公开的手记。");
    const privateNote = { ...note(720, "不会进入草稿或小组件快照的原文。"), sensitivity: "private" as const };
    const noise = [
      fixture({ source: "mac.screen", kind: "span", t_start: at(360), t_end: at(380) }),
      fixture({ source: "mac.browser", source_ref: "browser:fixture", kind: "span", t_start: at(400), t_end: at(420) }),
      fixture({ source: "mac.app", kind: "span", t_start: at(440), t_end: at(460) }),
      fixture({ source: "windows.screen", kind: "span", t_start: at(460), t_end: at(462) }),
      fixture({ source: "windows.browser", source_ref: "Chrome:Default:1", kind: "span", t_start: at(463), t_end: at(465) }),
      session(480, "eval#a", "[我] 假评测正文。", "accuracy-eval"),
      session(540, "release#a", "[我] [tacit-tool-session:release-check]"),
      session(600, "automated#a", "[我] Automation: 合成任务\nAutomation ID: fixture\n\n[AI] 自动输出。"),
      session(620, "automated#b", "[AI] 异步自动输出。"),
      session(660, "summary#a", "[我] This session is being continued from a previous conversation.\n\n[AI] 压缩后的输出。"),
      session(680, "handoff#a", "[我] Context handoff (manual_context): 合成内容。\n\n[AI] 机器交接结果。"),
      session(690, "ack#a", "[我] 继续吧！\n\n[AI] 好的。"),
      privateNote,
      corrected,
      fixture({ source: "manual.correction", corrects: corrected.id, t_start: at(761), body: "私密修正", sensitivity: "private" }),
      chat(780, "同意！"),
      chat(781, "怎么又不跑了？"),
      chat(782, "继续吧。"),
      session(840, "release#b", "[我] 同一个发布检查会话的后续输入。"),
      // 截止前只靠工具标记识别的评测会话，截止后的批次也不成草稿（草稿只读截止后的记录时仍要补查）。
      session(845, "eval#b", "[我] 评测会话的后续输入。"),
    ];
    const substantive = chat(850, "东侧加装了遮阳板。");
    const background = fixture({ source: "mac.screen", kind: "span", t_start: at(849), t_end: at(851) });
    expect(ctx.db.ingest([...noise, substantive, background]).accepted).toBe(noise.length + 2);
    store.upsertDay({ date, detail: { cutoff: at(550), items: [] } });
    expect(drafts(store)).toHaveLength(1);
    expect(drafts(store)[0]).toMatchObject({
      excerpt: "东侧加装了遮阳板。", record_ids: [substantive.id], sources: ["mac.wechat"],
    });
    expect(JSON.stringify(drafts(store))).not.toContain("快照的原文");
    expect(ctx.db.get(privateNote.id)?.sensitivity).toBe("private");
    // 无截止时间时，较早的噪声也不会独立成段。
    store.upsertDay({ date, detail: null });
    expect(drafts(store)).toHaveLength(1);
  } finally { ctx.cleanup(); }
});

test("编排器转来的子任务结果和定时任务不当作本人原话", () => {
  // 2026-11-24：T3 转来的子任务完成通知被当成用户输入，成了时间线草稿的摘录。
  const record = fixture({ source: "claude_code.session", source_ref: "orchestrated#a", title: "Claude Code · 苗圃 · 换遮阳网",
    t_start: at(500), kind: "span", t_end: at(512),
    body: "[我] 把东侧苗床的遮阳网换成七成密度的。\n\n[AI] 已记下。\n\n[我] [T3 Code: scheduled task \"合成\"]\n合成定时任务。\n\n[AI] 已执行。\n\n[我] Delegated task node:delegated-task:fixture (合成任务) [completed]:\n合成结果。\n\n[AI] 收到。" });
  const entries = readDayEvidence({ id: record.id, source: record.source, title: record.title, at: record.t_start },
    record, record.body, false, Date.parse(record.t_start), Date.parse(record.t_end!) + 1) ?? [];
  expect(entries.filter(e => e.role === "user").map(e => e.text)).toEqual(["把东侧苗床的遮阳网换成七成密度的。"]);
});

test("摘录优先用本人原话，脱敏后取一句至多 60 字，无本人原话才用对方原话", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const secret = "sk-FAKEsampleOnly012345678901";
    const mine = chat(481, `入口口令 ${secret} ${"🌱".repeat(70)}。第二句不展示。`);
    const other = chat(480, "早到的对方原话。", 0);
    const otherOnly = chat(540, "育苗盘收好了。下一句不用展示。", 0, "种植台");
    expect(ctx.db.ingest([mine, other, otherOnly]).accepted).toBe(3);
    // 模拟旧版采集器遗留的未脱敏正文，单独验证读时脱敏。
    ctx.db.db.prepare("UPDATE records SET body=? WHERE id=?").run(mine.body, mine.id);
    const [first, second] = drafts(store);
    expect(first?.excerpt).toStartWith("入口口令 [已脱敏:OpenAI]");
    expect(Array.from(first!.excerpt)).toHaveLength(60);
    expect(first?.excerpt).not.toContain(secret);
    expect(second?.excerpt).toBe("育苗盘收好了。");
  } finally { ctx.cleanup(); }
});

test("HTTP 返回当天及无整理结果的历史草稿，已整理的往日和 MCP 照旧", async () => {
  const ctx = setup();
  const server = startServer({ db: ctx.db, token: ctx.config.token, agentToken: ctx.config.agentToken, port: 0 });
  const get = (path: string, token = ctx.config.token) => fetch(`http://127.0.0.1:${server.port}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  try {
    const today = localDateString(Date.now());
    expect(await (await get(`/v1/days/${today}`)).json()).toEqual({
      date: today, ...localDayBounds(localDayStart(today)!), detail: null, drafts: [],
    });
    const current = fixture({ source: "codex.session", source_ref: "greenhouse#1", t_start: new Date(Date.now() - 2_000).toISOString(),
      title: "Codex · Greenhouse · Check the labels", body: "[我] Please check that the greenhouse labels match the trays.", context: { app: "codex" } });
    const earlier = session(540, "greenhouse#earlier", "[我] 核对昨日的育苗盘编号。");
    const noiseDate = localDateString(localDayStartAt(midnight, -1));
    const noiseTime = toLocalIso(localDayStart(noiseDate)! + 8 * 60 * min);
    const noise = [
      fixture({ source: "mac.screen", t_start: noiseTime, body: "示例育苗清单。" }),
      fixture({ source: "mac.browser", source_ref: "fixture-greenhouse-visit", t_start: noiseTime, body: "示例温室页面。" }),
    ];
    expect(ctx.db.ingest([current, earlier, ...noise]).accepted).toBe(4);
    const withDraft = await (await get(`/v1/days/${today}`)).json();
    expect(withDraft.drafts[0].apps).toEqual([{ source: "codex.session", app: "codex", name: "Codex" }]);
    expect(await (await get(`/v1/days/${date}`)).json()).toMatchObject({
      detail: null, drafts: [{ id: earlier.id, late: true }],
    });
    expect((await get(`/v1/days/${date}?drafts=0`)).status).toBe(404);
    const empty = await get(`/v1/days/${noiseDate}`);
    expect(empty.status).toBe(404);
    expect(await empty.json()).toEqual({ error: "内容不存在" });
    const store = new DistillStore(ctx.db);
    store.upsertDay({ date, detail: { summary: "标好了育苗区。", items: [] } });
    store.upsertDay({ date: today, detail: { summary: "完成了盘点。", items: [] } });
    expect(await (await get(`/v1/days/${date}`)).json()).not.toHaveProperty("drafts");
    const mcp = await (await get(`/v1/agent/get?tool=codex&id=${today}&level=detail`, ctx.config.agentToken)).json();
    expect(mcp.item.date).toBe(today);
    expect(mcp.item).not.toHaveProperty("drafts");
  } finally { await server.stop(true); ctx.cleanup(); }
});

test("合成重日 3200 条记录，dayView 在时限内生成草稿", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const records = Array.from({ length: 3200 }, (_, i) => {
      const tStart = 60 + i / 4;
      if (i < 1600) return note(tStart, "核对花盆标签和托盘编号。");
      if (i % 4 === 0) return chat(tStart, "育苗组确认了新的盘点时间。", 1, `合成群 ${i % 24}`);
      if (i % 4 === 1) return session(tStart, `synthetic-${i}#1`, "[我] 核对已贴好的育苗盘标签。\n\n[AI] 标签与入库清单一致。");
      if (i % 4 === 2) return note(tStart, "记录今天的育苗盘清单。");
      return fixture({ source: "mac.screen", kind: "span", t_start: at(tStart), t_end: at(tStart + 0.2),
        context: { app: "com.example.Garden", window: "育苗清单" } });
    });
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    const started = performance.now();
    const result = drafts(store);
    const elapsed = performance.now() - started;
    console.info(`dayView 3200 synthetic records: ${elapsed.toFixed(1)} ms (${result.length} drafts)`);
    expect(result.length).toBeGreaterThan(1500);
    // The Windows runner also measures this path, with headroom for VM scheduling.
    const budget = process.platform === "win32" ? 1000 : 300;
    expect(elapsed).toBeLessThan(budget);
    const historicalStarted = performance.now();
    const historical = store.dayView(date, { now: localDayStartAt(now, 1), historicalDrafts: true })?.drafts;
    const historicalElapsed = performance.now() - historicalStarted;
    console.info(`historical dayView 3200 synthetic records: ${historicalElapsed.toFixed(1)} ms (${historical.length} drafts)`);
    expect(historical).toHaveLength(30);
    expect(historicalElapsed).toBeLessThan(budget);
  } finally { ctx.cleanup(); }
});

test("聊天草稿那一行跳过语气词，取本人信息最多的一句（2026-11-23 用户反馈只看到“卧槽”）", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const records = [
      chat(480, "卧槽"), chat(481, "东边那排豆苗被风吹倒了。", 0), chat(482, "好的！"),
      chat(483, "明天把东边的豆苗重新扶起来"), chat(484, "顺便浇水"),
      chat(600, "嗯嗯", 1, "种植台"), chat(601, "花苗已经搬到温室里了。", 0, "种植台"),
    ];
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    expect(drafts(store).map(d => [d.title, d.excerpt])).toEqual([
      ["苗圃群", "明天把东边的豆苗重新扶起来"],
      // 本人只有语气词时用对方信息最多的一句。
      ["种植台", "花苗已经搬到温室里了。"],
    ]);
  } finally { ctx.cleanup(); }
});

test("AI 会话草稿仍按输入顺序取，不挑最长的一句（贴进去的日志、工具插入的提示更长）", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const pasted = "错误日志：" + "苗床传感器读数超时，".repeat(8);
    const s = session(480, "nursery#1", `[我] 把花苗移到东边。\n\n[AI] 已移好。\n\n[我] ${pasted}\n\n[AI] 已查看。`);
    expect(ctx.db.ingest([s]).accepted).toBe(1);
    expect(drafts(store)[0]?.excerpt).toBe("把花苗移到东边。");
  } finally { ctx.cleanup(); }
});

test("OpenCode follows the same import and draft rules as other AI sessions", () => {
  const ctx = setup();
  try {
    const record = fixture({
      source: "opencode.session", source_ref: "nursery-layout#1", context: { app: "opencode" },
      title: "温室布局", kind: "span", t_start: at(480), t_end: at(525),
      body: "[我] 把花苗移到东边。\n\n[AI] 花苗已移到东边的育苗架，标签也已经贴好。",
    });
    expect(ctx.db.ingest([record], "mac", "android").rejected).toHaveLength(1);
    expect(ctx.db.ingest([{ ...record, source_ref: undefined }], "mac", "mac").rejected[0]?.errors[0]).toContain("/source_ref");
    expect(ctx.db.ingest([record], "mac", "mac").accepted).toBe(1);
    expect(ctx.db.ingest([record], "mac", "mac").duplicates).toBe(1);
    expect(drafts(new DistillStore(ctx.db))).toMatchObject([{
      sources: ["opencode.session"], record_ids: [record.id],
      active_seconds: 1800, excerpt: "把花苗移到东边。",
    }]);
  } finally { ctx.cleanup(); }
});

const batch = (ref: string, from: number, to: number, text: string) => fixture({
  source: "codex.session", source_ref: ref, title: text, kind: "span", t_start: at(from), t_end: at(to),
  body: `[我] ${text}\n\n[AI] 已处理。`,
});
const clock = (minute: number) => at(minute).slice(11, 19);
const heard = (from: number, to: number, label: string, text: string) => fixture({
  source: "android.audio", device: "android-test", kind: "span", t_start: at(from), t_end: at(to), title: "合成录音",
  body: `[${clock(from)}] ${label}：${text}`,
});
const spans = (items: DraftItem[]) => items.map(d => [Date.parse(d.t_start), Date.parse(d.t_end), d.record_ids]);
const span = (from: number, to: number, records: { id: string }[]) =>
  [midnight + from * min, midnight + to * min, records.map(r => r.id)];

test("手机对话里只有别人说话的小段不切碎同时进行的 AI 会话，两件事各一行（2026-12-04 用户反馈切成十几行）", () => {
  const ctx = setup();
  try {
    const work = [0, 5, 10, 15].map((m, i) => batch(`synthetic-seedbed#${i}`, 900 + m, 904 + m, `调整第 ${i + 1} 排苗床。`));
    const talk = [
      heard(901, 902, "我", "东边的苗床今天先浇水。"),
      heard(906, 906.5, "对方 1", "水管放在门口了。"),
      heard(911, 911.5, "对方 1", "下午可能会下雨。"),
      heard(916, 917, "我", "那就把花苗搬进温室。"),
      heard(919, 919.5, "对方 1", "我去拿推车。"),
    ];
    expect(ctx.db.ingest([...work, ...talk]).accepted).toBe(work.length + talk.length);
    const result = drafts(new DistillStore(ctx.db));
    expect(spans(result)).toEqual([span(900, 919, work), span(901, 919.5, talk)]);
    expect(result.map(d => d.title)).toEqual(["调整第 1 排苗床。", "一场对话"]);
  } finally { ctx.cleanup(); }
});

test("旁边的人聊天不切碎正在做的事，没有别的事时自己成段；会议里对方说话仍单独成段（2026-12-04）", () => {
  const ctx = setup();
  try {
    const work = batch("synthetic-seedbed#0", 600, 625, "把东侧苗床重新编号。");
    const nearby = [heard(608, 609, "对方 1", "中午去哪儿吃饭。"), heard(615, 616, "对方 1", "食堂今天有鱼。")];
    const alone = heard(700, 701, "对方 1", "门口的车谁停的。");
    const meeting = { ...heard(808, 812, "对方 1", "下周开始换新水泵。"), context: { app: "com.synthetic.meeting" } };
    const during = batch("synthetic-label#0", 800, 825, "打印西侧苗床的育苗标签。");
    expect(ctx.db.ingest([work, ...nearby, alone, during, meeting]).accepted).toBe(6);
    expect(drafts(new DistillStore(ctx.db)).map(d => d.title)).toEqual([
      "把东侧苗床重新编号。", "一场对话", "打印西侧苗床的育苗标签。", "一场对话", "打印西侧苗床的育苗标签。",
    ]);
  } finally { ctx.cleanup(); }
});

for (const [name, back] of [["覆盖过半", 15], ["覆盖不足六成", 9]] as const) {
  test(`被另一件事打断 5 分钟仍算同一段，记录不串到对方（${name}）`, () => {
    const ctx = setup();
    try {
      const first = batch("synthetic-seedbed#0", 600, back === 15 ? 605 : 602, "核对苗床编号。");
      const other = batch("synthetic-label#0", back === 15 ? 606 : 603, back === 15 ? 609 : 606, "打印育苗标签。");
      const again = batch("synthetic-seedbed#1", back === 15 ? 610 : 607, 600 + back, "把编号贴到托盘上。");
      expect(ctx.db.ingest([first, other, again]).accepted).toBe(3);
      const expected = [span(600, 600 + back, [first, again]), span(back === 15 ? 606 : 603, back === 15 ? 609 : 606, [other])];
      expect(spans(drafts(new DistillStore(ctx.db)))).toEqual(expected);
      const segments = reviewPlan(ctx.db, midnight, now).segments;
      expect(segments.map(s => s.records.map(r => r.id))).toEqual([[first.id, again.id], [other.id]]);
      expect(segments[0]!.evidence.some(e => e.text.includes("标签"))).toBe(false);
    } finally { ctx.cleanup(); }
  });
}

test("中途换事满 15 分钟，回来另起一段", () => {
  const ctx = setup();
  try {
    const first = batch("synthetic-seedbed#0", 600, 610, "核对苗床编号。");
    const other = batch("synthetic-label#0", 612, 622, "打印育苗标签。");
    const again = batch("synthetic-seedbed#1", 625, 665, "把编号贴到托盘上。");
    expect(ctx.db.ingest([first, other, again]).accepted).toBe(3);
    expect(spans(drafts(new DistillStore(ctx.db)))).toEqual([
      span(600, 610, [first]), span(612, 622, [other]), span(625, 655, [again]),
    ]);
  } finally { ctx.cleanup(); }
});

test("同一会话停顿不到 10 分钟接成一段，停顿 12 分钟且覆盖不足六成仍是两段", () => {
  const ctx = setup();
  try {
    const short = [batch("synthetic-seedbed#0", 600, 602, "核对苗床编号。"), batch("synthetic-seedbed#1", 610, 612, "补上缺的编号。")];
    const long = [batch("synthetic-label#0", 700, 702, "打印育苗标签。"), batch("synthetic-label#1", 714, 716, "重印看不清的标签。")];
    expect(ctx.db.ingest([...short, ...long]).accepted).toBe(4);
    expect(spans(drafts(new DistillStore(ctx.db)))).toEqual([
      span(600, 612, short), span(700, 702, [long[0]!]), span(714, 716, [long[1]!]),
    ]);
  } finally { ctx.cleanup(); }
});

test("停顿里有旁人说话、没回的消息，同一件事仍是一段（2026-12-04 审查：一段变成 12 行）", () => {
  for (const between of [(m: number) => heard(m, m + 1, "对方 1", "路过的人在聊天。"), (m: number) => chat(m, "园区下午停水一小时。", 0)]) {
    const ctx = setup();
    try {
      const work = [0, 9, 18, 27].map((m, i) => batch(`synthetic-seedbed#${i}`, 600 + m, 602 + m, `核对第 ${i + 1} 排苗床。`));
      const aside = [605, 614, 623].map(between);
      expect(ctx.db.ingest([...work, ...aside]).accepted).toBe(7);
      const expected = [[midnight + 600 * min, midnight + 629 * min]];
      expect(drafts(new DistillStore(ctx.db)).map(d => [Date.parse(d.t_start), Date.parse(d.t_end)])).toEqual(expected);
      expect(reviewPlan(ctx.db, midnight, now).segments.map(s => [s.start, s.end])).toEqual(expected);
    } finally { ctx.cleanup(); }
  }
});

test("归到同一件事的一条没回消息落在停顿里，不把这件事切成两段（2026-12-04 审查）", () => {
  const ctx = setup();
  try {
    const rows = [batch("synthetic-trays#0", 600, 601, "核对东侧育苗盘数量。"), chat(608, "西侧的育苗盘下午到。", 0),
      batch("synthetic-trays#1", 610, 611, "把缺的盘号补进清单。")];
    expect(ctx.db.ingest(rows).accepted).toBe(3);
    const store = new DistillStore(ctx.db);
    store.upsertThread({ id: "trays", status: "active", title: "清点育苗盘" });
    store.createFrame({ id: "trays-frame", key: "session:fixture", record_ids: rows.map(r => r.id), t_start_ms: midnight + 600 * min,
      t_end_ms: midnight + 611 * min, chars: 30, private: 0, status: "new" });
    store.assign("trays-frame", "trays", "rule", 1);
    expect(spans(drafts(store))).toEqual([span(600, 611, rows)]);
  } finally { ctx.cleanup(); }
});

test("断断续续用同一个会话一整天，到整点另起一段；补进更早的记录只影响第一段", () => {
  const ctx = setup();
  try {
    const tasks = Array.from({ length: 20 }, (_, i) => batch(`synthetic-all-day#${i}`, 540 + i * 12, 543 + i * 12, `完成第 ${i} 件互不相关的事。`));
    expect(ctx.db.ingest(tasks).accepted).toBe(20);
    const hours = [0, 5, 10, 15].map(i => span(540 + i * 12, 591 + i * 12, tasks.slice(i, i + 5)));
    expect(spans(drafts(new DistillStore(ctx.db)))).toEqual(hours);
    const late = batch("synthetic-all-day#early", 528, 531, "补传的一件事。");
    expect(ctx.db.ingest([late]).accepted).toBe(1);
    expect(spans(drafts(new DistillStore(ctx.db)))).toEqual([span(528, 591, [late, ...tasks.slice(0, 5)]), ...hours.slice(1)]);
  } finally { ctx.cleanup(); }
});

test("没回过的消息不当成用户在场：隔十几分钟一条也不接起来", () => {
  const ctx = setup();
  try {
    const unread = [0, 13, 26, 39].map(m => chat(600 + m, `第 ${m} 分钟的园区通知。`, 0));
    const work = batch("synthetic-seedbed#0", 700, 704, "核对苗床编号。");
    expect(ctx.db.ingest([...unread, work]).accepted).toBe(5);
    expect(reviewPlan(ctx.db, midnight, now).segments.map(s => s.records.map(r => r.id))).toEqual([[work.id]]);
  } finally { ctx.cleanup(); }
});

test("热闹的群后台一直开着，不占行也不混进同时在做的事；自己说过话或归到某件事时照常成段", () => {
  const ctx = setup();
  try {
    const group = (minute: number, body: string, fromMe: 0 | 1 = 0, name = "合成热闹群") => fixture({ source: "mac.wechat", t_start: at(minute), body,
      context: { app: "com.example.Chat", chat: name, extra: { from_me: fromMe, group: 1 } } });
    const chatter = [500, 505, 513, 526].map(m => group(m, `第 ${m} 分钟和苗圃无关的闲聊。`));
    const asked = [group(700, "东侧水阀谁在管？", 1), group(711, "我在管，下午去修。")];
    const work = batch("synthetic-seedbed#0", 755, 765, "核对苗床编号。"), later = group(760, "今天食堂换菜单了。");
    const matter = group(800, "西侧的育苗盘到货了。", 0, "合成苗圃群");
    expect(ctx.db.ingest([...chatter, ...asked, work, later, matter]).accepted).toBe(9);
    const store = new DistillStore(ctx.db);
    store.upsertThread({ id: "trays", status: "active", title: "清点育苗盘" });
    store.createFrame({ id: "trays-frame", key: "chat:fixture", record_ids: [matter.id], t_start_ms: Date.parse(matter.t_start),
      t_end_ms: Date.parse(matter.t_start), chars: matter.body.length, private: 0, status: "new" });
    store.assign("trays-frame", "trays", "rule", 1);
    expect(spans(drafts(store))).toEqual([span(698, 713, asked), span(755, 765, [work]), span(798, 802, [matter])]);
    const plan = reviewPlan(ctx.db, midnight, now);
    expect(plan.segments.find(s => s.records.some(r => r.id === work.id))?.evidence.map(e => e.role)).not.toContain("other");
    expect(plan.omittedRecordIds).toEqual(expect.arrayContaining([...chatter, later].map(r => r.id)));
  } finally { ctx.cleanup(); }
});

test("自动续跑之后的回复不算用户在场", () => {
  const ctx = setup();
  try {
    const reply = (ref: string, from: number, body: string) => fixture({
      source: "codex.session", source_ref: ref, kind: "span", t_start: at(from), t_end: at(from + 1), title: "合成会话", body });
    expect(ctx.db.ingest([batch("synthetic-resume#0", 600, 601, "把东侧苗床重新编号。"),
      reply("synthetic-resume#1", 606, "[我] Continue where you left off.\n\n[AI] 接着编号。"), reply("synthetic-resume#2", 619, "[AI] 编完了。"),
    ]).accepted).toBe(3);
    expect(drafts(new DistillStore(ctx.db)).map(d => d.active_seconds)).toEqual([60]);
  } finally { ctx.cleanup(); }
});

test("聊天早上回过话，下午只收到消息时仍不在 AI 会话旁另起一段", () => {
  const ctx = setup();
  try {
    const replied = [chat(480, "早上先把水阀关了。"), chat(481, "收到，已经关好。", 0)];
    const work = batch("synthetic-seedbed#0", 900, 920, "核对苗床编号。");
    const unread = [chat(905, "园区下午停水一小时。", 0), chat(906, "请提前接好备用水。", 0)];
    expect(ctx.db.ingest([...replied, work, ...unread]).accepted).toBe(5);
    expect(drafts(new DistillStore(ctx.db)).map(d => d.title)).toEqual(["苗圃群", "核对苗床编号。"]);
  } finally { ctx.cleanup(); }
});

test("自动续跑的话不出现在草稿标题和原话里，也不算用户在场（2026-12-04 用户反馈）", () => {
  const ctx = setup();
  try {
    const resume = "Continue where you left off. Your last turn was cut short by a synthetic restart.";
    const linked = "The user linked synthetic-box with full-access access. Pass environmentId synthetic-env to act there.";
    const stored = (ref: string, minute: number, body: string, title: string) => fixture({
      source: "claude_code.session", source_ref: ref, kind: "span", t_start: at(minute), t_end: at(minute + 3),
      title: `Claude Code · 合成苗圃 · ${title}`, body,
    });
    const mixed = stored("synthetic-mixed#0", 600, `[我] ${linked}\n\n[AI] 已连接。\n\n[我] 把东侧苗床重新编号。\n\n[AI] 已编号。`, linked.slice(0, 40));
    const automatic = [
      stored("synthetic-auto#0", 700, `[我] ${resume}\n\n[AI] 接着做完了。`, resume.slice(0, 40)),
      stored("synthetic-auto#1", 710, "[我] Background command completed (exit 0): synthetic-build\n\n[AI] 合成构建通过。", "Background command completed (exit 0): "),
    ];
    expect(ctx.db.ingest([mixed, ...automatic]).accepted).toBe(3);
    const result = drafts(new DistillStore(ctx.db));
    expect(result.map(d => [d.title, d.excerpt, d.record_ids])).toEqual([["把东侧苗床重新编号。", "", [mixed.id]]]);
    const segments = reviewPlan(ctx.db, midnight, now).segments;
    expect(segments.map(s => s.seconds)).toEqual([180, 0, 0]);
    expect(segments.flatMap(s => s.evidence).filter(e => e.role === "user").map(e => e.text)).toEqual(["把东侧苗床重新编号。"]);
  } finally { ctx.cleanup(); }
});

const typed = (ref: string, minute: number, inputs: string[], titled = inputs[0]!.slice(0, 40)) => fixture({
  source: "claude_code.session", source_ref: ref, kind: "span", t_start: at(minute), t_end: at(minute + 3),
  title: `Claude Code · 合成苗圃 · ${titled}`, body: inputs.map(text => `[我] ${text}\n\n[AI] 已处理。`).join("\n\n"),
});

test("草稿标题和原话里的引用标记只留名字，被截在半路的也一样（2026-12-04 用户反馈）", () => {
  const ctx = setup();
  try {
    const records = [
      typed("synthetic-refs#0", 600, [
        "[Thread: 温室布局讨论; ref=thread_00000000-synthetic] 按这个排苗床 [Image: shot.png; ref=image_synthetic]",
        "照着 [File: 苗床清单.md; ref=file_synthetic] 更新编号",
      ]),
      typed("synthetic-cut#0", 700, ["对照看看 [Thread: 示例标题;"]),
      typed("synthetic-attached#0", 750, ['接着排苗床 [Image: shot.png; ref=image_synthetic]\n\n<t3_context version="1">\n<context kind="image" id="image_synthetic">\nname: shot.png\n</context>\n</t3_context>\n\n[Attached image "shot.png" is saved at: /synthetic/shot.png]']),
      // 只是在正文里提到这个标签，后面的话要留下。
      typed("synthetic-mention#0", 770, ['日志里的 <t3_context version="1"> 是什么意思？']),
      // 标题和正文对不上时沿用标题，里面截在名字中间的标记同样处理。
      typed("synthetic-title#0", 800, ["核对东侧苗床的全部编号。"], "接着处理 [Thread: 示例标"),
    ];
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    expect(drafts(new DistillStore(ctx.db)).map(d => [d.title, d.excerpt])).toEqual([
      ["温室布局讨论 按这个排苗床", "照着 苗床清单.md 更新编号"],
      ["对照看看 示例标题…", ""],
      ["接着排苗床", ""],
      ['日志里的 <t3_context version="1"> 是什么意思？', ""],
      ["接着处理 示例标…", "核对东侧苗床的全部编号。"],
    ]);
    const material = JSON.stringify(reviewPlan(ctx.db, midnight, now).segments.map(s => s.evidence.map(e => e.text)));
    expect(material).not.toContain("ref=");
    expect(ctx.db.get(records[0]!.id)?.body).toContain("ref=thread_00000000-synthetic");
  } finally { ctx.cleanup(); }
});

test("草稿标题放不下时以省略号结尾，引用标记不占掉整个标题", () => {
  const ctx = setup();
  try {
    const long = "把东侧苗床按品种重新分区并给每个托盘补贴编号标签".repeat(3);
    const cut = (length: number) => `${Array.from(long).slice(0, length).join("")}…`;
    const marked = `[Thread: 温室布局讨论; ref=thread_${"0".repeat(32)}] 接着排苗床`;
    const records = [typed("synthetic-long#0", 600, [long]), typed("synthetic-marked#0", 700, [marked]),
      // 引用标记之后的原话很长时，从原文重取的标题也按长度截断。
      typed("synthetic-both#0", 800, [`[File: 清单.md; ref=file_synthetic] ${long}`])];
    expect(ctx.db.ingest(records).accepted).toBe(records.length);
    expect(drafts(new DistillStore(ctx.db)).map(d => d.title)).toEqual([
      cut(40), "温室布局讨论 接着排苗床", `清单.md ${cut(54)}`,
    ]);
  } finally { ctx.cleanup(); }
});

test("首条输入看不出在做什么时草稿用事项标题，没有可用事项保持原样", () => {
  const ctx = setup();
  try {
    const store = new DistillStore(ctx.db);
    const records = ["继续吧", "改一下", "继续吧", "改一下"].map((first, i) =>
      typed(`synthetic-short#${i}`, 600 + i * 60, [first, "把东侧苗床重新编号。"]));
    const clear = typed("synthetic-clear#0", 900, ["打印西侧苗床的育苗标签。"]);
    expect(ctx.db.ingest([...records, clear]).accepted).toBe(5);
    for (const [i, [record, title]] of ([[records[0]!, "东侧苗床编号"], [records[1]!, "育苗盘盘点"],
      [records[2]!, "正在重新整理"], [clear, "西侧标签"]] as const).entries()) {
      store.upsertThread({ id: `thread-${i}`, status: "active", title });
      store.createFrame({ id: `frame-${i}`, key: `synthetic:${i}`, record_ids: [record.id], t_start_ms: Date.parse(record.t_start),
        t_end_ms: Date.parse(record.t_end!), chars: record.body.length, private: 0, status: "new" });
      store.assign(`frame-${i}`, `thread-${i}`, "rule", 1);
    }
    expect(drafts(store).map(d => d.title)).toEqual([
      "东侧苗床编号", "育苗盘盘点", "继续吧", "改一下", "打印西侧苗床的育苗标签。",
    ]);
  } finally { ctx.cleanup(); }
});

test.each(["我", "对方"])("补到同一事项的会议有自己的原文，未回复的无关消息不混入任务（%s发言）", speaker => {
  const ctx = setup();
  try {
    const work = batch("synthetic-garden#0", 540, 624, "核对温室布局。");
    const stray = chat(565, "周末球场改在北门。", 0, "球友");
    const meeting = { ...heard(556, 602, speaker, "今天讨论温室的通风和灌溉，先核对水泵规格，再确定北侧的管线路径。西侧温室也要安排新的排水管和检修通道。"),
      context: { app: "com.synthetic.room" } };
    const store = new DistillStore(ctx.db);
    expect(ctx.db.ingest([work, stray]).accepted).toBe(2);
    const before = drafts(store).find(d => d.id === work.id);
    expect(ctx.db.ingest([meeting]).accepted).toBe(1);
    store.upsertThread({ id: "garden", status: "active", title: "温室布局" });
    store.createFrame({ id: "garden-frame", key: "session:fixture", record_ids: [work.id, meeting.id],
      t_start_ms: midnight + 540 * min, t_end_ms: midnight + 624 * min, chars: 50, private: 0, status: "new" });
    store.assign("garden-frame", "garden", "rule", 1);
    const after = drafts(store);
    expect(after.map(d => d.record_ids)).toEqual([[work.id], [meeting.id]]);
    expect(before?.record_ids).toEqual([work.id]);
    const segments = reviewPlan(ctx.db, midnight, now).segments;
    expect(segments.map(s => s.records.map(r => r.id))).toEqual([[work.id], [meeting.id]]);
    expect(segments.flatMap(s => s.evidence).some(e => e.text.includes("球场"))).toBe(false);
    expect(ctx.db.get(stray.id)).toBeTruthy();
  } finally { ctx.cleanup(); }
});
