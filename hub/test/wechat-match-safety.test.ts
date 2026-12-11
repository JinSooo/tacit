import { expect, test } from "bun:test";
import { ANDROID_WECHAT_SOURCE, WECHAT_DESKTOP_APP } from "../../packages/record/desktop-sources.ts";
import { ulid } from "../../packages/record/index.ts";
import { chatAliases } from "../src/chat-aliases.ts";
import { closingReview, type PolishedSegment } from "../src/distill/day-review.ts";
import { localDayStartAt } from "../src/local-date.ts";
import { chatMessage, matchWeChatChat, sameText } from "../src/wechat-match.ts";
import { setup, weChatMessage } from "./helpers.ts";

// 2026-12-11 review of the cross-device WeChat matching: each case below used to drop a real message, merge two
// chats, or show a private chat's name. All data is made up.
type Message = Parameters<typeof weChatMessage>[0];
const android = (overrides: Message = {}) => weChatMessage({ source: ANDROID_WECHAT_SOURCE, device: "android-demo", ...overrides });
const macForward = (overrides: Message = {}) => weChatMessage({ imported: true, ...overrides });
const at = (time: string, day = "10") => `2026-12-${day}T${time}:00+08:00`;
const counts = (accepted: number, duplicates: number) => ({ accepted, duplicates, rejected: [] });
const links = (hub: ReturnType<typeof setup>) => hub.db.db.prepare("SELECT app,chat,target FROM wechat_chat_links").all();

test("库里一句“好的”只抵一次：之后读窗口读到的同句新回复照收，同一条重发仍算重复", () => {
  const hub = setup();
  try {
    const first = android({ fromMe: true, at: at("10:00"), body: "好的" });
    expect(hub.db.ingest([first])).toEqual(counts(1, 0));
    const copy = weChatMessage({ fromMe: true, at: at("10:00"), body: "好的" });
    expect(hub.db.ingest([copy])).toEqual(counts(0, 1));
    expect(hub.db.ingest([weChatMessage({ fromMe: true, at: at("10:25"), body: "好的" })])).toEqual(counts(1, 0));
    expect(hub.db.ingest([weChatMessage({ fromMe: true, at: at("10:55"), body: "好的" })])).toEqual(counts(1, 0));
    // The window reader sends the same read again after a restart, even after the message it matched is deleted.
    expect(hub.db.ingest([{ ...copy, id: ulid() }])).toEqual(counts(0, 1));
    expect(hub.db.deleteMany([first.id])).toBe(1);
    expect(hub.db.ingest([{ ...copy, id: ulid() }])).toEqual(counts(0, 1));
  } finally { hub.cleanup(); }
});

test("只差一个字的那句在两边读到的边上时两句都留：可能是改过的说法", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      weChatMessage({ at: at("10:00"), sender: "苗圃老周", body: "下周的苗圃开放日安排在周六上午" }),
      weChatMessage({ at: at("10:01"), sender: "苗圃老周", body: "集合地点在北门停车场" }),
    ]).accepted).toBe(2);
    const corrected = android({ at: at("10:02"), sender: "Grove", body: "集合地点在南门停车场" });
    expect(hub.db.ingest([android({ at: at("10:00"), sender: "Grove", body: "下周的苗圃开放日安排在周六上午" }), corrected]))
      .toEqual(counts(1, 1));
    expect(hub.db.stored(corrected.id)?.body).toBe("集合地点在南门停车场");
  } finally { hub.cleanup(); }
});

test("隔天的同句不给另一天的近似句作证", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      weChatMessage({ at: at("10:00", "09"), body: "下周苗圃开放日的报名表已经发到群里了" }),
      weChatMessage({ at: at("10:00", "11"), body: "合成预定北门集合" }),
    ]).accepted).toBe(2);
    const corrected = android({ at: at("10:00", "11"), body: "合成预定南门集合" });
    expect(hub.db.ingest([android({ at: at("10:00", "09"), body: "下周苗圃开放日的报名表已经发到群里了" }), corrected]))
      .toEqual(counts(1, 1));
    expect(hub.db.stored(corrected.id)).not.toBeNull();
  } finally { hub.cleanup(); }
});

test("只有截图识字会读错字；数字、正负号和小数点不同就是两句话", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      macForward({ at: at("10:00"), body: "下周的苗圃开放日安排在周六上午" }),
      macForward({ at: at("10:01"), body: "本次预算5000元" }),
    ]).accepted).toBe(2);
    expect(hub.db.ingest([
      android({ at: at("10:00"), body: "下周的苗圃开放日安排在周六上午" }),
      android({ at: at("10:05"), body: "本次预算8000元" }),
    ])).toEqual(counts(1, 1));
    expect(hub.db.ingest([weChatMessage({ fromMe: true, at: at("11:00"), body: "预算+5000" })]).accepted).toBe(1);
    expect(hub.db.ingest([android({ fromMe: true, at: at("11:05"), body: "预算-5000" })])).toEqual(counts(1, 0));
    expect(hub.db.ingest([android({ fromMe: true, at: at("11:06"), body: "单价10.00" })]).accepted).toBe(1);
    expect(hub.db.ingest([weChatMessage({ fromMe: true, at: at("11:07"), body: "单价1000" })])).toEqual(counts(1, 0));

    const read = (body: string, screen: boolean) => chatMessage(0, 0, "苗圃老周", body, screen);
    expect(sameText(read("集合地点在北门停车场", false), read("集合地点在南门停车场", false))).toBeNull();
    expect(sameText(read("集合地点在北门停车场", true), read("集合地点在南门停车场", false))).toBe("near");
    const long = "甲乙丙丁戊己庚辛壬癸".repeat(2000);
    expect(sameText(read(long, true), read("子" + long.slice(1), false))).toBeNull();
  } finally { hub.cleanup(); }
});

test("群里不同的人发同一句话不算重复", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([weChatMessage({ at: at("10:01"), sender: "示例乙", body: "收到，周六上午九点准时到苗圃" })]).accepted).toBe(1);
    expect(hub.db.ingest([android({ at: at("10:05"), sender: "示例丙", body: "收到，周六上午九点准时到苗圃" })])).toEqual(counts(1, 0));

    expect(hub.db.ingest([
      weChatMessage({ at: at("11:00"), sender: "示例甲", body: "下周的苗圃开放日安排在周六上午" }),
      weChatMessage({ at: at("11:01"), sender: "示例乙", body: "收到" }),
    ]).accepted).toBe(2);
    const reply = android({ at: at("11:02"), sender: "示例丙", body: "收到" });
    expect(hub.db.ingest([android({ at: at("11:00"), sender: "示例甲", body: "下周的苗圃开放日安排在周六上午" }), reply]))
      .toEqual(counts(1, 1));
    expect(hub.db.stored(reply.id)).not.toBeNull();
  } finally { hub.cleanup(); }
});

test("同一批里被拒收的记录不拿来比，合法的那条照存", () => {
  const hub = setup();
  try {
    const refused = android({ fromMe: true, at: at("10:00"), body: "非常重要的一条消息千万别丢" });
    delete (refused as { source_ref?: string }).source_ref;
    const window = weChatMessage({ fromMe: true, at: at("10:00"), body: "非常重要的一条消息千万别丢" });
    const result = hub.db.ingest([refused, window]);
    expect(result).toMatchObject({ accepted: 1, duplicates: 0 });
    expect(result.rejected).toHaveLength(1);
    expect(hub.db.stored(window.id)).not.toBeNull();
    expect(hub.db.db.prepare("SELECT COUNT(*) n FROM wechat_copies").get()).toEqual({ n: 0 });
  } finally { hub.cleanup(); }
});

test("库里不知道是谁发的、或没有聊天名的旧记录不参与比对，也不让入库出错", () => {
  const hub = setup();
  try {
    const unknown = weChatMessage();
    delete unknown.context!.extra!.from_me;
    expect(hub.db.ingest([unknown]).accepted).toBe(1);
    expect(hub.db.ingest([macForward()])).toEqual(counts(1, 0));

    const nameless = macForward({ at: at("12:00"), body: "苗圃明天布展" });
    delete (nameless.context as { chat?: string }).chat;
    expect(hub.db.ingest([nameless]).accepted).toBe(1);
    expect(hub.db.ingest([weChatMessage({ at: at("12:00"), body: "苗圃明天布展" })])).toEqual(counts(1, 0));
  } finally { hub.cleanup(); }
});

const lines = ["苗圃东侧的苗床今天全部换好土了", "西边的豆架下午由小禾负责搭起来", "育苗盘明天一早统一搬进二号棚"];

test("同一批里窗口读到过的名字不被并走，两个聊天都对得上时不猜", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      ...lines.map((body, i) => weChatMessage({ chat: "合成苗圃群", at: at(`10:0${i}`), body })),
      weChatMessage({ chat: "合成志愿者群", at: at("10:04"), body: "周六的志愿者名单已经排好了" }),
      ...lines.map((body, i) => android({ chat: "合成志愿者群", at: at(`10:0${i}`), body })),
    ])).toEqual(counts(7, 0));
    expect(links(hub)).toEqual([]);
    expect(chatAliases(hub.db).name(WECHAT_DESKTOP_APP, "合成志愿者群")).toBe("合成志愿者群");
  } finally { hub.cleanup(); }

  const tie = setup();
  try {
    expect(tie.db.ingest(lines.map((body, i) => android({ chat: "Grove", at: at(`10:0${i}`), body }))).accepted).toBe(3);
    expect(tie.db.ingest([
      ...lines.map((body, i) => weChatMessage({ chat: "合成苗圃群", at: at(`10:0${i}`), body })),
      ...lines.map((body, i) => weChatMessage({ chat: "合成温室群", at: at(`10:0${i}`), body })),
    ])).toEqual(counts(6, 0));
    expect(links(tie)).toEqual([]);
  } finally { tie.cleanup(); }
});

test("整批都是重复时，转发存的名字也能搜到、显示窗口里的名字", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(lines.map((body, i) => weChatMessage({ chat: "合成窗口名", at: at(`10:0${i}`), body }))).accepted).toBe(3);
    expect(hub.db.ingest(lines.map((body, i) => android({ chat: "合成导出名", at: at(`10:0${i}`), body })))).toEqual(counts(0, 3));
    expect(chatAliases(hub.db).variants("合成导出名")).toContain("合成窗口名");
  } finally { hub.cleanup(); }

  const reversed = setup();
  try {
    // The window name was used once before for an export, and every window read of it turned out to be a copy.
    expect(reversed.db.ingest([android({ chat: "合成窗口名", at: at("10:00", "03"), body: "上周的苗圃排班表" })]).accepted).toBe(1);
    expect(reversed.db.ingest(lines.map((body, i) => android({ chat: "合成猜测名", at: at(`10:0${i}`), body }))).accepted).toBe(3);
    expect(reversed.db.ingest(lines.map((body, i) => weChatMessage({ chat: "合成窗口名", at: at(`10:0${i}`), body }))))
      .toEqual(counts(0, 3));
    const aliases = chatAliases(reversed.db);
    expect([aliases.name(WECHAT_DESKTOP_APP, "合成猜测名"), aliases.name(WECHAT_DESKTOP_APP, "合成窗口名")]).toEqual(["合成窗口名", "合成窗口名"]);
  } finally { reversed.cleanup(); }
});

test("转发隔了几天也合起来算对上的句数", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      ...lines.slice(0, 2).map((body, i) => weChatMessage({ chat: "合成苗圃群", at: at(`10:0${i}`, "03"), body })),
      ...lines.slice(1).map((body, i) => weChatMessage({ chat: "合成苗圃群", at: at(`10:0${i}`), body })),
    ]).accepted).toBe(4);
    expect(hub.db.ingest([
      ...lines.slice(0, 2).map((body, i) => android({ chat: "Grove", at: at(`10:0${i}`, "03"), body })),
      ...lines.slice(1).map((body, i) => android({ chat: "Grove", at: at(`10:0${i}`), body })),
    ])).toEqual(counts(0, 4));
    expect(links(hub)).toEqual([{ app: WECHAT_DESKTOP_APP, chat: "Grove", target: "合成苗圃群" }]);
  } finally { hub.cleanup(); }
});

test("改了聊天名的已润色片段重新润色", () => {
  const hub = setup();
  try {
    const friend = "C示例小禾";
    const exported = [
      android({ chat: "Grove", sender: "Grove", at: at("12:05"), body: "在吗" }),
      android({ chat: "Grove", sender: "Grove", at: at("12:06"), body: "晚上一起吃饭" }),
      android({ chat: "Grove", fromMe: true, at: at("12:07"), body: "好啊几点" }),
      android({ chat: "Grove", sender: "Grove", at: at("12:11"), body: "七点老地方" }),
      android({ chat: "Grove", fromMe: true, at: at("12:12"), body: "行" }),
    ];
    expect(hub.db.ingest(exported).accepted).toBe(5);
    const start = localDayStartAt(Date.parse(at("12:05"))), end = localDayStartAt(Date.parse(at("12:05")), 1);
    const plan = closingReview(hub.db, start, end, null);
    expect(plan.ready.length).toBeGreaterThan(0);
    const polished: PolishedSegment[] = plan.ready.map(({ snapshot: { pending: _pending, ...snapshot } }) =>
      ({ ...snapshot, outcome: "polished" }));
    const detail = { summary: null, timeline: [], items: [], cutoff: new Date(end).toISOString(), record_ids: [],
      omitted_record_ids: [], polished_segments: polished };
    expect(closingReview(hub.db, start, end, detail).preserved).toHaveLength(polished.length);

    expect(hub.db.ingest([
      weChatMessage({ chat: friend, sender: friend, at: at("12:04"), body: "在吗" }),
      weChatMessage({ chat: friend, sender: friend, at: at("12:04"), body: "晚上一起吃饭" }),
      weChatMessage({ chat: friend, fromMe: true, at: at("12:04"), body: "好啊几点" }),
      weChatMessage({ chat: friend, sender: friend, at: at("12:10"), body: "七点老地方" }),
    ])).toEqual(counts(0, 4));
    const after = closingReview(hub.db, start, end, detail);
    expect(after.preserved).toHaveLength(0);
    expect(after.ready.length).toBeGreaterThan(0);
  } finally { hub.cleanup(); }
});

test("手机问群名时，私密聊天的名字和内容都不拿来回答", () => {
  const hub = setup();
  try {
    const secret = ["今天下午三点在会议室讨论估值方案", "财务模型我已经发到加密邮箱了", "明早九点前把最终报价确认下来"];
    expect(hub.db.ingest(secret.map((body, i) => ({
      ...weChatMessage({ chat: "合成机密项目群", sender: "示例乙", at: at(`10:0${i}`), body }), sensitivity: "private" as const,
    }))).accepted).toBe(3);
    expect(hub.db.ingest([
      ...secret.map((body, i) => android({ chat: "Grove", sender: "Grove", at: at(`10:0${i}`), body })),
      android({ chat: "Grove", sender: "Grove", at: at("10:05"), body: "另外帮我带两杯咖啡回来" }),
    ]).accepted).toBe(4);
    expect(links(hub)).toEqual([]);
    const asked = [{ sender: "Grove", t: Date.parse(at("10:05")), body: "另外帮我带两杯咖啡回来" },
      ...secret.map((body, i) => ({ sender: "Grove", t: Date.parse(at(`10:0${i}`)), body }))];
    expect(matchWeChatChat(hub.db, { messages: asked }, false).chat).not.toBe("合成机密项目群");
  } finally { hub.cleanup(); }

  const spelled = setup();
  try {
    // The private read is the accessibility one, so in the full alias index its spelling names the chat.
    expect(spelled.db.ingest([
      { ...weChatMessage({ chat: "合成机密群", sender: "示例乙", method: "ax", at: at("10:00"), body: "会议室在三楼东侧走廊尽头" }), sensitivity: "private" as const },
      weChatMessage({ chat: "合成机密君", sender: "示例乙", at: at("10:00"), body: "会议室在三楼东侧走廊尽头" }),
      weChatMessage({ chat: "合成机密君", sender: "示例乙", at: at("10:01"), body: "大家准时到场不要迟到" }),
    ]).accepted).toBe(3);
    expect(chatAliases(spelled.db).name(WECHAT_DESKTOP_APP, "合成机密君")).toBe("合成机密群");
    const asked = [{ sender: "示例乙", t: Date.parse(at("10:00")), body: "会议室在三楼东侧走廊尽头" },
      { sender: "示例乙", t: Date.parse(at("10:01")), body: "大家准时到场不要迟到" }];
    expect(matchWeChatChat(spelled.db, { messages: asked }, false).chat).toBe("合成机密君");
  } finally { spelled.cleanup(); }
});

test("手机问群名的消息跨了很久，也只按各自前后一小时去比", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(lines.map((body, i) => weChatMessage({ chat: "合成苗圃群", at: at(`10:0${i}`), body }))).accepted).toBe(3);
    const messages = [{ sender: "示例甲", t: 0, body: "很久以前的一句话" },
      ...lines.map((body, i) => ({ sender: "示例甲", t: Date.parse(at(`10:0${i}`)), body }))];
    expect(matchWeChatChat(hub.db, { messages }, false)).toEqual({ chat: "合成苗圃群", speakers: { 示例甲: "other" } });
  } finally { hub.cleanup(); }
});
