import { afterEach, beforeEach, expect, test } from "bun:test";
import { updateGeneral } from "../src/general-settings.ts";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { AudioStore } from "../src/audio.ts";
import { conversationDetail, conversationsIn, groupConversations, groupSummaryLines, localSummaryInput, saveSummary, isNoise, meetsSummaryMinimum, parseTranscript, readableTurns, speakerNamer, summaryChunks, type Line } from "../src/conversations.ts";
import { createBackup, restoreBackup } from "../src/backup.ts";
import { HubDB } from "../src/db.ts";
import { readDayEvidence } from "../src/distill/day-evidence.ts";
import { groundedQuote } from "../src/distill/quotes.ts";
import { conversationStep, distillTick, type LLM, type LoopState } from "../src/distill/run.ts";
import { createLLM, type LLMRequest, type UsageRow } from "../src/llm/index.ts";
import { cachedContentRefusals, ModelCooldown } from "../src/distill/cooldown.ts";
import { DistillRequests } from "../src/distill/requests.ts";
import { DistillStore } from "../src/distill/store.ts";
import { checkConversationOutput, normalizeConversationLines } from "../src/distill/prompts/conversation-output.ts";
import type { ConversationOutput } from "../src/distill/prompts.ts";
import readingCases from "../../schema/fixtures/conversation-readable.json";
import inputCases from "../../schema/fixtures/conversation-summary-input.json";
import outputCases from "../../schema/fixtures/conversation-summary-output.json";
import limitCases from "../../schema/fixtures/conversation-summary-point-limits.json";
import { historySegments } from "../src/history.ts";
import { fixture, ingestMacCapture, setup } from "./helpers.ts";
import type { RecordV1 } from "../../packages/record/index.ts";

// 全部是合成的转写文字和假模型，不读用户录音、不调用真实模型。
let ctx: ReturnType<typeof setup>;
beforeEach(() => { ctx = setup(); updateGeneral(ctx.db, { language: "zh" }); });
afterEach(() => ctx.cleanup());

const MIN = 60_000;
const at = (hhmmss: string) => `2026-11-11T${hhmmss}+09:00`;
function talk(start: string, end: string, body: string, extra: Partial<RecordV1> = {}): RecordV1 {
  return fixture({ source: "mac.audio", source_ref: `c-${start}`, kind: "span", t_start: at(start), t_end: at(end), title: `对话 · ${start.slice(0, 5)}`, body, capture: { method: "asr" }, context: { app: null }, ...extra });
}
const long = (who: string, clock: string) => `[${clock}] ${who}：${"这一段在说样品准备和入库顺序的事情，内容足够长。".repeat(11)}`;

test("a legacy compact offset keeps an earlier private span in the same scene", () => {
  const first = talk("17:00:00", "17:45:00", "合成录音甲", {
    t_end: "2026-11-11T16:45:00+0800", sensitivity: "private",
  });
  const last = talk("17:50:00", "17:51:00", "合成录音乙");
  expect(ctx.db.ingest([first, last]).accepted).toBe(2);
  for (const { t_start } of [last, first]) {
    const time = Date.parse(t_start);
    expect(conversationsIn(ctx.db, time, time, "mac")).toMatchObject([
      { id: first.id, record_ids: [first.id, last.id], private: true },
    ]);
  }
});

test("a long scene has the same members from either end, including an earlier span across a quiet interval", () => {
  const { db } = ctx;
  const start = Date.parse(at("00:10:00"));
  const stamp = (minutes: number) => new Date(start + minutes * MIN).toISOString();
  const row = (begin: number, end: number, extra: Partial<RecordV1> = {}) =>
    talk("00:10:00", "00:11:00", "[00:10:00] 我：清点合成样品。", {
      source_ref: `test-${begin}`, t_start: stamp(begin), t_end: stamp(end), ...extra,
    });
  const group = [row(0, 305), row(315, 320), row(321, 490), row(500, 600), row(610, 612, { sensitivity: "private" })];
  const meeting = row(613, 630, { context: { app: "example.meeting" } });
  const unrelated = [row(-20, -11), meeting, row(631, 635), row(200, 201, { device: "mac-other" })];
  expect(db.ingest([...group, ...unrelated]).accepted).toBe(group.length + unrelated.length);
  for (const minutes of [0, 300, 310, 315, 480, 605, 611]) {
    const time = start + minutes * MIN;
    const groups = conversationsIn(db, time, time, "mac");
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ id: group[0]!.id, record_ids: group.map(r => r.id), private: true });
  }
  expect(conversationsIn(db, start + 614 * MIN, start + 614 * MIN, "mac")[0]?.record_ids).toEqual([meeting.id]);
});

// 用户报告：一场会议被静音切成五条记录，开会和会后聊天又混在一起。
test("一场对话按会议软件和间隔合并，开会和不开会的不连在一起", () => {
  const row = (id: string, s: string, e: string, app: string | null) => ({ id, start_ms: Date.parse(at(s)), end_ms: Date.parse(at(e)), app, private: false });
  const groups = groupConversations([
    row("a", "10:26:36", "10:34:43", null), row("b", "10:41:34", "11:10:28", null), row("c", "11:13:49", "11:17:50", null),
    row("d", "15:57:01", "15:59:43", "com.tencent.meeting"), row("e", "16:03:27", "16:45:11", "com.tencent.meeting"),
    row("f", "16:46:23", "17:17:24", null), row("g", "17:40:00", "17:41:00", null),
  ]);
  expect(groups.map(g => g.record_ids)).toEqual([["a", "b", "c"], ["d", "e"], ["f"], ["g"]]);
  expect(groups[0]!.end_ms).toBe(Date.parse(at("11:17:50")));
});

test("转写去掉语气词、假名碎片和两路录到的同一句，同一个人接着说的合成一段", () => {
  expect(["Yeah.", "The.", "うん。", "嗯嗯。", "あ。", "被から？", "好。", "对对"].every(text => isNoise(text))).toBe(true);
  expect(isNoise("React 组件")).toBe(false);
  expect(["能看到共享的画面吗？", "这批样品有17000件"].some(text => isNoise(text))).toBe(false);
  const lines = parseTranscript([
    "[16:03:31] 未知说话人：哎，你好。", "[16:03:31] 说话人 NR：哎，你好。", "[16:03:38] 说话人 NR：能看到共享的画面吗",
    "[16:03:41] 我：投影上的画面好像没有出来。", "[16:03:43] 未知说话人：Yeah.", "[16:03:45] 我：稍等一下", "[16:05:30] 我：好了",
    "[16:05:31] 我：现在能看到吧", "不是转写行",
  ].join("\n"), at("16:03:27"));
  expect(lines).toHaveLength(8);
  const turns = readableTurns(lines, l => l === "我" ? "我" : l === "说话人 NR" ? "对方 1" : "其他人");
  expect(turns.map(t => [t.speaker, t.text])).toEqual([
    ["其他人", "哎，你好。"], ["对方 1", "能看到共享的画面吗"], ["我", "投影上的画面好像没有出来。稍等一下"], ["我", "现在能看到吧"],
  ]);
});

test("跨过午夜的转写行算到第二天", () => {
  const lines = parseTranscript("[23:59:50] 我：快到十二点了\n[00:00:10] 我：过了十二点", "2026-11-10T23:59:40+09:00");
  expect(lines[1]!.at_ms - lines[0]!.at_ms).toBe(20_000);
});

test("手机录音使用记录偏移还原逐句时间，整理和引用都把“我”识别为用户", () => {
  const t_start = "2026-11-10T23:59:58.750+05:30";
  const body = "[23:59:59] 我：周五交第一版。\n[00:00:00] 小周：我来核对清单。";
  const record = talk("10:00:00", "10:00:05", body, {
    source: "android.audio", t_start, t_end: "2026-11-11T00:00:03+05:30",
  });
  const expected = ["2026-11-10T18:29:59Z", "2026-11-10T18:30:00Z"].map(Date.parse);
  expect(parseTranscript(body, t_start, record.source)).toEqual([
    { at_ms: expected[0], clock: "23:59:59", label: "我", text: "周五交第一版。" },
    { at_ms: expected[1], clock: "00:00:00", label: "小周", text: "我来核对清单。" },
  ]);
  const entries = readDayEvidence({ id: record.id, source: record.source, title: record.title, at: t_start },
    record, body, false, Date.parse(t_start), Date.parse(record.t_end!));
  expect(entries?.map(entry => [entry.role, Date.parse(entry.at), entry.text])).toEqual([
    ["user", expected[0], "周五交第一版。"], ["other", expected[1], "我来核对清单。"],
  ]);
  expect(groundedQuote(record, "周五交第一版。")).toBe(true);
  expect(groundedQuote(record, "我来核对清单。")).toBe(false);
});

test("旧手机录音按片段起点引用，保留话轮的续行", () => {
  const t_start = "2026-11-10T15:20:12.345Z";
  expect(parseTranscript("对方 1：先看清单。\n周五定稿。\n对方 2: 我来核对。", t_start, "android.audio")).toEqual([
    { at_ms: Date.parse(t_start), label: "对方 1", text: "先看清单。\n周五定稿。" },
    { at_ms: Date.parse(t_start), label: "对方 2", text: "我来核对。" },
  ]);
});

test("说话人按现在的状态叫：我写“我”，别人按出场顺序编号，声音删掉以后也一样", () => {
  const audio = new AudioStore(ctx.db);
  const v = (axis: number) => { const x = Array<number>(512).fill(0); x[axis] = 1; return x; };
  const ids = audio.embeddings({ device: "mac", conversation_ref: "r1", t_start: at("10:00:00"), t_end: at("10:10:00"),
    speakers: [0, 1, 2, 3].map(i => ({ local: `S${i}`, track: "mic", seconds: 120, centroid: v(i) })) }).speakers.map(s => s.speaker_id);
  const [a, b, c, d] = ids as [string, string, string, string];
  const [la, lb, lc, ld] = ids.map(id => audio.speaker(id)!.label) as [string, string, string, string];
  // 认出“我”以后别人的声音删掉（2026-12-06 用户决定），转写里写的编号照样显示成“对方 N”。
  audio.resolve(a, "me");
  expect(audio.speaker(b)).toBeUndefined();
  const name = speakerNamer(ctx.db)();
  expect([la, lb, ld, lc, "我", "未知说话人", "刘小河"].map(l => name(l))).toEqual(["我", "对方 1", "对方 2", "对方 3", "我", "其他人", "刘小河"]);
  expect(speakerNamer(ctx.db)()(lc)).toBe("对方 1");
  // 采集端另存的每句说话人删掉以后，同一个 id 在这段里仍是同一个对方。
  const again = speakerNamer(ctx.db)();
  expect([again("说话人 Z", c), again("说话人 Z", d), again("说话人 Z", c), again(la, a)]).toEqual(["对方 1", "对方 2", "对方 1", "我"]);
  // 采集端认不出是谁的短句只写“对方”，这里也不编号，也不占后面的号。
  const plain = speakerNamer(ctx.db)();
  expect([plain("对方", c), plain("对方"), plain("说话人 Z", d)]).toEqual(["对方", "对方", "对方 1"]);
});

function fakeLLM(out: ConversationOutput | null = { title: "线上评审复盘", summary: "我和同事复盘了刚结束的评审。", points: [{ text: "等对方反馈", lines: [] }] }) {
  const calls: LLMRequest[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) { calls.push(req); return out ? { ok: true as const, data: out as T, ms: 1 } : { ok: false as const, error: "模型不可用", ms: 1 }; } };
  return { llm, calls };
}

test("对话结束 10 分钟后才写总结；太短、私密的不写；写完列表用总结标题", async () => {
  ingestMacCapture(ctx.db, [
    talk("10:00:00", "10:20:00", [long("我", "10:00:05"), long("说话人 A", "10:01:00")].join("\n")),
    talk("10:25:00", "10:30:00", long("我", "10:25:05")),
    talk("12:00:00", "12:01:00", "[12:00:05] 我：喂"),
    talk("13:00:00", "13:20:00", long("我", "13:00:05"), { sensitivity: "private" }),
  ]);
  const { llm, calls } = fakeLLM();
  // 10:35 时上一场才结束 5 分钟，可能还会接上。
  expect((await conversationStep({ db: ctx.db, llm }, Date.parse(at("10:35:00")))).calls).toBe(0);
  const now = Date.parse(at("15:00:00"));
  expect(await conversationStep({ db: ctx.db, llm }, now)).toEqual({ calls: 1, done: 1, pending: 0 });
  expect(calls[0]!.prompt).toContain("对方 1②");
  expect(calls[0]!.prompt).not.toContain("说话人 A");
  expect(calls.some(c => c.prompt.includes("13:00"))).toBe(false);
  const first = ctx.db.db.prepare("SELECT id FROM records WHERE t_start=?").get(at("10:00:00")) as { id: string };
  const detail = conversationDetail(ctx.db, first.id, now);
  expect(detail).toMatchObject({ id: first.id, state: "ready", title: "线上评审复盘", points: ["等对方反馈"] });
  expect(detail.record_ids).toHaveLength(2);
  expect(detail.records.map(r => r.body.slice(0, 12))).toEqual([long("我", "10:00:05").slice(0, 12), long("我", "10:25:05").slice(0, 12)]);
  const short = ctx.db.db.prepare("SELECT id FROM records WHERE t_start=?").get(at("12:00:00")) as { id: string };
  expect(conversationDetail(ctx.db, short.id, now).state).toBe("short");
  const priv = ctx.db.db.prepare("SELECT id FROM records WHERE t_start=?").get(at("13:00:00")) as { id: string };
  expect(conversationDetail(ctx.db, priv.id, now).state).toBe("private");
  const list = historySegments(ctx.db, new URLSearchParams({ from: at("00:00:00"), to: at("23:59:00") })).conversations;
  expect(list.map(c => c.title)).toEqual(["线上评审复盘", null, null]);
  // 已有总结的不再调用。
  expect((await conversationStep({ db: ctx.db, llm }, now)).calls).toBe(0);
});

// 回归（2026-11-23 用户反馈）：手机录音结束后要等到下一个 15 分钟常规轮次才写总结，太久。
test("对话一满 10 分钟就在两轮之间写总结，不等下一个常规轮次；同一个结束点只写一次", async () => {
  new DistillStore(ctx.db).setState("first_distill_model_success", true);
  ingestMacCapture(ctx.db, [talk("10:00:00", "10:20:00", [long("我", "10:00:05"), long("说话人 A", "10:01:00")].join("\n"))]);
  const { llm, calls } = fakeLLM();
  const lines: string[] = [];
  const state: LoopState = { lastRound: Date.parse(at("10:25:00")), enabledDefault: 0 };
  const tick = (clock: string) => distillTick({ db: ctx.db, llm, log: line => lines.push(line) }, state, Date.parse(at(clock)));
  expect(await tick("10:28:00")).toBe("idle");
  expect(calls).toHaveLength(0);
  expect(await tick("10:31:00")).toBe("round");
  expect(calls.map(c => c.task)).toEqual(["conversation_summary"]);
  const first = ctx.db.db.prepare("SELECT id FROM records WHERE t_start=?").get(at("10:00:00")) as { id: string };
  expect(conversationDetail(ctx.db, first.id, Date.parse(at("10:31:00"))).title).toBe("线上评审复盘");
  expect(await tick("10:33:00")).toBe("idle");
  expect(calls).toHaveLength(1);
  expect(lines.some(line => line.includes('"conversations"'))).toBe(true);
});

test("单场总结只处理最近七天，每轮先写最新四场", async () => {
  ingestMacCapture(ctx.db, [3, 4, 5, 6, 7, 8].map(day => {
    const date = `2026-11-0${day}`;
    const body = `[14:58:05] 我：${"展柜安装后先检查灯具，再确认展品摆放位置。".repeat(12)}展柜第${day}组。`;
    return talk("14:58:00", "15:00:00", body, {
      source_ref: `display-case-${day}`, t_start: `${date}T14:58:00+09:00`, t_end: `${date}T15:00:00+09:00`,
    });
  }));
  const { llm, calls } = fakeLLM();
  const now = Date.parse(at("15:00:00"));
  expect(await conversationStep({ db: ctx.db, llm }, now)).toEqual({ calls: 4, done: 4, pending: 1 });
  expect(await conversationStep({ db: ctx.db, llm }, now)).toEqual({ calls: 1, done: 1, pending: 0 });
  expect(calls.map(c => c.prompt.match(/展柜第(\d)组。/)?.[1])).toEqual(["8", "7", "6", "5", "4"]);
});

test("删掉其中一条记录时总结一起删，下一轮按剩下的重写；模型失败不写", async () => {
  ingestMacCapture(ctx.db, [talk("10:00:00", "10:20:00", long("我", "10:00:05")), talk("10:25:00", "10:40:00", long("我", "10:25:05"))]);
  const now = Date.parse(at("15:00:00"));
  await conversationStep({ db: ctx.db, llm: fakeLLM().llm }, now);
  const second = ctx.db.db.prepare("SELECT id FROM records WHERE t_start=?").get(at("10:25:00")) as { id: string };
  expect(ctx.db.delete(second.id)).toBe(true);
  expect(ctx.db.db.prepare("SELECT COUNT(*) n FROM conversation_summaries").get()).toEqual({ n: 0 });
  const failing = fakeLLM(null);
  expect(await conversationStep({ db: ctx.db, llm: failing.llm }, now)).toEqual({ calls: 1, done: 0, pending: 1 });
  expect(failing.calls[0]!.prompt).not.toContain("10:25");
});

test("切块保留完整话轮，超出四块时均匀取块并标记省略", () => {
  const inputTurns = (texts: string[], label = "") => texts.map((text, line_index) => ({ label, lines: [{ text,
    source: { record_id: "fixture", revision_id: "fixture", line_index } }] }));
  const turns = inputTurns(Array.from({ length: 9 }, (_, i) => `话轮${i}。` + "😀".repeat(8)));
  const input = summaryChunks(turns, 18);
  expect(input).toMatchObject({
    total: 9, omitted: true,
    chunks: [0, 2, 5, 8].map(i => ({ index: i + 1, text: `#0${"⓪①②③④⑤⑥⑦⑧⑨"[i + 1]}${turns[i]!.lines[0]!.text}` })),
  });
  expect(input.chunks.flatMap(chunk => [...chunk.sources.values()])).toEqual([0, 2, 5, 8].map(i => turns[i]!.lines[0]!.source));
  const split = summaryChunks(inputTurns(["先看展柜。".repeat(5)], "10:05我"), 20);
  expect(split.chunks.map(chunk => chunk.text)).toEqual([
    "10:05我#0①先看展柜。先看展柜。", "10:05我#0②先看展柜。先看展柜。", "10:05我#0③先看展柜。",
  ]);
  expect(split.chunks.flatMap(chunk => [...chunk.sources.values()].map(source => source.line_index))).toEqual([0, 0, 0]);
});

test("共用要点上限样例按整场正文的语音单位计算", () => {
  for (const { parts, units, pointLimit } of limitCases.boundaries) {
    const lines = parts.map(({ text, repeat }, line_index) => ({
      text: text.repeat(repeat), source: { record_id: "fixture", revision_id: "fixture", line_index },
    }));
    expect(summaryChunks([{ label: "10:05虚构说话人", lines }]).pointLimit, String(units)).toBe(pointLimit);
  }
});

test("要点原话准确回到合并、去重前的记录行，错号或缺号不移除要点", async () => {
  const first = talk("10:00:00", "10:00:20",
    `${long("我", "10:00:05")}${"逐项核对样品。".repeat(400)}\n[10:00:19] 我：核对接线图。\n[10:00:19] 我：原样带回标签。`);
  const second = talk("10:00:20", "10:00:42", "[10:00:20] 我：核对接线图。\n[10:00:32] 我：周六带展示底座。");
  ingestMacCapture(ctx.db, [first, second]);
  const { llm, calls } = fakeLLM({
    title: "展柜盘点安排", summary: "商量了盘点工作。",
    points: [
      { text: "检查图纸并带展示底座", lines: [2, 999, 4] },
      { text: "标签照旧", lines: [3] },
      { text: "核对尺寸", lines: [999, -1] },
      { text: "安排车辆" },
    ],
  });
  const now = Date.parse(at("11:00:00"));
  expect(await conversationStep({ db: ctx.db, llm }, now)).toEqual({ calls: 1, done: 1, pending: 0 });
  expect(calls[0]!.prompt.match(/核对接线图。/g)).toHaveLength(1);
  const detail = conversationDetail(ctx.db, first.id);
  expect(detail.turns).toHaveLength(2);
  expect(detail.turns[1]!.text).toBe("核对接线图。原样带回标签。周六带展示底座。");
  expect(detail.points).toEqual(["检查图纸并带展示底座", "标签照旧", "核对尺寸", "安排车辆"]);
  const link = (id: string, line_index: number) => ({ record_id: id, revision_id: id, line_index });
  const sources = [[link(first.id, 1), link(second.id, 1)], [link(first.id, 2)], [], []];
  expect(detail.point_sources).toEqual(sources);
  const stored = ctx.db.db.prepare("SELECT point_sources FROM conversation_point_sources WHERE summary_id=?").get(first.id) as { point_sources: string };
  expect(JSON.parse(stored.point_sources)).toEqual(sources);
  expect(detail.point_sources!.flat().map(source => detail.records.find(
    record => record.id === source.record_id && record.revision_id === source.revision_id,
  )?.body.split("\n")[source.line_index])).toEqual([
    "[10:00:19] 我：核对接线图。", "[10:00:32] 我：周六带展示底座。", "[10:00:19] 我：原样带回标签。",
  ]);
  // Cleanup must not rely on foreign-key enforcement: a leftover row would block the next summary with this id.
  ctx.db.db.pragma("foreign_keys = OFF");
  expect(ctx.db.delete(second.id)).toBe(true);
  ctx.db.db.pragma("foreign_keys = ON");
  expect(conversationDetail(ctx.db, first.id)).not.toHaveProperty("point_sources");
  expect(ctx.db.db.prepare("SELECT id FROM conversation_summaries").all()).toEqual([]);
  expect(ctx.db.db.prepare("SELECT summary_id FROM conversation_point_sources").all()).toEqual([]);
});

test("发布版后台可以用六列写总结，覆盖时撤下原话依据，加密备份保留依据", () => {
  const key = "c3".repeat(32);
  ctx.db.close();
  rmSync(ctx.file);
  ctx.db = new HubDB(ctx.file, key);
  const record = talk("10:00:00", "10:01:00", long("我", "10:00:05"));
  ctx.db.ingest([record]);
  const now = Date.parse(at("11:00:00"));
  const group = conversationsIn(ctx.db, now - 3600_000, now)[0]!;
  // Exact SQL used by mac-v0.14.1 for both new and existing conversations.
  const writeOld = ctx.db.db.prepare(`INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET record_ids=excluded.record_ids,title=excluded.title,summary=excluded.summary,
      points=excluded.points,created_at=excluded.created_at`);
  const args = [record.id, JSON.stringify([record.id]), "展柜安排", "已经定好顺序。", '["准备样品"]', at("11:00:00")];
  writeOld.run(...args);
  expect(conversationDetail(ctx.db, record.id, now)).toMatchObject({ points: ["准备样品"] });
  expect(conversationDetail(ctx.db, record.id, now)).not.toHaveProperty("point_sources");

  const point_sources = [[{ record_id: record.id, revision_id: record.id, line_index: 0 }]];
  expect(saveSummary(ctx.db, group, { title: "展柜盘点", summary: "定了顺序。", points: ["准备底座"], point_sources })).toBe(true);
  const bundle = join(ctx.dir, "capture-backup"), target = join(ctx.dir, "restored");
  createBackup(ctx.dir, bundle, key);
  restoreBackup(bundle, target, key);
  const restored = new HubDB(join(target, "history.db"), key);
  try {
    expect(conversationDetail(restored, record.id, now)).toMatchObject({ points: ["准备底座"], point_sources });
  } finally {
    restored.close();
  }

  writeOld.run(...args);
  expect(conversationDetail(ctx.db, record.id, now)).toMatchObject({ points: ["准备样品"] });
  expect(conversationDetail(ctx.db, record.id, now)).not.toHaveProperty("point_sources");
  expect(ctx.db.db.prepare("SELECT summary_id FROM conversation_point_sources").all()).toEqual([]);
});

test("覆盖写入或残留的依据不会挂到新总结上，也不挡下一次保存", () => {
  const record = talk("10:00:00", "10:00:30", "[10:00:01] 我：准备底座。");
  ctx.db.ingest([record]);
  const now = Date.parse(at("11:00:00"));
  const group = conversationsIn(ctx.db, now - 3600_000, now)[0]!;
  const point_sources = [[{ record_id: record.id, revision_id: record.id, line_index: 0 }]];
  const summary = { title: "展柜盘点", summary: "定了顺序。", points: ["准备底座"], point_sources };
  const sides = () => ctx.db.db.prepare("SELECT summary_id FROM conversation_point_sources").all();

  // INSERT OR REPLACE deletes and re-inserts without firing UPDATE or DELETE triggers by default.
  expect(saveSummary(ctx.db, group, summary)).toBe(true);
  ctx.db.db.prepare("INSERT OR REPLACE INTO conversation_summaries VALUES(?,?,?,?,?,?)")
    .run(record.id, JSON.stringify([record.id]), "展柜安排", "已经定好顺序。", '["准备样品"]', at("11:00:00"));
  expect(sides()).toEqual([]);
  expect(conversationDetail(ctx.db, record.id, now)).not.toHaveProperty("point_sources");

  // A side row left without its summary (deleted while no trigger existed) must not block the next save.
  ctx.db.db.pragma("foreign_keys = OFF");
  ctx.db.db.prepare("DELETE FROM conversation_summaries WHERE id=?").run(record.id);
  ctx.db.db.prepare("INSERT INTO conversation_point_sources(summary_id,point_sources) VALUES(?,?)").run(record.id, "[]");
  ctx.db.db.pragma("foreign_keys = ON");
  expect(saveSummary(ctx.db, group, summary)).toBe(true);
  expect(conversationDetail(ctx.db, record.id, now)).toMatchObject({ points: ["准备底座"], point_sources });
});

test("冻结的旧库仍可读历史总结，整库备份不能把采集凭据带到其他安装", () => {
  const key = "c3".repeat(32);
  ctx.db.close();
  rmSync(ctx.file);
  ctx.db = new HubDB(ctx.file, key);
  const record = talk("10:00:00", "10:01:00", long("我", "10:00:05"));
  expect(ingestMacCapture(ctx.db, [record]).accepted).toBe(1);
  const now = Date.parse(at("11:00:00"));
  const group = conversationsIn(ctx.db, now - 3600_000, now)[0]!;
  expect(localSummaryInput(ctx.db, group)).toEqual({ [record.id]: record.id });
  ctx.db.db.exec(`DROP TRIGGER conversation_versions_clear_on_update;
    DROP TRIGGER conversation_versions_clear_on_insert; DROP TABLE conversation_versions`);
  const summary = { title: "展柜盘点", summary: "核对了展柜。", points: [] };
  ctx.db.db.prepare("INSERT INTO conversation_summaries VALUES(?,?,?,?,?,?)").run(
    group.id, JSON.stringify(group.record_ids), summary.title, summary.summary, JSON.stringify(summary.points), at("11:00:00"));
  const frozen = new HubDB(ctx.file, key, { frozen: true });
  try {
    expect(conversationDetail(frozen, record.id, now)).toMatchObject(summary);
  } finally { frozen.close(); }

  const bundle = join(ctx.dir, "portable-bundle"), target = join(ctx.dir, "portable-restore");
  createBackup(ctx.dir, bundle, key);
  restoreBackup(bundle, target, key);
  const restored = new HubDB(join(target, "history.db"), key);
  try {
    expect(conversationDetail(restored, record.id, now)).toMatchObject(summary);
    expect(localSummaryInput(restored, group)).toBeNull();
  } finally { restored.close(); }
});

test("开发库已有额外列时，新代码正常读写和更新依据", async () => {
  const record = talk("10:00:00", "10:01:00", long("我", "10:00:05"));
  ctx.db.ingest([record]);
  ctx.db.db.exec("ALTER TABLE conversation_summaries ADD COLUMN point_sources TEXT");
  ctx.db.db.prepare("INSERT INTO conversation_summaries(id,record_ids,title,summary,points,created_at) VALUES(?,?,?,?,?,?)")
    .run(record.id, JSON.stringify([record.id]), "展柜安排", "已经定好顺序。", '["准备样品"]', at("11:00:00"));
  ctx.db.close();
  ctx.db = new HubDB(ctx.file, ctx.config.dbKey);
  const now = Date.parse(at("11:00:00"));
  const old = conversationDetail(ctx.db, record.id, now);
  expect(old.points).toEqual(["准备样品"]);
  expect(old).not.toHaveProperty("point_sources");
  expect((await conversationStep({ db: ctx.db, llm: fakeLLM().llm }, now)).calls).toBe(0);

  const correction = fixture({ source: "manual.correction", corrects: record.id,
    t_start: at("11:05:00"), body: "[10:00:06] 我：更正为先盘点，再入库。" });
  expect(ctx.db.ingest([correction])).toMatchObject({ accepted: 1 });
  const group = conversationsIn(ctx.db, now - 3600_000, now)[0]!;
  const point = { record_id: record.id, line_index: 0 };
  // Simulate a phone replay that arrives after the hub already has a correction.
  expect(saveSummary(ctx.db, group, { title: old.title!, summary: old.summary!, points: old.points,
    point_sources: [[{ ...point, revision_id: record.id }]] })).toBe(true);
  expect(conversationDetail(ctx.db, record.id)).toMatchObject({ points: old.points, point_sources: [[]] });
  expect(saveSummary(ctx.db, group, { title: old.title!, summary: old.summary!, points: old.points,
    point_sources: [[{ ...point, revision_id: correction.id }]] })).toBe(true);
  expect(conversationDetail(ctx.db, record.id)).toMatchObject({
    points: old.points, point_sources: [[{ ...point, revision_id: correction.id }]],
    records: [{ id: record.id, revision_id: correction.id, body: correction.body }],
  });
  expect(saveSummary(ctx.db, group, { title: old.title!, summary: old.summary!, points: old.points })).toBe(true);
  expect(conversationDetail(ctx.db, record.id)).not.toHaveProperty("point_sources");
});

test("长对话保留中段决定，按时间顺序交给收敛请求处理尾部改口", async () => {
  const opening = "先提议使用蓝色标记。" + "先核对展柜。".repeat(1740);
  const middle = "决定周六盘点。" + "逐项核对照明。".repeat(1700);
  const ending = "更正：最终改为红色标记。" + "检查备品位置。".repeat(1770);
  const record = talk("10:00:00", "10:20:00",
    `[10:00:05] 我：${opening}\n[10:07:05] 对方 1：${middle}\n[10:15:05] 我：${ending}`);
  ingestMacCapture(ctx.db, [record]);
  const outputs = ["提议蓝色标记。决定周六盘点。", "更正为红色标记。", "最终采用红色标记。周六盘点。"];
  const prompts: string[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    prompts.push(req.prompt);
    const points = [
      [{ text: "周六盘点", lines: [2, 3] }],
      [{ text: "采用红色标记", lines: [3, 1] }],
      [{ text: "改红色后周六盘点", lines: [3, 1, 2] }],
    ][prompts.length - 1];
    return { ok: true, ms: 0, data: { title: "展柜盘点安排", summary: outputs[prompts.length - 1], points } as T };
  } };
  const now = Date.parse(at("11:00:00"));
  expect(await conversationStep({ db: ctx.db, llm }, now)).toEqual({ calls: 3, done: 1, pending: 0 });
  expect(prompts[0]).toContain(opening);
  expect(prompts[0]).toContain(middle);
  expect(prompts[1]).toContain(ending);
  expect(prompts[2]).toContain("以后面的更正为准");
  expect(prompts.every(prompt => prompt.includes("这场对话最多写 6 条要点"))).toBe(true);
  expect(prompts[2]!.indexOf(outputs[0]!)).toBeLessThan(prompts[2]!.indexOf(outputs[1]!));
  expect(prompts[0]!.match(/[#0⓪①②③④⑤⑥⑦⑧⑨]+(?=先提议|决定周六)/g)).toEqual(["#0①", "②"]);
  expect(prompts[1]!.match(/#0③(?=更正)/g)).toEqual(["#0③"]);
  expect(prompts[2]).toContain('"lines":[2]');
  expect(prompts[2]).toContain('"lines":[3]');
  expect(conversationDetail(ctx.db, record.id, now)).toMatchObject({
    summary: outputs[2], points: ["改红色后周六盘点"],
    point_sources: [[2, 1].map(line_index => ({ record_id: record.id, revision_id: record.id, line_index }))],
  });
});

for (const sample of readingCases) {
  test(`共用可读对话样例：${sample.name}`, () => {
    const ids = new Map<string, string>();
    for (const entry of sample.records) {
      const root = talk("10:00:00", "10:00:30", entry.original_body ?? entry.body, {
        source: "android.audio", source_ref: entry.id, t_start: entry.t_start, t_end: entry.t_end,
      });
      ids.set(entry.id, root.id);
      expect(ctx.db.ingest([root]).accepted).toBe(1);
      const version = entry.original_body ? fixture({
        source: "manual.correction", corrects: root.id, t_start: at("10:05:00"), body: entry.body,
      }) : root;
      if (version !== root) expect(ctx.db.ingest([version]).accepted).toBe(1);
      ids.set(entry.revision_id, version.id);
    }
    const rootId = ids.get(sample.records[0]!.id)!;
    const detail = conversationDetail(ctx.db, rootId);
    expect(detail.turns).toEqual(sample.turns.map(turn => ({
      ...turn, sources: turn.sources.map(source => ({
        ...source, record_id: ids.get(source.record_id)!, revision_id: ids.get(source.revision_id)!,
      })),
    })));
    expect(detail.records.map(record => record.body)).toEqual(sample.records.map(record => record.body));
  });
}

for (const sample of inputCases) {
  test(`共用转写依据样例：${sample.name}`, () => {
    const records = new Map<string, RecordV1>();
    for (const entry of sample.records) {
      const start = entry.start;
      const end = start === "10:00:00" ? "10:00:30" : "10:01:00";
      const root = talk(start, end, entry.body, { source: "android.audio" });
      records.set(entry.key, root);
      expect(ctx.db.ingest([root]).accepted).toBe(1);
      if ("correction" in entry) {
        const correction = fixture({ source: "manual.correction", corrects: root.id, t_start: at("10:05:00"), body: entry.correction });
        records.set(`${entry.key}-v2`, correction);
        expect(ctx.db.ingest([correction]).accepted).toBe(1);
      }
    }
    const digits = "⓪①②③④⑤⑥⑦⑧⑨";
    const now = Date.parse(at("11:00:00"));
    const group = conversationsIn(ctx.db, now - 3600_000, now)[0]!;
    const turns: Parameters<typeof summaryChunks>[0] = [];
    for (const line of groupSummaryLines(ctx.db, group, speakerNamer(ctx.db)())) {
      if (line.startsTurn) turns.push({ label: line.speaker, lines: [] });
      turns.at(-1)!.lines.push({ text: line.text, source: line.source });
    }
    const chunk = summaryChunks(turns).chunks[0]!;
    const sources = sample.hub.map(item => chunk.sources.get(item.number)!);
    expect(saveSummary(ctx.db, group, { title: "展柜盘点", summary: "核对了展柜。",
      points: ["合成要点 1", "合成要点 2"], point_sources: [sources.slice(0, 2), sources.slice(2)] })).toBe(true);
    const transcript = chunk.text;
    const markers = [...transcript.matchAll(/(?:#(\d+))?([⓪①②③④⑤⑥⑦⑧⑨])/gu)];
    expect(markers).toHaveLength(sample.hub.length);
    let prefix = 0;
    const detail = conversationDetail(ctx.db, records.get(sample.records[0]!.key)!.id, now);
    for (const [index, item] of sample.hub.entries()) {
      const marker = markers[index]!;
      if (marker[1] !== undefined) prefix = Number(marker[1]);
      expect(prefix * 10 + digits.indexOf(marker[2]!)).toBe(item.number);
      expect(transcript.slice(marker.index + marker[0].length).startsWith(item.text)).toBe(true);
      const record_id = records.get(item.record)!.id;
      const revision_id = records.get(item.revision)!.id;
      expect(detail.point_sources?.flat()[index]).toEqual({ record_id, revision_id, line_index: item.line_index });
      const raw = detail.records.find(row => row.id === record_id && row.revision_id === revision_id);
      expect(raw?.body.split("\n")[item.line_index]).toContain(item.text);
    }
  });
}

for (const sample of outputCases) {
  test(`共用摘要样例：${sample.name}`, () => {
    const value = normalizeConversationLines(sample.input, new Set(sample.transcriptLines ?? [])) as ConversationOutput;
    const result = checkConversationOutput(value, sample.lang as "zh" | "en");
    expect(result).toEqual({ output: sample.output, problem: sample.problem });
  });
}

test("模型返回旧格式字符串要点时保留文字且不重试", async () => {
  const record = talk("10:00:00", "10:20:00", long("我", "10:00:05"));
  ingestMacCapture(ctx.db, [record]);
  let calls = 0;
  const restore = mockSummaryHttp(() => {
    calls++;
    return summaryReply(JSON.stringify({ title: "展柜盘点", summary: "定了盘点。", points: ["带图纸"] }));
  });
  try {
    const now = Date.parse(at("11:00:00"));
    expect(await conversationStep({ db: ctx.db, llm: realSummaryAdapter() }, now)).toMatchObject({ calls: 1, done: 1 });
    expect(calls).toBe(1);
    expect(conversationDetail(ctx.db, record.id, now)).toMatchObject({ points: ["带图纸"], point_sources: [[]] });
  } finally {
    restore();
  }
});

function mockSummaryHttp(reply: (prompt: string) => Response) {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async (_: string | URL | Request, init?: RequestInit) =>
    reply(JSON.parse(String(init?.body)).messages[1].content), { preconnect: previousFetch.preconnect });
  return () => { globalThis.fetch = previousFetch; };
}

function summaryReply(content: string, finish_reason = "stop") {
  return Response.json({ choices: [{ finish_reason, message: { content } }] });
}

function realSummaryAdapter(configuredModel = () => "synthetic-model", recordUsage: (row: UsageRow) => void = () => {}) {
  return createLLM({ dataDir: ctx.dir, configs: async () => {
    const model = { provider: "openai-compatible", model: configuredModel(), base_url: "http://127.0.0.1:48613/v1" } as const;
    return { minute: model, hour: model, day: model };
  }, recordUsage });
}

test("要点超过本场上限时直接截掉末尾要点和依据", async () => {
  const { utterances, reply, kept, pointLimit } = limitCases.overflow;
  const record = talk("10:00:00", "10:20:00", utterances.map(({ text, repeat }, index) =>
    `[10:00:0${index + 1}] 我：${text.repeat(repeat)}`).join("\n"));
  expect(ingestMacCapture(ctx.db, [record]).accepted).toBe(1);
  const prompts: string[] = [];
  const restore = mockSummaryHttp(prompt => {
    prompts.push(prompt);
    return summaryReply(JSON.stringify(reply));
  });
  try {
    const now = Date.parse(at("11:00:00"));
    expect(await conversationStep({ db: ctx.db, llm: realSummaryAdapter() }, now)).toMatchObject({ done: 1 });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(`这场对话最多写 ${pointLimit} 条要点`);
    expect(conversationDetail(ctx.db, record.id, now)).toMatchObject({
      points: kept.map(point => point.text),
      point_sources: kept.map(point => point.lines.map(number => ({
        record_id: record.id, revision_id: record.id, line_index: number - 1,
      }))),
    });
  } finally { restore(); }
});

test("五句摘要带句数重试一次，仍超长则保存第二次的前四句", async () => {
  const record = talk("10:00:00", "10:20:00", long("我", "10:00:05"));
  ingestMacCapture(ctx.db, [record]);
  const calls: string[] = [];
  const restore = mockSummaryHttp(prompt => {
    calls.push(prompt);
    const summary = calls.length === 1 ? "确认颜色。核对图纸。安排盘点。讨论备件。周五复查。"
      : "确认尺寸。完成试装。选定红色。周六盘点。周五复查。";
    return summaryReply(JSON.stringify({ title: "展柜盘点", summary, points: [{ text: "选定红色。" }, { text: "带图纸" }, { text: " 带图纸 " }] }));
  });
  try {
    const llm = realSummaryAdapter();
    const now = Date.parse(at("11:00:00"));
    expect(await conversationStep({ db: ctx.db, llm }, now)).toMatchObject({ done: 1 });
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("摘要有 5 句，最多 4 句");
    expect(conversationDetail(ctx.db, record.id, now)).toMatchObject({
      summary: "确认尺寸。完成试装。选定红色。周六盘点。", points: ["带图纸"],
    });
  } finally { restore(); }
});

const validSummary = JSON.stringify({ title: "展柜盘点", summary: "定了盘点时间。", points: [] });
const readyTime = Date.parse(at("15:30:00"));

function waitingConversations(count: number, first = 1) {
  const records = Array.from({ length: count }, (_, i) => {
    const number = first + i;
    const start = `${8 + number}:00:00`.padStart(8, "0");
    return talk(start, start, long("我", start) + `展柜第${number}组。`);
  });
  ingestMacCapture(ctx.db, records);
  return records;
}

test("最新场两次无效 JSON 后继续下一场，退避到期或换模型后再试", async () => {
  const [older, latest] = waitingConversations(2);
  let now = readyTime, model = "synthetic-initial", newestCalls = 0;
  const adapter = realSummaryAdapter(() => model);
  const run = () => conversationStep({ db: ctx.db, llm: adapter }, now);
  const requests: string[] = [];
  const restore = mockSummaryHttp(prompt => {
    requests.push(prompt);
    if (prompt.includes("展柜第2组") && model === "synthetic-initial") {
      newestCalls++;
      return summaryReply("{not-valid");
    }
    return summaryReply(validSummary);
  });
  try {
    expect(await run()).toEqual({ calls: 2, done: 1, pending: 1 });
    expect(requests).toHaveLength(3);
    expect(requests[1]).toContain("不是有效的 JSON");
    expect(conversationDetail(ctx.db, older!.id, now).title).toBe("展柜盘点");
    expect(conversationDetail(ctx.db, latest!.id, now).state).toBe("waiting");
    now += 59 * MIN;
    expect((await run()).calls).toBe(0);
    now += MIN;
    expect((await run()).calls).toBe(1);
    expect(newestCalls).toBe(4);
    now += 6 * 60 * MIN - 1;
    expect((await run()).calls).toBe(0);
    now++;
    expect((await run()).calls).toBe(1);
    now += 23 * 60 * MIN;
    expect((await run()).calls).toBe(0);
    model = "synthetic-replacement";
    expect((await run()).done).toBe(1);
  } finally { restore(); }
});

test("最近四场已被内容审核拒绝，第五场仍能在同轮处理", async () => {
  const records = waitingConversations(5);
  const rejected: LLMRequest[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    if (req.prompt.includes("展柜第1组")) return { ok: true, data: JSON.parse(validSummary) as T, ms: 0 };
    rejected.push(req);
    return { ok: false, error: "content_refused", ms: 0 };
  } };
  const store = new DistillStore(ctx.db);
  const run = () => conversationStep({ db: ctx.db, llm }, readyTime);
  expect(await run()).toEqual({ calls: 4, done: 0, pending: 5 });
  expect(rejected.every(cachedContentRefusals(store, readyTime))).toBe(true);
  expect(await run()).toEqual({ calls: 1, done: 1, pending: 4 });
  expect(rejected).toHaveLength(4);
  expect(conversationDetail(ctx.db, records[0]!.id, readyTime).title).toBe("展柜盘点");
});

test("收敛请求被审核拒绝后，整场输入进入缓存且不重发切块", async () => {
  const text = "检查展柜照明。".repeat(2200);
  ingestMacCapture(ctx.db, [talk("10:00:00", "10:20:00", `[10:00:05] 我：${text}\n[10:15:05] 对方 1：${text}`)]);
  const prompts: string[] = [];
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    prompts.push(req.prompt);
    return req.prompt.includes("候选总结")
      ? { ok: false, error: "content_refused", ms: 0 }
      : { ok: true, data: JSON.parse(validSummary) as T, ms: 0 };
  } };
  const run = () => conversationStep({ db: ctx.db, llm }, readyTime);
  expect(await run()).toEqual({ calls: 3, done: 0, pending: 1 });
  expect(await run()).toEqual({ calls: 0, done: 0, pending: 1 });
  expect(prompts).toHaveLength(3);
});

test("格式重试收到 429 时，即使首份摘要可裁成四句，也不能继续调用后面的场次", async () => {
  const [older, latest] = waitingConversations(2);
  const store = new DistillStore(ctx.db);
  const usage: UsageRow[] = [];
  const prompts: string[] = [];
  const restore = mockSummaryHttp(prompt => {
    prompts.push(prompt);
    if (prompts.length === 1) return summaryReply(JSON.stringify({
      title: "展柜盘点", summary: "核对宽度。确认图纸。改用红色。周六盘点。周五复查。", points: [],
    }));
    return Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429 });
  });
  try {
    const llm = realSummaryAdapter(undefined, row => { usage.push(row); });
    await expect(conversationStep({ db: ctx.db, llm }, readyTime)).rejects.toThrow(ModelCooldown);
    expect(prompts).toHaveLength(2);
    expect(store.getState("llm_cooldown")).toMatchObject({ kind: "rate_limited" });
    expect(usage).toEqual([expect.objectContaining({ ok: 0, error: "rate_limited:429" })]);
    expect(ctx.db.db.prepare("SELECT COUNT(*) n FROM conversation_summaries").get()).toEqual({ n: 1 });
    expect(conversationDetail(ctx.db, latest!.id, readyTime).summary).toBe("核对宽度。确认图纸。改用红色。周六盘点。");
    expect(conversationDetail(ctx.db, older!.id, readyTime).state).toBe("waiting");
  } finally { restore(); }
});

function summaryQueue(failureFor: (group: number) => string | undefined) {
  const calls: number[] = [];
  const store = new DistillStore(ctx.db);
  store.setState("first_distill_model_success", true);
  const state: LoopState = { lastRound: 0, enabledDefault: readyTime };
  const llm: LLM = { async complete<T>(req: LLMRequest) {
    expect(req.task).toBe("conversation_summary");
    const group = Number(/展柜第(\d)组/.exec(req.prompt)?.[1]);
    calls.push(group);
    const error = failureFor(group);
    return error ? { ok: false, error, ms: 0 }
      : { ok: true, data: JSON.parse(validSummary) as T, ms: 0 };
  } };
  return {
    async round(minutes: number, regular = false) {
      const now = readyTime + minutes * MIN;
      const deps = { db: ctx.db, llm, now: () => now, log: () => {} };
      if (regular) await distillTick(deps, state, now);
      else await conversationStep(deps, now);
      expect(store.getState("llm_cooldown")).toBeNull();
      return calls.splice(0);
    },
    saved() {
      return (ctx.db.db.prepare("SELECT COUNT(*) n FROM conversation_summaries").get() as { n: number }).n;
    },
  };
}

for (const error of ["timeout", "server_error:503"]) {
  test(`总结队列 ${error}：两场持续失败时，其他三场先写完，重试按 1、6、24 小时等待`, async () => {
    waitingConversations(5);
    const queue = summaryQueue(group => group >= 4 ? error : undefined);
    expect(await queue.round(0)).toEqual([5, 4]);
    expect(await queue.round(15)).toEqual([3, 2, 1]);
    expect(queue.saved()).toBe(3);
    expect(await queue.round(30)).toEqual([5, 4]); // The first one-hour wait was released once.
    for (let minutes = 45; minutes < 390; minutes += 15) {
      expect(await queue.round(minutes)).toEqual([]);
    }
    expect(await queue.round(390)).toEqual([5, 4]);
    for (let minutes = 405; minutes < 1830; minutes += 15) {
      expect(await queue.round(minutes)).toEqual([]);
    }
    expect(await queue.round(1830)).toEqual([5, 4]);
    // With no intervening success, a fresh failure waits the full one hour.
    waitingConversations(2, 6);
    expect(await queue.round(1845)).toEqual([7, 6]);
    for (const minutes of [1860, 1875, 1890]) expect(await queue.round(minutes)).toEqual([]);
    expect(await queue.round(1905)).toEqual([7, 6]);
  });
}

test("总结队列 network：首场断连让位，同轮写成后再断连就等待并继续", async () => {
  waitingConversations(5);
  const queue = summaryQueue(group => group === 5 ? "network" : undefined);
  expect(await queue.round(0)).toEqual([5]);
  expect(await queue.round(15)).toEqual([4, 3, 2, 1]);
  expect(queue.saved()).toBe(4);
  // Round two used its four conversations. Give round three another healthy conversation to prove reachability.
  waitingConversations(1, 6);
  expect(await queue.round(30)).toEqual([6, 5]);
  for (const minutes of [45, 60, 75]) expect(await queue.round(minutes)).toEqual([]);
  waitingConversations(1, 7);
  waitingConversations(1, 0);
  expect(await queue.round(90)).toEqual([7, 5, 0]);
  expect(queue.saved()).toBe(7);
});

test("总结队列离线：每轮只试一场，试过的移到队尾，恢复就全写完", async () => {
  waitingConversations(4);
  let offline = true;
  const queue = summaryQueue(() => offline ? "network" : undefined);
  expect(await queue.round(0)).toEqual([4]);
  expect(await queue.round(15)).toEqual([3]);
  expect(await queue.round(30)).toEqual([2]);
  expect(await queue.round(45)).toEqual([1]);
  expect(await queue.round(60)).toEqual([4]);
  expect(queue.saved()).toBe(0);
  offline = false;
  // 队尾里最久没试的先试，刚试过的第 4 场排最后。
  expect(await queue.round(75)).toEqual([3, 2, 1, 4]);
  expect(queue.saved()).toBe(4);
});

test("总结队列离线后只有一场仍连不上：其余场次下一轮写完，它按普通失败等待", async () => {
  waitingConversations(4);
  let offline = true;
  const queue = summaryQueue(group => offline || group === 4 ? "network" : undefined);
  for (const [minute, group] of [[0, 4], [15, 3], [30, 2], [45, 1]] as const) expect(await queue.round(minute)).toEqual([group]);
  offline = false;
  expect(await queue.round(60)).toEqual([4]);
  expect(await queue.round(75)).toEqual([3, 2, 1, 4]);
  expect(queue.saved()).toBe(3);
  expect(await queue.round(90)).toEqual([]);
  expect(await queue.round(75 + 60)).toEqual([4]);
});

test("总结队列恢复：常规入口先写其他三场，第三轮提前重试两场超时", async () => {
  waitingConversations(5);
  let offline = true;
  const queue = summaryQueue(() => offline ? "timeout" : undefined);
  expect(await queue.round(0, true)).toEqual([5, 4]);
  offline = false;
  expect(await queue.round(15, true)).toEqual([3, 2, 1]);
  expect(queue.saved()).toBe(3);
  expect(await queue.round(30, true)).toEqual([5, 4]);
  expect(queue.saved()).toBe(5);
});

test("总结队列只提前一次：继续超时的同一份内容等满 6 小时", async () => {
  waitingConversations(5);
  const queue = summaryQueue(group => group === 4 || group === 5 ? "timeout" : undefined);
  expect(await queue.round(0)).toEqual([5, 4]);
  expect(await queue.round(15)).toEqual([3, 2, 1]);
  expect(await queue.round(30)).toEqual([5, 4]);
  waitingConversations(1, 6);
  expect(await queue.round(45)).toEqual([6]);
  expect(await queue.round(60)).toEqual([]);
  expect(await queue.round(375)).toEqual([]);
  expect(await queue.round(390)).toEqual([5, 4]);
});

test("总结队列兼容只有原字段的普通失败：成功后仍等满 1 小时并保留次数", async () => {
  waitingConversations(2);
  let disconnected = true;
  const queue = summaryQueue(group => group === 2 ? "schema_mismatch" : group === 1 && disconnected ? "network" : undefined);
  // Ordinary failures still write a row with only the old fields.
  expect(await queue.round(0)).toEqual([2, 1]);
  waitingConversations(1, 3);
  expect(await queue.round(15)).toEqual([3, 1]);
  expect(await queue.round(59)).toEqual([]);
  expect(await queue.round(60)).toEqual([2]);
  disconnected = false;
  expect(await queue.round(75)).toEqual([1]);
  expect(await queue.round(419)).toEqual([]);
  expect(await queue.round(420)).toEqual([2]);
});

test("总结队列：修改内容后，这场不再排到队尾", async () => {
  const latest = waitingConversations(4).at(-1)!;
  let offline = true;
  const queue = summaryQueue(() => offline ? "network" : undefined);
  expect(await queue.round(0)).toEqual([4]);
  expect(await queue.round(15)).toEqual([3]);
  const correction = fixture({
    source: "manual.correction", corrects: latest.id, t_start: at("15:31:00"), body: latest.body + "补记货架尺寸。",
  });
  expect(ctx.db.ingest([correction]).accepted).toBe(1);
  offline = false;
  expect(await queue.round(30)).toEqual([4, 2, 1, 3]);
});

test("带操作记录的手动整理使用同一个模型键和单场退避", async () => {
  waitingConversations(1);
  const llm = {
    model: "synthetic-minute",
    async conversationModelKey() { return this.model; },
    async complete<T>(req: LLMRequest) {
      if (req.task === "conversation_summary") calls.push(req);
      return { ok: false as const, error: "schema_mismatch", ms: 0 };
    },
  };
  const calls: LLMRequest[] = [];
  const requests = new DistillRequests(ctx.db);
  const state: LoopState = { lastRound: 0, enabledDefault: readyTime };
  const manual = async (now: number) => {
    const { request } = requests.create({ kind: "round" }, now);
    expect(requests.operation(request.id)).toBeTruthy();
    expect(await distillTick({ db: ctx.db, llm, log: () => {} }, state, now)).toBe("request");
  };
  await conversationStep({ db: ctx.db, llm }, readyTime);
  expect(calls).toHaveLength(1);
  await manual(readyTime + 59 * MIN);
  expect(calls).toHaveLength(1);
  await manual(readyTime + 60 * MIN);
  expect(calls).toHaveLength(2);
  expect(calls[1]!.operation).toBeTruthy();
  expect((await conversationStep({ db: ctx.db, llm }, readyTime + 2 * 60 * MIN)).calls).toBe(0);
});

for (const mode of ["timeout", "network", "schema"] as const) {
  test(`重试遇到 ${mode} 时保存首份四句并继续下一场`, async () => {
    const [older, latest] = waitingConversations(2);
    let calls = 0;
    const prefix = "核对宽度。 确认图纸。\n改用红色。周六盘点。";
    const restore = mockSummaryHttp(() => {
      calls++;
      if (calls === 1) return summaryReply(JSON.stringify({ title: "展柜盘点", summary: prefix + "下周复查。", points: [] }));
      if (calls !== 2) return summaryReply(validSummary);
      if (mode === "timeout") return new Response("{}", { status: 408 });
      if (mode === "network") throw new Error("ECONNREFUSED");
      return summaryReply(JSON.stringify({ title: "展柜盘点", points: [] }));
    });
    try {
      expect(await conversationStep({ db: ctx.db, llm: realSummaryAdapter() }, readyTime)).toEqual({ calls: 2, done: 2, pending: 0 });
      expect(calls).toBe(3);
      expect(conversationDetail(ctx.db, latest!.id, readyTime).summary).toBe(prefix);
      expect(conversationDetail(ctx.db, older!.id, readyTime).state).toBe("ready");
    } finally { restore(); }
  });
}

// 2026-11-11 实测：一场复盘先被移出原来的事项，下一轮又被归进开发线程，因为模型只看到转写开头的噪声。
test("归线程时对话片段给的是总结；没有事实可挂时也能把一条对话移出线程，且不能再分回去", async () => {
  const { DistillStore } = await import("../src/distill/store.ts");
  const { frameView, loadFrames, sliceStep } = await import("../src/distill/run.ts");
  ingestMacCapture(ctx.db, [talk("10:00:00", "10:20:00", `[10:00:01] 未知说话人：Yeah.\n${long("我", "10:00:05")}`)]);
  const now = Date.parse(at("15:00:00"));
  const store = new DistillStore(ctx.db);
  store.setState("enabled_ms", Date.parse(at("00:00:00")));
  sliceStep(ctx.db, false, now, Date.parse(at("00:00:00")));
  const frame = store.hub.db.prepare("SELECT frame_id FROM frame_records").get() as { frame_id: string };
  const load = () => loadFrames(store, "WHERE id=?", frame.frame_id)[0]!;
  const opts = { maxRecords: 10, excerpt: () => 240 };
  expect(frameView(store, load(), opts).records[0]!.title).toBe("对话 · 10:00");
  await conversationStep({ db: ctx.db, llm: fakeLLM().llm }, now);
  const view = frameView(store, load(), opts).records[0]!;
  expect(view.title).toBe("对话：线上评审复盘");
  expect(view.conversation_summary?.summary).toBe("我和同事复盘了刚结束的评审。");
  expect(view.excerpt.startsWith("[10:00:01] 未知说话人：Yeah.")).toBe(true);

  store.upsertThread({ id: "t-dev", status: "active", title: "开发对话功能" });
  store.assign(frame.frame_id, "t-dev", "llm", 0.8);
  const record = (ctx.db.db.prepare("SELECT id FROM records").get() as { id: string }).id;
  expect(store.detachRecord(record)).toEqual({ frames: 1, facts: 0, thread: "t-dev" });
  expect(ctx.db.db.prepare("SELECT COUNT(*) n FROM assignments").get()).toEqual({ n: 0 });
  expect(store.rejectedThreads(frame.frame_id)).toEqual(["t-dev"]);
  expect(store.detachRecord(record)).toEqual({ frames: 0, facts: 0, thread: null });
});

// 2026-11-11：旧记录里短句写成"未知说话人"、放歌的歌词进了正文；采集端重认后另存每句是谁、哪句是扬声器声音。
test("采集端重认的每句说话人优先于正文里的叫法，扬声器声音不显示，总结重写", async () => {
  const { AudioStore } = await import("../src/audio.ts");
  const audio = new AudioStore(ctx.db);
  const v = (axis: number) => { const a = Array<number>(512).fill(0); a[axis] = 1; return a; };
  const [li] = audio.embeddings({ device: "mac", conversation_ref: "c-10:00:00", t_start: at("10:00:00"), t_end: at("10:20:00"), speakers: [{ local: "S1", track: "mic", seconds: 200, centroid: v(1) }] }).speakers;
  ingestMacCapture(ctx.db, [talk("10:00:00", "10:20:00", [long("我", "10:00:05"), "[10:01:00] 未知说话人：好，这里有点乱，几张表啊", "[10:02:00] 说话人 E：在清晨把影子叠进了风"].join("\n"))]);
  const record = (ctx.db.db.prepare("SELECT id FROM records").get() as { id: string }).id;
  const now = Date.parse(at("15:00:00"));
  await conversationStep({ db: ctx.db, llm: fakeLLM().llm }, now);
  expect(conversationDetail(ctx.db, record, now).state).toBe("ready");
  expect(audio.lines({ device: "mac", conversation_ref: "c-10:00:00", lines: [
    { at: "10:01:00", speaker_id: li!.speaker_id, hidden: false }, { at: "10:02:00", speaker_id: null, hidden: true },
  ] })).toEqual({ stored: 2 });
  const d = conversationDetail(ctx.db, record, now);
  expect(d.turns.map(t => t.speaker)).toEqual(["我", "对方 1"]);
  expect(d.turns.some(t => t.text.includes("清晨"))).toBe(false);
  expect(d.state).toBe("waiting");
  expect(() => audio.lines({ device: "ipad", conversation_ref: "c-10:00:00", lines: [] })).toThrow();
  expect(() => audio.lines({ device: "mac", conversation_ref: "c-10:00:00", lines: [{ at: "10:01", speaker_id: null, hidden: false }] })).toThrow();
  expect(() => audio.lines({ device: "mac", conversation_ref: "c-10:00:00", lines: [{ at: "10:01:00", speaker_id: "nobody", hidden: false }] })).toThrow();
  // 删掉记录时一起删
  ctx.db.delete(record);
  expect(ctx.db.db.prepare("SELECT COUNT(*) n FROM conversation_lines").get()).toEqual({ n: 0 });
});

test("确认声纹后只重标原文指定的行，同秒的系统声和原文版本不变", () => {
  const audio = new AudioStore(ctx.db);
  const record = talk("10:00:00", "10:05:00", [
    "[10:00:01] 对方：设备这边已经备好了材料。",
    "[10:00:01] 对方 2：请发给大家核对。",
    "[10:00:03] 对方：我来检查最后一批样品。",
  ].join("\n"), { device: "mac", context: { app: "test.meeting", extra: { temporary_self_lines: ["0/10:00:01"] } } });
  expect(ctx.db.ingest([record]).accepted).toBe(1);
  const now = Date.parse(at("15:00:00"));
  const labels = () => conversationDetail(ctx.db, record.id, now).turns.map(turn => turn.speaker);
  expect(labels()).toEqual(["我", "对方 2", "对方"]);
  const group = conversationsIn(ctx.db, Date.parse(at("10:00:00")), now)[0]!;
  expect(groupSummaryLines(ctx.db, group, speakerNamer(ctx.db)()).map(turn => turn.label)).toEqual(["对方", "对方 2", "对方"]);
  const key = { device: "mac", conversation_ref: record.source_ref, record_id: record.id };
  const lines = [{ at: "10:00:01", line_index: 0, role: "other" }, { at: "10:00:03", line_index: 2, role: "self" }];
  expect(audio.lines({ ...key, lines }, "mac")).toEqual({ stored: 2 });
  expect(labels()).toEqual(["对方", "对方 2", "我"]);
  expect(conversationDetail(ctx.db, record.id, now).records[0]?.body).toBe(record.body);
  expect(() => audio.lines({ ...key, lines }, "other-mac")).toThrow();
  expect(() => audio.lines({ ...key, lines: [{ at: "10:00:03", line_index: 1, role: "self" }] })).toThrow();
  expect(labels()).toEqual(["对方", "对方 2", "我"]);
});

test("旧重标仍按整秒读取，speaker_id 为 null 时沿用原文的我", () => {
  const audio = new AudioStore(ctx.db);
  const record = talk("11:00:00", "11:05:00", [
    "[11:00:01] 我：样品的数量刚复核过。",
    "[11:00:01] 对方：我再查一次表格。",
    "[11:00:03] 对方 2：这个录音不用显示。",
  ].join("\n"), { device: "mac" });
  expect(ctx.db.ingest([record]).accepted).toBe(1);
  expect(audio.lines({ device: "mac", conversation_ref: record.source_ref, lines: [
    { at: "11:00:01", speaker_id: null, hidden: false },
    { at: "11:00:03", speaker_id: null, hidden: true },
  ] })).toEqual({ stored: 2 });
  expect(conversationDetail(ctx.db, record.id, Date.parse(at("15:00:00"))).turns.map(turn => turn.speaker))
    .toEqual(["我", "对方"]);
});

class DistillStoreForTest {
  constructor(readonly db: typeof ctx.db) {}
  resolve(speakerId: string, name: string) {
    const p = (this.db.db.prepare("SELECT id,payload FROM pending WHERE kind='voice' AND resolved_at IS NULL").all() as { id: string; payload: string }[]).find(p => JSON.parse(p.payload).speaker_id === speakerId)!;
    return import("../src/distill/store.ts").then(({ DistillStore }) => new DistillStore(this.db).resolvePending(p.id, "rename", name));
  }
}

test("English transcripts retain meaningful short utterances and skip hesitation-only lines", () => {
  const signal = ["I am", "Go on", "Right.", "Sure, let's do it."];
  const noise = ["Um, uh…", "Hmm.", "…"];
  expect(signal.some(text => isNoise(text, { cjkMajority: false }))).toBe(false);
  expect(noise.every(text => isNoise(text, { cjkMajority: false }))).toBe(true);
  const lines = [...signal, ...noise].map((text, i) => ({ label: "我", at_ms: i * 120_000, text }));
  expect(readableTurns(lines, label => label).map(turn => turn.text)).toEqual(signal);
  const mixed = ["那我们先把下一轮的安排定下来", "The.", "I am"].map((text, i) => ({ label: "我", at_ms: i * 120_000, text }));
  expect(readableTurns(mixed, label => label).map(turn => turn.text)).toEqual([mixed[0]!.text, "I am"]);
});

test("Conversation summary eligibility is measured in speech units", () => {
  expect(meetsSummaryMinimum("a ".repeat(99) + "…")).toBe(false);
  expect(meetsSummaryMinimum("a ".repeat(100))).toBe(true);
  expect(meetsSummaryMinimum("事".repeat(199) + "。")).toBe(false);
  expect(meetsSummaryMinimum("事".repeat(198) + " one")).toBe(true);
});

test("English conversation detail translates display labels and keeps canonical raw text", () => {
  const body = "[10:00:00] 我：I am\n[10:00:04] 对方 2：Go on\n[10:00:05] 未知说话人：Right.";
  const record = talk("10:00:00", "10:01:00", body);
  expect(ctx.db.ingest([record]).accepted).toBe(1);
  const now = Date.parse(at("10:20:00"));
  const zh = conversationDetail(ctx.db, record.id, now);
  const en = conversationDetail(ctx.db, record.id, now, "en");
  expect(zh.turns.map(turn => turn.speaker)).toEqual(["我", "对方 2", "其他人"]);
  expect(en.turns.map(turn => [turn.speaker, turn.text])).toEqual([["Me", "I am"], ["Speaker 2", "Go on"], ["Others", "Right."]]);
  expect(en.records[0]!.body).toBe(body);
});

// Windows 记录仍能读整理过的原文。
test("windows.audio 对话保留双语阅读，缺少同机录制证据时不排队写总结", async () => {
  const win = (start: string, end: string, body: string, extra: Partial<RecordV1> = {}) =>
    talk(start, end, body, { source: "windows.audio", device: "win-abcdefgh", context: { app: "zoom.exe" }, ...extra });
  ctx.db.ingest([
    win("10:00:00", "10:20:00", [long("我", "10:00:05"), long("对方", "10:01:00")].join("\n"), { source_ref: "win-conv-1" }),
    win("13:00:00", "13:20:00", long("我", "13:00:05"), { sensitivity: "private", source_ref: "win-conv-2" }),
  ]);
  const { llm, calls } = fakeLLM();
  const now = Date.parse(at("15:00:00"));
  expect(await conversationStep({ db: ctx.db, llm }, now)).toEqual({ calls: 0, done: 0, pending: 0 });
  expect(calls).toEqual([]);
  const first = ctx.db.db.prepare("SELECT id FROM records WHERE t_start=?").get(at("10:00:00")) as { id: string };
  const zh = conversationDetail(ctx.db, first.id, now, "zh");
  expect(zh).toMatchObject({ state: "unavailable", title: null, app: "zoom.exe" });
  expect(zh.turns.map(t => t.speaker)).toEqual(["我", "对方"]);
  const en = conversationDetail(ctx.db, first.id, now, "en");
  expect(en.turns.map(t => t.speaker)).toEqual(["Me", "Speaker"]);
  const priv = ctx.db.db.prepare("SELECT id FROM records WHERE t_start=?").get(at("13:00:00")) as { id: string };
  expect(conversationDetail(ctx.db, priv.id, now).state).toBe("private");
});
