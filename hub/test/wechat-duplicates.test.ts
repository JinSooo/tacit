import { expect, test } from "bun:test";
import { ANDROID_WECHAT_SOURCE, WECHAT_ANDROID_APP, WINDOWS_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import { chatAliases } from "../src/chat-aliases.ts";
import type { StoredRecord } from "../src/db.ts";
import { ulid } from "../../packages/record/index.ts";
import { reviewInput } from "../src/distill/day-review.ts";
import { sliceStep } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { frameKey } from "../src/distill/frames.ts";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import { learnForwardedChatLinks, matchWeChatChat } from "../src/wechat-match.ts";
import { setup, weChatMessage } from "./helpers.ts";

const android = (overrides: Parameters<typeof weChatMessage>[0] = {}) =>
  weChatMessage({ source: ANDROID_WECHAT_SOURCE, device: "android-demo", ...overrides });
const macForward = (overrides: Parameters<typeof weChatMessage>[0] = {}) =>
  weChatMessage({ imported: true, ...overrides });
const accepted = { accepted: 1, duplicates: 0, rejected: [] };
const duplicate = { accepted: 0, duplicates: 1, rejected: [] };

test.each([
  ["换一个人", "示例乙", { sender: "示例乙" }],
  ["换聊天", "合成温室群", { chat: "合成温室群" }],
  ["正文不同", "带来三袋种子", { body: "带来三袋种子" }],
  ["相差 61 分钟", "11:01", { at: "2026-12-10T11:01:00+08:00" }],
  ["讲者身份不同", "自己发送", { fromMe: true }],
  ["两个桌面来源", WINDOWS_WECHAT_SOURCE, { source: WINDOWS_WECHAT_SOURCE }],
] as const)("微信查重不误合并：%s (%s)", (_case, _detail, overrides) => {
  const hub = setup();
  try {
    expect(hub.db.ingest([weChatMessage()])).toEqual(accepted);
    expect(hub.db.ingest([android(overrides)])).toEqual(accepted);
  } finally { hub.cleanup(); }
});

test("微信查重比较实际时间、去掉姓名空白，自己发送只看 from_me", () => {
  const hub = setup();
  try {
    const desktop = weChatMessage({ sender: "示 例甲", chat: "合成　苗圃群" });
    expect(hub.db.ingest([desktop])).toEqual(accepted);
    expect(hub.db.ingest([android({ at: "2026-12-10T03:00:00+00:00" })])).toEqual(duplicate);
    const ownMessage = weChatMessage({ fromMe: true, body: "苗圃下周开放" });
    const imported = android({ fromMe: true, body: ownMessage.body });
    imported.context!.extra!.sender = "合成账号昵称";
    expect(hub.db.ingest([ownMessage, imported])).toEqual({ accepted: 1, duplicates: 1, rejected: [] });
  } finally { hub.cleanup(); }
});

test("正文规整后为空时不跨来源合并", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([weChatMessage({ body: "！\n？" }), android({ body: "…" })]))
      .toEqual({ accepted: 2, duplicates: 0, rejected: [] });
  } finally { hub.cleanup(); }
});

test("微信导入与桌面消息都用已学到的聊天名别名比较", () => {
  const hub = setup();
  try {
    const canon = "合成苗圃群", alias = "合成苗田群";
    const evidence = "用纸板制作花盆标签";
    expect(hub.db.ingest([
      weChatMessage({ chat: canon, body: evidence, method: "ax" }),
      weChatMessage({ chat: alias, body: evidence, source: WINDOWS_WECHAT_SOURCE }),
      weChatMessage({ chat: alias, body: "新的指示牌已经做好" }),
    ]).accepted).toBe(3);
    expect(hub.db.ingest([android({ chat: canon, body: "新的指示牌已经做好" })])).toEqual(duplicate);
    expect(hub.db.ingest([android({ chat: alias, body: "苗圃安排下周演示" })])).toEqual(accepted);
    expect(hub.db.ingest([weChatMessage({ chat: canon, body: "苗圃安排下周演示" })])).toEqual(duplicate);
  } finally { hub.cleanup(); }
});

test("微信批次重导沿用稳定键，删除墓碑挡住重导但不能对照桌面正文", () => {
  const hub = setup();
  try {
    const imported = [android(), android({ occurrence: 1 }), android({ body: "苗圃明天布展" })];
    const retry = () => imported.map(record => ({ ...record, id: ulid() }));
    expect(hub.db.ingest(imported)).toEqual({ accepted: 3, duplicates: 0, rejected: [] });
    expect(hub.db.ingest(retry())).toEqual({ accepted: 0, duplicates: 3, rejected: [] });
    const removed = imported[2]!;
    expect(hub.db.deleteMany([removed.id])).toBe(1);
    expect(hub.db.ingest(retry())).toEqual({ accepted: 0, duplicates: 3, rejected: [] });
    expect(hub.db.stored(removed.id)).toBeFalsy();
    const desktop = weChatMessage({ body: removed.body });
    expect(hub.db.ingest([desktop])).toEqual(accepted);
    expect(hub.db.stored(desktop.id)?.body).toBe(removed.body);
  } finally { hub.cleanup(); }
});

test("启用整理前的微信导入用消息日期排队，重复和墓碑不会再排队", () => {
  const hub = setup();
  try {
    const store = new DistillStore(hub.db), now = Date.parse("2026-12-12T10:00:00+08:00");
    store.setState("enabled_ms", now);
    const imported = android({ body: "苗圃的纸模型已经布置完成，入口旁的展台可以开放参观。", fromMe: true });
    const reply = android({ body: "我把介绍牌摆好了，大家可以从北边入口进来。", at: "2026-12-10T10:02:00+08:00" });
    const onlyDesktop = weChatMessage({ at: "2026-12-09T10:00:00+08:00" });
    expect(hub.db.ingest([imported, reply, onlyDesktop]).accepted).toBe(3);
    const queue = hub.db.db.prepare("SELECT date FROM history_import_days ORDER BY date");
    const at = Date.parse(imported.t_start), date = localDateString(at);
    expect(queue.all()).toEqual([{ date }]);
    expect(store.dayView(date, { now, historicalDrafts: true })?.drafts).toEqual([
      expect.objectContaining({ sources: [ANDROID_WECHAT_SOURCE], record_ids: [imported.id, reply.id] }),
    ]);
    expect(sliceStep(hub.db, false, now).frames).toBe(1);
    expect(store.frames()[0]).toMatchObject({ t_start_ms: at, record_ids: [imported.id, reply.id] });
    expect(store.day(date)?.needs_regen).toBe(1);
    const material = reviewInput(hub.db, localDayStartAt(at), localDayStartAt(at, 1));
    expect(material.flatMap(segment => segment.evidence.map(entry => entry.text))).toEqual([imported.body, reply.body]);
    expect(queue.all()).toEqual([]);
    expect(hub.db.ingest([android({ at: onlyDesktop.t_start })])).toEqual(duplicate);
    expect(hub.db.ingest([{ ...imported, id: ulid() }])).toEqual(duplicate);
    expect(hub.db.deleteMany([imported.id])).toBe(1);
    expect(hub.db.ingest([{ ...imported, id: ulid() }])).toEqual(duplicate);
    expect(queue.all()).toEqual([]);
  } finally { hub.cleanup(); }
});

test("电脑转发导入和电脑读窗口的同一条消息只留先到的一份", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([weChatMessage()])).toEqual(accepted);
    expect(hub.db.ingest([macForward()])).toEqual(duplicate);
    expect(hub.db.ingest([macForward({ body: "下午三点去苗圃浇水" })])).toEqual(accepted);
    expect(hub.db.ingest([weChatMessage({ body: "下午三点去苗圃浇水", at: "2026-12-10T10:40:00+08:00" })])).toEqual(duplicate);
    expect(hub.db.ingest([weChatMessage({ body: "下午三点去苗圃浇水", at: "2026-12-10T11:01:00+08:00" })])).toEqual(accepted);
  } finally { hub.cleanup(); }
});

test("手机和电脑转发了同一段聊天时只留一份", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([android({ fromMe: true })])).toEqual(accepted);
    expect(hub.db.ingest([macForward({ fromMe: true })])).toEqual(duplicate);
    expect(hub.db.ingest([macForward({ body: "苗圃明天布展" })])).toEqual(accepted);
    expect(hub.db.ingest([android({ body: "苗圃明天布展" })])).toEqual(duplicate);
  } finally { hub.cleanup(); }
});

test("同一份导出里相同的短回复都留下，读窗口再读到时不重复记", () => {
  const hub = setup();
  try {
    const first = macForward({ body: "好的", at: "2026-12-10T10:00:00+08:00" });
    const second = macForward({ body: "好的", at: "2026-12-10T10:30:00+08:00" });
    expect(hub.db.ingest([first, second])).toEqual({ accepted: 2, duplicates: 0, rejected: [] });
    expect(hub.db.ingest([android({ body: "好的", at: "2026-12-10T10:00:00+08:00" }),
      android({ body: "好的", at: "2026-12-10T10:30:00+08:00" })])).toEqual({ accepted: 0, duplicates: 2, rejected: [] });
    expect(hub.db.ingest([weChatMessage({ body: "好的", at: "2026-12-10T10:31:00+08:00" })])).toEqual(duplicate);
    // Each stored reply stands for one window copy: 10:31 already used one of the two, so one of these two stays.
    const reread = [weChatMessage({ body: "好的", at: "2026-12-10T09:58:00+08:00", shownTime: "09:58" }),
      weChatMessage({ body: "好的", at: "2026-12-10T10:02:00+08:00", shownTime: "10:02" })];
    expect(hub.db.ingest(reread)).toEqual({ accepted: 1, duplicates: 1, rejected: [] });
  } finally { hub.cleanup(); }
});

test("电脑转发导入也按消息日期补整理，同一份里的两句相同回复都进整理材料", () => {
  const hub = setup();
  try {
    const store = new DistillStore(hub.db), now = Date.parse("2026-12-12T10:00:00+08:00");
    store.setState("enabled_ms", now);
    const first = macForward({ body: "好的", at: "2026-12-10T10:00:00+08:00", fromMe: true });
    const again = macForward({ body: "好的", at: "2026-12-10T10:05:00+08:00", fromMe: true });
    const reply = macForward({ body: "我把介绍牌摆好了，大家可以从北边入口进来。", at: "2026-12-10T10:06:00+08:00" });
    expect(hub.db.ingest([first, again, reply]).accepted).toBe(3);
    const at = Date.parse(first.t_start), date = localDateString(at);
    expect(hub.db.db.prepare("SELECT date FROM history_import_days ORDER BY date").all()).toEqual([{ date }]);
    const material = reviewInput(hub.db, localDayStartAt(at), localDayStartAt(at, 1));
    expect(material.flatMap(segment => segment.evidence.map(entry => entry.text))).toEqual([first.body, again.body, reply.body]);
  } finally { hub.cleanup(); }
});

// 2026-12-11 real phone test: the export names people by their WeChat name while the Mac window shows the group
// nickname, and the window copy came from a screenshot with a character or two misread. Five of seven forwarded
// messages were stored twice.
const chat = "合成苗圃群";
const window = (at: string, body: string, sender = "苗圃老周", fromMe = false) =>
  weChatMessage({ chat, at: `2026-12-10T${at}:00+08:00`, body, sender, fromMe });
const forward = (at: string, body: string, sender = "Grove Zhou", fromMe = false) =>
  android({ chat, at: `2026-12-10T${at}:00+08:00`, body, sender, fromMe });
const windowReads = () => [
  window("10:54", "温室三号棚的滴灌管今天换好了"),
  window("10:54", "收到，我下午去看看", "小禾"),
  window("11:00", "我把排斑表发群里了，大家看下", "", true),
  window("11:00", "滴灌管换好后记得把阀门拧紧，不然会漏氺"),
];
const forwarded = () => [
  forward("10:56", "温室三号棚的滴灌管今天换好了"),
  forward("10:59", "收到，我下午去看看", "Hehe"),
  forward("11:00", "我把排班表发群里了，大家看下", "Sample Me", true),
  forward("11:00", "滴灌管换好后记得把阀门拧紧，不然会漏水"),
  forward("11:04", "明天早上八点在苗圃门口集合", "Sample Me", true),
];

test("转发和读窗口名字不同、个别字识别错时，按先后顺序认出同一段，只留先到的", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(windowReads()).accepted).toBe(4);
    const batch = forwarded();
    // The two misreads come last in what the window read. Corrections sent after the originals would look the same
    // there, so both stay; the identical pairs before them are copies.
    expect(hub.db.ingest(batch)).toEqual({ accepted: 3, duplicates: 2, rejected: [] });
    expect(hub.db.stored(batch[1]!.id)).toBeNull();
    expect(hub.db.stored(batch[2]!.id)?.body).toBe("我把排班表发群里了，大家看下");
    expect(hub.db.stored(batch[3]!.id)?.body).toBe("滴灌管换好后记得把阀门拧紧，不然会漏水");
    expect(hub.db.stored(batch[4]!.id)?.body).toBe("明天早上八点在苗圃门口集合");
  } finally { hub.cleanup(); }
});

test("先转发、后读到窗口时，识别错字的那份同样不再记", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(forwarded().slice(0, 4)).accepted).toBe(4);
    const reads = [...windowReads().slice(0, 3), window("11:00", "滴灌管换好后记得把阀门拧紧，不然会漏水"),
      window("11:06", "门口的指示牌我来搬", "小禾")];
    expect(hub.db.ingest(reads)).toEqual({ accepted: 1, duplicates: 4, rejected: [] });
  } finally { hub.cleanup(); }
});

test("只有一条看着像的消息时不合并：差一个字可能就是另一句话", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([window("10:54", "温室三号棚的滴灌管今天换好了")]).accepted).toBe(1);
    expect(hub.db.ingest([forward("10:56", "温室三号棚的滴灌管明天换好了")])).toEqual(accepted);
    expect(hub.db.ingest([forward("10:57", "收到，我下午去看看", "Hehe")])).toEqual(accepted);
  } finally { hub.cleanup(); }
});

test("先后顺序挡住更正：窗口读到原句、转发里只有更正后的那句时两句都留", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      window("10:00", "下周的苗圃开放日安排在周六上午"),
      window("10:05", "集合地点在北门停车场"),
      window("10:10", "好的我通知其他志愿者", "小禾"),
    ]).accepted).toBe(3);
    const correction = forward("10:12", "集合地点在南门停车场");
    expect(hub.db.ingest([
      forward("10:00", "下周的苗圃开放日安排在周六上午"),
      forward("10:10", "好的我通知其他志愿者", "Hehe"),
      correction,
    ])).toEqual({ accepted: 1, duplicates: 2, rejected: [] });
    expect(hub.db.stored(correction.id)?.body).toBe("集合地点在南门停车场");
  } finally { hub.cleanup(); }
});

test("手机问这是哪个群：按读窗口记下的消息认出群名，认得出谁是自己", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([...windowReads(),
      weChatMessage({ chat: "合成温室群", at: "2026-12-10T10:58:00+08:00", body: "温室三号棚的滴灌管今天换好了吗" })]).accepted).toBe(5);
    const messages = forwarded().map(record => ({
      sender: record.context!.extra!.from_me === 1 ? "Sample Me" : record.context!.extra!.sender, t: Date.parse(record.t_start), body: record.body,
    }));
    expect(matchWeChatChat(hub.db, { messages }, false)).toEqual({
      chat, speakers: { "Grove Zhou": "other", Hehe: "other", "Sample Me": "me" },
    });
    expect(matchWeChatChat(hub.db, { messages: [{ sender: "Hehe", t: messages[0]!.t, body: "完全无关的一句话" }] }, false))
      .toEqual({ chat: null, speakers: {} });
    expect(() => matchWeChatChat(hub.db, { messages: [] }, false)).toThrow();
  } finally { hub.cleanup(); }
});

test("两个群都对得上时不猜；私密聊天不拿来认群名", () => {
  const hub = setup();
  try {
    const both = ["下周的苗圃开放日安排在周六上午", "集合地点在北门停车场，别走错了"];
    expect(hub.db.ingest([
      ...both.map((body, i) => weChatMessage({ chat: "合成苗圃群", at: `2026-12-10T10:0${i}:00+08:00`, body })),
      ...both.map((body, i) => weChatMessage({ chat: "合成志愿者群", at: `2026-12-10T10:0${i}:00+08:00`, body })),
    ]).accepted).toBe(4);
    const messages = both.map((body, i) => ({ sender: "Grove Zhou", t: Date.parse(`2026-12-10T10:0${i}:00+08:00`), body }));
    expect(matchWeChatChat(hub.db, { messages }, false)).toEqual({ chat: null, speakers: {} });
    const secret = setup();
    try {
      expect(secret.db.ingest(both.map((body, i) => fixtureWithSensitivity(
        weChatMessage({ chat: "合成苗圃群", at: `2026-12-10T10:0${i}:00+08:00`, body }))) ).accepted).toBe(2);
      expect(matchWeChatChat(secret.db, { messages }, false)).toEqual({ chat: null, speakers: {} });
      expect(matchWeChatChat(secret.db, { messages }, true).chat).toBe("合成苗圃群");
    } finally { secret.cleanup(); }
  } finally { hub.cleanup(); }
});

// 2026-12-11 second phone test: a casual one-to-one chat. Every message was short, and the export used the friend's
// WeChat name while the window showed the user's remark, so no single pair could stand on its own and the phone was
// left to name the chat after the WeChat name.
const friend = "C示例小禾";
const casualReads = () => [
  weChatMessage({ chat: friend, sender: friend, at: "2026-12-10T12:04:00+08:00", body: "在吗" }),
  weChatMessage({ chat: friend, sender: friend, at: "2026-12-10T12:04:00+08:00", body: "晚上一起吃饭" }),
  weChatMessage({ chat: friend, fromMe: true, at: "2026-12-10T12:04:00+08:00", body: "好啊几点" }),
  weChatMessage({ chat: friend, sender: friend, at: "2026-12-10T12:10:00+08:00", body: "七点老地方" }),
  weChatMessage({ chat: friend, fromMe: true, at: "2026-12-10T12:10:00+08:00", body: "行" }),
];
const casualExport = (chatName: string) => [
  android({ chat: chatName, sender: "Grove", at: "2026-12-10T12:05:00+08:00", body: "在吗" }),
  android({ chat: chatName, sender: "Grove", at: "2026-12-10T12:06:00+08:00", body: "晚上一起吃饭" }),
  android({ chat: chatName, fromMe: true, at: "2026-12-10T12:07:00+08:00", body: "好啊几点" }),
  android({ chat: chatName, sender: "Grove", at: "2026-12-10T12:11:00+08:00", body: "七点老地方" }),
  android({ chat: chatName, fromMe: true, at: "2026-12-10T12:12:00+08:00", body: "行" }),
  android({ chat: chatName, sender: "Grove", at: "2026-12-10T12:20:00+08:00", body: "我订好位置了" }),
];

test("单聊里全是短句、两边名字不同时，连着几句一样也能认出是哪个聊天、哪几句重复", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(casualReads()).accepted).toBe(5);
    const messages = casualExport("Grove").map(record => ({
      sender: record.context!.extra!.from_me === 1 ? "Sample Me" : "Grove", t: Date.parse(record.t_start), body: record.body,
    }));
    expect(matchWeChatChat(hub.db, { messages }, false)).toEqual({ chat: friend, speakers: { Grove: "other", "Sample Me": "me" } });
    expect(hub.db.ingest(casualExport(friend))).toEqual({ accepted: 1, duplicates: 5, rejected: [] });
  } finally { hub.cleanup(); }
});

test("碰巧一样的几句客套话凑不够，不认群也不合并", () => {
  const hub = setup();
  try {
    const group = "合成温室群";
    expect(hub.db.ingest(["好的", "哈哈", "收到"].map((body, i) =>
      weChatMessage({ chat: group, sender: "示例乙", at: `2026-12-10T12:0${i}:00+08:00`, body }))).accepted).toBe(3);
    const replies = ["好的", "哈哈", "收到", "明天见"].map((body, i) =>
      android({ chat: group, sender: "Grove", at: `2026-12-10T12:0${i}:00+08:00`, body }));
    expect(matchWeChatChat(hub.db, { messages: replies.map(r => ({ sender: "Grove", t: Date.parse(r.t_start), body: r.body })) }, false))
      .toEqual({ chat: null, speakers: {} });
    expect(hub.db.ingest(replies)).toEqual({ accepted: 4, duplicates: 0, rejected: [] });
  } finally { hub.cleanup(); }
});

// 2026-12-11: the phone saved a one-to-one export under the friend's WeChat name (here "Grove") while the Mac window
// showed the user's remark (here friend), so the timeline split one conversation into two chats. An export names no chat;
// the name it was saved under is a guess, and the messages decide which window chat it is.
const nameOf = (app: string, chat: string, hub: ReturnType<typeof setup>) => chatAliases(hub.db).name(app, chat);

test("转发存在猜的名字下，内容对上窗口里的聊天就并进去，下次转发和后来读到的窗口也认得", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(casualReads()).accepted).toBe(5);
    expect(hub.db.ingest(casualExport("Grove"))).toEqual({ accepted: 1, duplicates: 5, rejected: [] });
    expect(nameOf(WECHAT_ANDROID_APP, "Grove", hub)).toBe(friend);
    const later = [
      android({ chat: "Grove", sender: "Grove", at: "2026-12-10T12:40:00+08:00", body: "到了吗" }),
      android({ chat: "Grove", fromMe: true, at: "2026-12-10T12:41:00+08:00", body: "马上到门口了" }),
      android({ chat: "Grove", sender: "Grove", at: "2026-12-10T12:42:00+08:00", body: "我在靠窗那桌" }),
    ];
    expect(hub.db.ingest(later).accepted).toBe(3);
    expect(hub.db.ingest(later.map(record => {
      const fromMe = record.context!.extra!.from_me === 1;
      return weChatMessage({ chat: friend, sender: friend, fromMe, at: record.t_start, body: record.body });
    }))).toEqual({ accepted: 0, duplicates: 3, rejected: [] });
  } finally { hub.cleanup(); }
});

test("先转发、电脑后来才读到这个窗口：读到时并进去，窗口那份重复的不再记", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(casualExport("Grove")).accepted).toBe(6);
    expect(hub.db.ingest(casualReads())).toEqual({ accepted: 0, duplicates: 5, rejected: [] });
    expect(nameOf(WECHAT_ANDROID_APP, "Grove", hub)).toBe(friend);
  } finally { hub.cleanup(); }
});

// 2026-12-11 the timeline still showed the phone export and the Mac window as two items for one chat: frames kept the
// guessed name, and day drafts grouped chats by source (android.wechat vs mac.wechat) instead of by app.
test("转发已经整理成片段后才并名：片段改用窗口那个聊天、那天重新整理，草稿里和电脑读到的同一聊天是一段", () => {
  const hub = setup();
  try {
    const store = new DistillStore(hub.db), now = Date.parse("2026-12-10T13:00:00+08:00");
    store.setState("enabled_ms", Date.parse("2026-12-10T08:00:00+08:00"));
    const exported = casualExport("Grove"), date = localDateString(Date.parse(exported[0]!.t_start));
    expect(hub.db.ingest(exported).accepted).toBe(6);
    expect(sliceStep(hub.db, false, now).frames).toBeGreaterThan(0);
    const guessed = frameKey(exported[0]!, chatAliases(hub.db, "distill"));
    expect(new Set(store.frames().map(frame => frame.key))).toEqual(new Set([guessed]));
    hub.db.db.prepare("UPDATE days SET needs_regen=0 WHERE date=?").run(date);

    expect(hub.db.ingest(casualReads())).toEqual({ accepted: 0, duplicates: 5, rejected: [] });
    const window = frameKey(casualReads()[0]!, chatAliases(hub.db, "distill"));
    expect(window).not.toBe(guessed);
    expect(new Set(store.frames().map(frame => frame.key))).toEqual(new Set([window]));
    expect(store.day(date)?.needs_regen).toBe(1);

    const later = weChatMessage({ chat: friend, fromMe: true, at: "2026-12-10T12:21:00+08:00", shownTime: "2026-12-10 12:21", body: "我马上到门口了" });
    expect(hub.db.ingest([later]).accepted).toBe(1);
    const drafts = (store.dayView(date, { now })?.drafts ?? []) as { record_ids: string[] }[];
    expect(drafts.find(draft => draft.record_ids.includes(later.id))?.record_ids).toContain(exported[5]!.id);
  } finally { hub.cleanup(); }
});

test("这个版本之前存下的转发，打开数据库时补认一次", () => {
  const hub = setup();
  try {
    const raw = hub.db as unknown as { insertStoredRecord(record: StoredRecord): void };
    for (const record of [...casualReads(), ...casualExport("Grove")]) raw.insertStoredRecord({ ...record, redactions: 0, t_received: record.t_start });
    expect(nameOf(WECHAT_ANDROID_APP, "Grove", hub)).toBe("Grove");
    learnForwardedChatLinks(hub.db);
    expect(nameOf(WECHAT_ANDROID_APP, "Grove", hub)).toBe(friend);
  } finally { hub.cleanup(); }
});

test("窗口里出现过的名字不改并；朋友转来几条群公告也不会把单聊并进群", () => {
  const hub = setup();
  try {
    const group = "合成苗圃群";
    const notices = ["本周六上午九点在苗圃门口集合开会", "请大家带好手套和水壶不要迟到", "下雨的话改到下周日同一时间"];
    expect(hub.db.ingest(Array.from({ length: 9 }, (_, i) => weChatMessage({
      chat: group, sender: `成员${i}`, at: `2026-12-10T10:0${i}:00+08:00`, body: i % 4 === 0 ? notices[i / 4]! : `第${i}位成员的回复内容各不相同`,
    }))).accepted).toBe(9);
    const relayed = [
      android({ chat: "Grove", sender: "Grove", at: "2026-12-10T10:30:00+08:00", body: "你看下群里的通知" }),
      ...notices.map((body, i) => android({ chat: "Grove", sender: "Grove", at: `2026-12-10T10:3${i + 1}:00+08:00`, body })),
      android({ chat: "Grove", fromMe: true, at: "2026-12-10T10:35:00+08:00", body: "收到我周六过去" }),
    ];
    expect(matchWeChatChat(hub.db, { messages: relayed.map(r => ({ sender: "Grove", t: Date.parse(r.t_start), body: r.body })) }, false).chat).toBeNull();
    expect(hub.db.ingest(relayed).accepted).toBe(5);
    expect(nameOf(WECHAT_ANDROID_APP, "Grove", hub)).toBe("Grove");

    expect(hub.db.ingest([weChatMessage({ chat: "合成温室群", at: "2026-12-10T12:00:00+08:00", body: "温室今天浇过水了" })]).accepted).toBe(1);
    expect(hub.db.ingest(casualReads()).accepted).toBe(5);
    expect(hub.db.ingest(casualExport("合成温室群")).accepted).toBe(6);
    expect(nameOf(WECHAT_ANDROID_APP, "合成温室群", hub)).toBe("合成温室群");
  } finally { hub.cleanup(); }
});

function fixtureWithSensitivity<T extends { sensitivity?: string }>(record: T): T {
  return { ...record, sensitivity: "private" };
}
