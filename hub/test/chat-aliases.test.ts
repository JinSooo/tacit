import { expect, test } from "bun:test";
import { toLocalIso } from "../../packages/record/index.ts";
import { WECHAT_DESKTOP_APP } from "../../packages/record/desktop-sources.ts";
import { buildChatAliases, chatAliasRowIndex, chatAliases, publicChatRecord } from "../src/chat-aliases.ts";
import { publicRecord } from "../src/record-catalog.ts";
import { reviewPlan } from "../src/distill/day-review.ts";
import { frameKey } from "../src/distill/frames.ts";
import { updateGeneral } from "../src/general-settings.ts";
import { fixture, setup, weChatMessage } from "./helpers.ts";

// 2026-11-26 真实数据的合成版：同一个单聊被识字读成“C合成文科”“C合戊文科”，同一条消息在两个名字下各存了一遍。
const base = Date.parse("2026-11-16T10:00:00"), min = 60_000;
const message = (minute: number, chat: string, body: string, fromMe: 0 | 1 = 0, shown = "10:00") => fixture({
  source: "mac.wechat", t_start: toLocalIso(base + minute * min), body, title: `微信 · ${chat}`,
  context: { app: "com.tencent.xinWeChat", chat, extra: { from_me: fromMe, sender: fromMe ? "我" : chat, group: 0, shown_time: shown } },
  capture: { method: "ocr", confidence: 0.7 },
});
const row = (chat: string, body: string, me = 0, shown = "10:00") => ({ app: "com.tencent.xinWeChat", chat, me, shown, body });

test("同一条消息出现在只差一个字的两个聊天名下时合成一个聊天，用记录最多的写法", () => {
  const aliases = buildChatAliases([
    row("C合成文科", "展板明天上午送到"), row("C合成文科", "好的", 1), row("C合成文科", "入口那块也换掉"),
    row("C合戊文科", "展板明天上午送到"), row("C合戊文科", "下午三点到现场"), row("C合戊文料", "下午三点到现场"),
  ]);
  expect(aliases.name("com.tencent.xinWeChat", "C合戊文科")).toBe("C合成文科");
  expect(aliases.name("com.tencent.xinWeChat", "C合戊文料")).toBe("C合成文科");
  expect(aliases.name("com.tencent.xinWeChat", "C合成文科")).toBe("C合成文科");
  expect(aliases.variants("合成文科").sort()).toEqual(["合戊文科", "合戊文料"].sort());
  expect(aliases.variants("没关系")).toEqual([]);
});

test("名字相近但只共有一句很短的话、或共有消息但名字差得远，都不合并", () => {
  const aliases = buildChatAliases([
    row("合成张伟群", "收到", 1), row("合成张玮群", "收到", 1),
    row("合成项目甲", "展板明天上午送到"), row("另一个讨论组", "展板明天上午送到"),
    row("図", "展板明天上午送到"), row("国", "展板明天上午送到"),
    row("合成项目1群", "展板明天上午送到"), row("合成项目10群", "展板明天上午送到"),
    row("合成甲组", "展板明天上午送到", 0, ""), row("合成乙组", "展板明天上午送到", 0, ""),
  ]);
  for (const name of ["合成张玮群", "另一个讨论组", "国", "合成项目10群", "合成乙组"]) expect(aliases.name("com.tencent.xinWeChat", name)).toBe(name);
});

test("直接从微信读到的两个名字即使只差一个字也是两个聊天，识字读错的写法跟着准的走", () => {
  const exact = (chat: string, body: string) => ({ ...row(chat, body), exact: 1 });
  const aliases = buildChatAliases([
    row("合成产品亠组", "今晚七点开评审会"), exact("合成产品一组", "今晚七点开评审会"), exact("合成产品二组", "今晚七点开评审会"),
    row("C合戊文科", "展板明天上午送到"), row("C合戊文科", "入口那块也换掉"), exact("C合成文科", "展板明天上午送到"),
  ]);
  for (const name of ["合成产品一组", "合成产品二组"]) expect(aliases.name("com.tencent.xinWeChat", name)).toBe(name);
  expect(aliases.name("com.tencent.xinWeChat", "C合戊文科")).toBe("C合成文科");
  // 读错的名字挨着两个准的：归给共有消息多的那个，不随记录先后变。
  const rows = [exact("合成产品一组", "今晚七点开评审会"), exact("合成产品二组", "今晚七点开评审会"), exact("合成产品二组", "投影仪要自己带"),
    row("合成产品亠组", "今晚七点开评审会"), row("合成产品亠组", "投影仪要自己带")];
  for (const order of [rows, rows.toReversed()]) {
    expect(buildChatAliases(order).name("com.tencent.xinWeChat", "合成产品亠组")).toBe("合成产品二组");
  }
});

test("时间线、事项分组和搜索把同一聊天的几种写法当成一个，重复存下的消息只算一条", () => {
  const ctx = setup();
  try {
    updateGeneral(ctx.db, { language: "zh" });
    const records = [
      message(0, "C合成文科", "展板明天上午送到"), message(1, "C合成文科", "入口那块也换掉"), message(2, "C合成文科", "好的我去安排", 1),
      message(2, "C合成文科", "图例也补上", 1),
      message(3, "C合戊文科", "展板明天上午送到"), message(4, "C合戊文科", "入口那块也换掉"), message(5, "C合戊文科", "下午三点到现场"),
    ];
    ctx.db.ingest(records);
    expect(chatAliases(ctx.db).name("com.tencent.xinWeChat", "C合戊文科")).toBe("C合成文科");
    expect(frameKey(ctx.db.get(records[6]!.id)!, chatAliases(ctx.db))).toBe(frameKey(ctx.db.get(records[0]!.id)!));

    const segments = reviewPlan(ctx.db, base, base + 30 * min).segments;
    expect(segments).toHaveLength(1);
    expect(segments[0]!.records.map(r => r.id).sort()).toEqual(records.map(r => r.id).sort());
    const texts = segments[0]!.evidence.map(e => e.text);
    expect(texts.sort()).toEqual(["下午三点到现场", "入口那块也换掉", "图例也补上", "好的我去安排", "展板明天上午送到"]);
    expect(segments[0]!.evidence.every(e => e.chat === "C合成文科")).toBe(true);

    const found = ctx.db.list(new URLSearchParams({ q: "合成文科" })).records.map(r => r.id);
    expect(found).toContain(records[6]!.id);
  } finally { ctx.cleanup(); }
});

test("Windows 读到的微信消息和 Mac 的一起算聊天名写法（windows.wechat 与 mac.wechat 同一口径）", () => {
  const ctx = setup();
  try {
    const win = (minute: number, chat: string, body: string) => ({ ...message(minute, chat, body), source: "windows.wechat", device: "win-abcdefgh" });
    ctx.db.ingest([
      message(0, "C合成文科", "展板明天上午送到"), message(1, "C合成文科", "入口那块也换掉"),
      win(2, "C合戊文科", "展板明天上午送到"),
    ]);
    expect(chatAliases(ctx.db).name("com.tencent.xinWeChat", "C合戊文科")).toBe("C合成文科");
  } finally { ctx.cleanup(); }
});

test("选中行核对过的群名优先于旧记录中占多数的错字", () => {
  const ctx = setup();
  try {
    const correct = message(3, "合成海岛", "展板明天送到");
    correct.context = { ...correct.context, extra: { ...correct.context?.extra, group: 1, chat_name_source: "selected_row" } };
    ctx.db.ingest([message(0, "合成海乌", "展板明天送到"), message(1, "合成海乌", "行程已经确认"), correct]);
    const plan = reviewPlan(ctx.db, base, base + 30 * min);
    expect(plan.segments).toHaveLength(1);
    expect(plan.segments[0]!.evidence.map(e => e.chat)).toEqual(["合成海岛", "合成海岛"]);
  } finally { ctx.cleanup(); }
});

test("replacing the newest chat record between searches cannot keep a withdrawn alias at the same rowid", () => {
  const ctx = setup();
  try {
    const main = message(1, "C合成文科", "会场展板明天送到");
    const alias = message(2, "C合戊文科", "会场展板明天送到");
    ctx.db.ingest([main, message(3, "C合成文科", "图例什么时候确认"), alias]);
    expect(chatAliases(ctx.db).name("com.tencent.xinWeChat", "C合戊文科")).toBe("C合成文科");
    ctx.db.delete(alias.id);
    ctx.db.ingest([message(4, "另一聊天", "今天几点散会")]);
    expect(chatAliases(ctx.db).name("com.tencent.xinWeChat", "C合戊文科")).toBe("C合戊文科");
  } finally { ctx.cleanup(); }
});

test("重建群名对照只读微信消息的精简目录，不逐条读记录正文页", () => {
  const ctx = setup();
  try {
    const plan = ctx.db.db.prepare(`EXPLAIN QUERY PLAN SELECT rowid,id,body FROM records r INDEXED BY ${chatAliasRowIndex}
      WHERE source IN ('mac.wechat','windows.wechat','android.wechat') AND json_type(context,'$.chat')='text' AND rowid>0`).all() as { detail: string }[];
    expect(plan.map(row => row.detail).join("\n")).toContain(chatAliasRowIndex);
    ctx.db.ingest([weChatMessage({ chat: "合成苗圃群" })]);
    expect(chatAliases(ctx.db).windowChat(WECHAT_DESKTOP_APP, "合成苗圃群")).toBe(true);
  } finally { ctx.cleanup(); }
});

test("聊天消息的快速公开判断与完整判断逐条一致", () => {
  const ctx = setup();
  try {
    const messages = Array.from({ length: 8 }, (_, i) => weChatMessage({ chat: `合成群${i % 3}`, body: `虚构消息 ${i}`,
      at: `2026-12-10T10:0${i}:00+08:00`, shownTime: `2026-12-10 10:0${i}` }));
    messages[1] = { ...messages[1]!, sensitivity: "private" };
    ctx.db.ingest(messages);
    // 修正把公开消息改成私密、把私密消息改成公开、以及只改正文。
    ctx.db.ingest([
      fixture({ source: "manual.correction", corrects: messages[2]!.id, sensitivity: "private", body: "虚构修正" }),
      fixture({ source: "manual.correction", corrects: messages[1]!.id, body: "虚构修正" }),
      fixture({ source: "manual.correction", corrects: messages[3]!.id, body: "虚构修正" }),
    ]);
    const compare = (expression: string) => ctx.db.db.prepare(`SELECT id, (${expression}) public FROM records r
      WHERE source IN ('mac.wechat','windows.wechat','android.wechat') ORDER BY id`).all();
    expect(compare(publicChatRecord)).toEqual(compare(publicRecord));
    expect((compare(publicRecord) as { public: number }[]).map(row => row.public)).toContain(0);
  } finally { ctx.cleanup(); }
});
