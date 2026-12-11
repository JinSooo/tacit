import { expect, test } from "bun:test";
import { ANDROID_WECHAT_SOURCE, WECHAT_DESKTOP_APP } from "../../packages/record/desktop-sources.ts";
import { ulid } from "../../packages/record/index.ts";
import { chatAliases } from "../src/chat-aliases.ts";
import { closingReview, type PolishedSegment } from "../src/distill/day-review.ts";
import { frameView } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { HubDB } from "../src/db.ts";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import { publicRecord } from "../src/record-catalog.ts";
import { createHandler } from "../src/server.ts";
import { chatMessage, matchWeChatChat, sameText } from "../src/wechat-match.ts";
import { fixture, setup, weChatMessage } from "./helpers.ts";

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
      weChatMessage({ at: at("09:59"), fromMe: true, body: "我来报个名" }),
      weChatMessage({ at: at("10:00"), sender: "苗圃老周", body: "下周的苗圃开放日安排在周六上午" }),
      weChatMessage({ at: at("10:01"), sender: "苗圃老周", body: "集合地点在北门停车场" }),
    ]).accepted).toBe(3);
    const corrected = android({ at: at("10:02"), sender: "Grove", body: "集合地点在南门停车场" });
    expect(hub.db.ingest([android({ at: at("09:59"), fromMe: true, body: "我来报个名" }),
      android({ at: at("10:00"), sender: "Grove", body: "下周的苗圃开放日安排在周六上午" }), corrected]))
      .toEqual(counts(1, 2));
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

test("撤销转发归并后片段分开，同批转发和开库补认都尊重否决", async () => {
  const hub = setup();
  try {
    const saved = "合成转发 小名", target = "合成苗圃窗口";
    const time = Date.parse(at("10:00")), date = localDateString(time);
    const window = lines.map((body, i) => weChatMessage({ chat: target, at: at(`10:0${i}`), body }));
    const exported = android({ chat: saved, at: at("10:03"), body: "浇水壶放回工具箱了" });
    expect(hub.db.ingest(window)).toEqual(counts(3, 0));
    const forwarded = (day = "10", occurrence = 0) => lines.map((body, i) => android({ chat: saved, at: at(`10:0${i}`, day), body, occurrence }));
    expect(hub.db.ingest([...forwarded(), exported])).toEqual(counts(1, 3));
    expect(chatAliases(hub.db).name(WECHAT_DESKTOP_APP, saved)).toBe(target);

    const store = new DistillStore(hub.db);
    store.persistFrames(time - 1, time + 60 * 60_000, time + 60 * 60_000);
    const key = (name: string) => `chat:${WECHAT_DESKTOP_APP}:${name.replaceAll(" ", "")}`;
    expect(store.frames()).toMatchObject([{ key: key(target), record_ids: [...window.map(row => row.id), exported.id] }]);
    store.upsertDay({ date, needs_regen: 0 });

    const host = "127.0.0.1:20368";
    const handle = createHandler({ db: hub.db, token: hub.config.token, port: 20368, settings: { dataDir: hub.dir, env: {} } });
    const request = (id: string, body?: object) => handle(new Request(`http://${host}/v1/records/${id}/wechat-chat-link`, {
      method: body ? "POST" : "GET", headers: { host, authorization: `Bearer ${hub.config.token}`, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    }));
    const link = await request(exported.id);
    expect(link.status).toBe(200);
    expect(await link.json()).toEqual({ link: { chat: saved, target } });
    expect(await (await request(window[0]!.id)).json()).toEqual({ link: null });
    expect((await request(exported.id, { target: "合成确认过期" })).status).toBe(409);
    expect((await request(exported.id, { target })).status).toBe(200);
    expect((await request(exported.id, { target })).status).toBe(200);
    expect(await (await request(exported.id)).json()).toEqual({ link: null });
    expect(links(hub)).toEqual([]);
    expect(chatAliases(hub.db).name(WECHAT_DESKTOP_APP, saved)).toBe(saved);
    expect(store.frames()).toMatchObject([
      { key: key(target), record_ids: window.map(row => row.id) },
      { key: key(saved), record_ids: [exported.id] },
    ]);
    expect(store.day(date)?.needs_regen).toBe(1);
    expect(hub.db.stored(exported.id)).toMatchObject({ body: exported.body, context: exported.context });

    expect(hub.db.ingest(forwarded("10", 1))).toEqual(counts(3, 0));
    expect(links(hub)).toEqual([]);
    // Exercise the actual upgrade pass, using the stored matches from the new upload.
    hub.db.db.exec("DELETE FROM wechat_chat_link_runs WHERE name='forwarded-chat-links'");
    hub.db.close();
    hub.db = new HubDB(hub.file, hub.config.dbKey);
    expect(links(hub)).toEqual([]);
    expect(chatAliases(hub.db).name(WECHAT_DESKTOP_APP, saved)).toBe(saved);

    const another = "合成温室窗口";
    expect(hub.db.ingest(lines.map((body, i) => weChatMessage({ chat: another, at: at(`10:0${i}`, "11"),
      shownTime: "2026-12-11 10:00", body })))).toEqual(counts(3, 0));
    expect(hub.db.ingest(forwarded("11"))).toEqual(counts(0, 3));
    expect(links(hub)).toEqual([{ app: WECHAT_DESKTOP_APP, chat: "合成转发小名", target: another }]);
  } finally { hub.cleanup(); }
});

test("整理别名用公开写法给混合组命名，仍合并全私密组的写法", () => {
  const hub = setup();
  try {
    const names = ["合成苗圃君", "合成苗圃群", "合成温室君", "合成温室群"];
    const records = names.map((chat, i) => ({
      ...weChatMessage({ chat, method: i % 2 ? "ax" : "ocr", body: lines[Math.floor(i / 2)]! }),
      sensitivity: i === 0 ? "normal" as const : "private" as const,
    }));
    expect(hub.db.ingest(records).accepted).toBe(4);
    const namesIn = (scope: "distill" | "raw") => names.map(name => chatAliases(hub.db, scope).name(WECHAT_DESKTOP_APP, name));
    expect(namesIn("raw")).toEqual([names[1], names[1], names[3], names[3]]);
    expect(namesIn("distill")).toEqual([names[0], names[0], names[3], names[3]]);
    const legacy = { id: ulid(), key: `chat:${WECHAT_DESKTOP_APP}:${names[1]}`, record_ids: records.slice(0, 2).map(record => record.id),
      t_start_ms: Date.parse(at("10:00")), t_end_ms: Date.parse(at("10:01")), chars: 30, private: 1, status: "new" as const };
    const display = () => frameView(new DistillStore(hub.db), legacy, { maxRecords: 10, excerpt: () => 100 }).key;
    expect(display()).toBe(`chat:${WECHAT_DESKTOP_APP}:${names[0]}`);
    expect(hub.db.ingest([privately(records[0]!)]).accepted).toBe(1);
    expect(namesIn("distill")).toEqual(namesIn("raw"));
    expect(display()).toBe(legacy.key);
  } finally { hub.cleanup(); }
});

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

// Second review round (2026-12-11): what the first round of fixes still let through.
const privately = (record: { id: string; device: string; body: string; t_start: string }) => fixture({
  device: record.device, source: "manual.correction", capture: { method: "manual" }, corrects: record.id,
  body: record.body, t_start: record.t_start, sensitivity: "private",
});

test("同一批里还没存下的那条也只抵一次；没有稳定键的读窗口消息同样只抵一次", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([android(), weChatMessage({ at: at("09:20") }), weChatMessage({ at: at("10:40") })])).toEqual(counts(2, 1));
  } finally { hub.cleanup(); }

  const keyless = setup();
  try {
    expect(keyless.db.ingest([android()]).accepted).toBe(1);
    const first = weChatMessage(), second = weChatMessage({ at: at("10:07") });
    delete (first as { source_ref?: string }).source_ref;
    delete (second as { source_ref?: string }).source_ref;
    expect(keyless.db.ingest([first])).toEqual(counts(0, 1));
    expect(keyless.db.ingest([second])).toEqual(counts(1, 0));
  } finally { keyless.cleanup(); }
});

test("微信消息和别的记录在同一批里：同号的照常算重复，后面的修正能指向前面的微信消息", () => {
  const hub = setup();
  try {
    const message = weChatMessage();
    expect(hub.db.ingest([message, fixture({ source: "manual.note", id: message.id })])).toEqual(counts(1, 1));
    const root = android({ body: "苗圃明天布展" }), edit = fixture({ device: root.device, source: "manual.correction", capture: { method: "manual" }, corrects: root.id });
    expect(hub.db.ingest([root, edit], root.device)).toEqual(counts(2, 0));
  } finally { hub.cleanup(); }
});

test("同两条窗口消息被两段转发都对上时只算两条，不够并名", () => {
  const hub = setup();
  try {
    const pair = ["今天一起在苗圃东门签到", "完成后把苗盘放回木架"];
    expect(hub.db.ingest(pair.map(body => weChatMessage({ chat: "合成东组", body }))).accepted).toBe(2);
    expect(hub.db.ingest(["09:20", "10:40"].flatMap(time => pair.map(body => android({ chat: "合成西组", at: at(time), body })))))
      .toEqual(counts(4, 0));
    expect(links(hub)).toEqual([]);
  } finally { hub.cleanup(); }
});

test("省掉开头 0 的小数也是不同的数", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([weChatMessage({ fromMe: true, body: "浓度.5%" })]).accepted).toBe(1);
    expect(hub.db.ingest([android({ fromMe: true, body: "浓度5%" })])).toEqual(counts(1, 0));
  } finally { hub.cleanup(); }
});

test("后来改成私密的消息：认群名不再用它的名字，公开的转发也不再拿它判重", () => {
  const hub = setup();
  try {
    const exact = weChatMessage({ chat: "合成机密群", sender: "示例乙", method: "ax", at: at("10:00"), body: "会议室在三楼东侧走廊尽头" });
    expect(hub.db.ingest([exact,
      weChatMessage({ chat: "合成机密君", sender: "示例乙", at: at("10:00"), body: "会议室在三楼东侧走廊尽头" }),
      weChatMessage({ chat: "合成机密君", sender: "示例乙", at: at("10:01"), body: "大家准时到场不要迟到" }),
    ]).accepted).toBe(3);
    const asked = [{ sender: "示例乙", t: Date.parse(at("10:00")), body: "会议室在三楼东侧走廊尽头" },
      { sender: "示例乙", t: Date.parse(at("10:01")), body: "大家准时到场不要迟到" }];
    expect(matchWeChatChat(hub.db, { messages: asked }, false).chat).toBe("合成机密群");
    expect(hub.db.ingest([privately(exact)]).accepted).toBe(1);
    expect(matchWeChatChat(hub.db, { messages: asked }, false).chat).toBe("合成机密君");

    const mine = weChatMessage({ fromMe: true, at: at("12:00"), body: "好的明天见面再聊这个" });
    expect(hub.db.ingest([mine, privately(mine)]).accepted).toBe(2);
    expect(hub.db.ingest([android({ fromMe: true, at: at("12:00"), body: "好的明天见面再聊这个" })])).toEqual(counts(1, 0));
  } finally { hub.cleanup(); }
});

test("并名的目标名字只取公开记录里的写法", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      { ...weChatMessage({ chat: "合成机密群", method: "ax", at: at("10:00"), body: lines[0] }), sensitivity: "private" as const },
      ...lines.map((body, i) => weChatMessage({ chat: "合成机密君", at: at(`10:0${i}`), body })),
    ]).accepted).toBe(4);
    expect(chatAliases(hub.db).name(WECHAT_DESKTOP_APP, "合成机密君")).toBe("合成机密群");
    expect(hub.db.ingest(lines.map((body, i) => android({ chat: "Grove", at: at(`10:0${i}`), body })))).toEqual(counts(0, 3));
    expect(links(hub)).toEqual([{ app: WECHAT_DESKTOP_APP, chat: "Grove", target: "合成机密君" }]);
  } finally { hub.cleanup(); }
});

test("窗口读到过的聊天名，哪怕那次全是重复，之后也不被并到别的聊天", () => {
  const hub = setup();
  try {
    const seen = { chat: "合成红棚", at: at("10:00", "01"), body: "红棚今日第一次浇水完成" };
    expect(hub.db.ingest([android(seen)])).toEqual(counts(1, 0));
    expect(hub.db.ingest([weChatMessage(seen)])).toEqual(counts(0, 1));
    expect(hub.db.ingest(lines.map((body, i) => weChatMessage({ chat: "合成蓝棚", at: at(`10:0${i}`), body }))).accepted).toBe(3);
    expect(hub.db.ingest(lines.map((body, i) => android({ chat: "合成红棚", at: at(`10:0${i}`), body })))).toEqual(counts(3, 0));
    expect(links(hub)).toEqual([]);
  } finally { hub.cleanup(); }
});

test("这个版本之前润色好的片段，聊天改名后也重新润色", () => {
  const hub = setup();
  try {
    const exported = [
      android({ chat: "Grove", sender: "Grove", at: at("12:05"), body: "在吗" }),
      android({ chat: "Grove", sender: "Grove", at: at("12:06"), body: "晚上一起吃饭" }),
      android({ chat: "Grove", fromMe: true, at: at("12:07"), body: "好啊几点" }),
      android({ chat: "Grove", sender: "Grove", at: at("12:11"), body: "七点老地方" }),
    ];
    expect(hub.db.ingest(exported).accepted).toBe(4);
    const day = Date.parse(at("12:05")), start = localDayStartAt(day), end = localDayStartAt(day, 1);
    const plan = closingReview(hub.db, start, end, null);
    const polished = plan.ready.map(({ snapshot: { pending: _pending, activity: _activity, ...snapshot } }) =>
      ({ ...snapshot, outcome: "polished" as const }));
    const detail = { summary: null, timeline: [], items: [], cutoff: new Date(end).toISOString(), record_ids: [],
      omitted_record_ids: [], polished_segments: polished };
    hub.db.db.prepare("INSERT OR REPLACE INTO days(date,detail,needs_regen) VALUES(?,?,0)").run(localDateString(day), JSON.stringify(detail));
    expect(closingReview(hub.db, start, end, detail).preserved).toHaveLength(polished.length);

    const friend = "C示例小禾";
    expect(hub.db.ingest([
      weChatMessage({ chat: friend, sender: friend, at: at("12:04"), body: "在吗" }),
      weChatMessage({ chat: friend, sender: friend, at: at("12:04"), body: "晚上一起吃饭" }),
      weChatMessage({ chat: friend, fromMe: true, at: at("12:04"), body: "好啊几点" }),
      weChatMessage({ chat: friend, sender: friend, at: at("12:10"), body: "七点老地方" }),
    ])).toEqual(counts(0, 4));
    const stored = new DistillStore(hub.db).day(localDateString(day))!;
    expect(stored.needs_regen).toBe(1);
    expect(closingReview(hub.db, start, end, stored.detail as typeof detail).preserved).toHaveLength(0);
  } finally { hub.cleanup(); }
});

// Second review the same day: a pair that was itself in doubt vouched for its neighbour, an unmatched message on one
// side did not break a run, and a few kinds of marks or names made two different messages look the same.
const notice = "下周的苗圃开放日安排在周六上午";

test("两句都差一个字、又都在窗口读到的末尾时都留：可能是先后两条更正", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      weChatMessage({ sender: "苗圃老周", at: at("10:00"), body: notice }),
      weChatMessage({ sender: "苗圃老周", at: at("10:01"), body: "集合地点在北门停车场" }),
      weChatMessage({ sender: "苗圃老周", at: at("10:02"), body: "请统一穿蓝色马甲入场" }),
    ]).accepted).toBe(3);
    const place = android({ sender: "苗圃老周", at: at("10:01"), body: "集合地点在南门停车场" });
    const vest = android({ sender: "苗圃老周", at: at("10:02"), body: "请统一穿红色马甲入场" });
    expect(hub.db.ingest([android({ sender: "苗圃老周", at: at("10:00"), body: notice }), place, vest])).toEqual(counts(2, 1));
    expect(hub.db.stored(place.id)?.body).toBe("集合地点在南门停车场");
  } finally { hub.cleanup(); }
});

test("中间连着两句读错字、前后都对上时仍算同一段", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      weChatMessage({ sender: "苗圃老周", at: at("10:00"), body: notice }),
      weChatMessage({ sender: "苗圃老周", at: at("10:01"), body: "集合地点在北门亭车场" }),
      weChatMessage({ sender: "苗圃老周", at: at("10:02"), body: "请统一穿蓝色马申入场" }),
      weChatMessage({ sender: "苗圃老周", at: at("10:03"), body: "大家记得带好工作证件" }),
    ]).accepted).toBe(4);
    expect(hub.db.ingest([
      android({ sender: "苗圃老周", at: at("10:00"), body: notice }),
      android({ sender: "苗圃老周", at: at("10:01"), body: "集合地点在北门停车场" }),
      android({ sender: "苗圃老周", at: at("10:02"), body: "请统一穿蓝色马甲入场" }),
      android({ sender: "苗圃老周", at: at("10:03"), body: "大家记得带好工作证件" }),
    ])).toEqual(counts(0, 4));
  } finally { hub.cleanup(); }
});

test("作废的名字配对不给旁边那句错字作证", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      weChatMessage({ sender: "示例甲", at: at("10:00"), body: notice }),
      weChatMessage({ sender: "示例甲", at: at("10:01"), body: "集合地点在北门停车场" }),
      weChatMessage({ sender: "示例乙", at: at("10:02"), body: "收到好的" }),
    ]).accepted).toBe(3);
    const corrected = android({ sender: "示例甲", at: "2026-12-10T10:01:30+08:00", body: "集合地点在南门停车场" });
    expect(hub.db.ingest([
      android({ sender: "示例甲", at: at("10:00"), body: notice }), corrected,
      android({ sender: "示例丙", at: at("10:02"), body: "收到好的" }),
      android({ sender: "示例乙", at: at("10:03"), body: "我也去" }),
    ])).toEqual(counts(3, 1));
    expect(hub.db.stored(corrected.id)?.body).toBe("集合地点在南门停车场");
  } finally { hub.cleanup(); }
});

test("错字配对不给旁边名字不同的长句作证", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      weChatMessage({ sender: "示例乙", at: at("10:00"), body: "集合地点在北门停车场" }),
      weChatMessage({ sender: "示例乙", at: at("10:01"), body: "收到，周六上午九点准时到苗圃" }),
    ]).accepted).toBe(2);
    expect(hub.db.ingest([
      android({ sender: "示例丙", at: at("10:00"), body: "集合地点在南门停车场" }),
      android({ sender: "示例丙", at: at("10:01"), body: "收到，周六上午九点准时到苗圃" }),
    ])).toEqual(counts(2, 0));
  } finally { hub.cleanup(); }
});

test("只有一边有的消息夹在中间时，那句差一个字的不当成读错", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      weChatMessage({ sender: "示例甲", at: at("10:00"), body: notice }),
      weChatMessage({ sender: "示例甲", at: at("10:01"), body: "集合地点在北门停车场" }),
      weChatMessage({ sender: "示例甲", at: at("10:03"), body: "大家记得带工作证" }),
    ]).accepted).toBe(3);
    const corrected = android({ sender: "示例甲", at: at("10:02"), body: "集合地点在南门停车场" });
    expect(hub.db.ingest([
      android({ sender: "示例甲", at: at("10:00"), body: notice }),
      android({ sender: "示例甲", at: at("10:01"), body: "刚才发错门了撤回重发" }),
      corrected,
      android({ sender: "示例甲", at: at("10:02"), body: "以这条为准" }),
      android({ sender: "示例甲", at: at("10:03"), body: "大家记得带工作证" }),
    ])).toEqual(counts(3, 2));
    expect(hub.db.stored(corrected.id)?.body).toBe("集合地点在南门停车场");
  } finally { hub.cleanup(); }
});

test("转发先对上另一台设备的转发、再对窗口时，先配上的那条仍隔开前后", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      android({ sender: "示例甲", at: at("10:01"), body: "我先核对一下园区通知" }),
      weChatMessage({ sender: "示例甲", at: at("10:00"), body: notice }),
      weChatMessage({ sender: "示例甲", at: at("10:01"), body: "集合地点在北门停车场" }),
      weChatMessage({ sender: "示例甲", at: at("10:03"), body: "大家记得带工作证" }),
    ]).accepted).toBe(4);
    const corrected = macForward({ sender: "示例甲", at: at("10:02"), body: "集合地点在南门停车场" });
    expect(hub.db.ingest([
      macForward({ sender: "示例甲", at: at("10:00"), body: notice }),
      macForward({ sender: "示例甲", at: at("10:01"), body: "我先核对一下园区通知" }),
      corrected,
      macForward({ sender: "示例甲", at: at("10:03"), body: "大家记得带工作证" }),
    ])).toEqual(counts(1, 3));
    expect(hub.db.stored(corrected.id)?.body).toBe("集合地点在南门停车场");
  } finally { hub.cleanup(); }
});

test("货币、算式、带空格的正负号、问号和感叹号不同就是两句", () => {
  for (const [stored, incoming] of [["报价$100", "报价¥100"], ["比例3/4", "比例3*4"], ["调整 - 500", "调整 + 500"],
    ["明天去？", "明天去！"]]) {
    const hub = setup();
    try {
      expect(hub.db.ingest([weChatMessage({ fromMe: true, at: at("10:00"), body: stored! })]).accepted).toBe(1);
      expect(hub.db.ingest([android({ fromMe: true, at: at("10:05"), body: incoming! })])).toEqual(counts(1, 0));
      expect(hub.db.ingest([android({ fromMe: true, at: at("10:00"), body: stored! })])).toEqual(counts(0, 1));
    } finally { hub.cleanup(); }
  }
});

test("有一边没写发送人的，不当成同一个人", () => {
  let hub = setup();
  try {
    expect(hub.db.ingest([weChatMessage({ sender: "   ", at: at("10:00"), body: "好" })]).accepted).toBe(1);
    expect(hub.db.ingest([android({ sender: "", at: at("10:05"), body: "好" })])).toEqual(counts(1, 0));
  } finally { hub.cleanup(); }
  hub = setup();
  try {
    const unnamed = weChatMessage({ at: at("10:00"), body: "收到，周六上午九点准时到苗圃" });
    delete unnamed.context!.extra!.sender;
    expect(hub.db.ingest([unnamed]).accepted).toBe(1);
    expect(hub.db.ingest([android({ sender: "示例丙", at: at("10:05"), body: "收到，周六上午九点准时到苗圃" })])).toEqual(counts(1, 0));
    expect(hub.db.ingest([weChatMessage({ fromMe: true, at: at("10:10"), body: "好的我也到" }),
      android({ fromMe: true, at: at("10:10"), body: "好的我也到" })])).toEqual(counts(1, 1));
  } finally { hub.cleanup(); }
});

test("私密转发名不当公开聊天的别名；只看公开记录的搜索不借私密聊天名命中", () => {
  let hub = setup();
  try {
    expect(hub.db.ingest(lines.map((body, i) => weChatMessage({ chat: "公开日常群", sender: "示例乙", at: at(`10:0${i}`), body })))
      .accepted).toBe(3);
    expect(hub.db.ingest(lines.map((body, i) => android({ chat: "合成私密备忘名", sender: "Grove", at: at(`10:0${i}`), body }))))
      .toEqual(counts(0, 3));
    expect(chatAliases(hub.db, "public").variants("公开日常群")).toContain("合成私密备忘名");
    expect(hub.db.ingest([{ ...android({ chat: "合成私密备忘名", sender: "Grove", at: at("10:10"), body: "仅私密内容" }),
      sensitivity: "private" as const }]).accepted).toBe(1);
    expect(chatAliases(hub.db, "raw").variants("公开日常群")).toContain("合成私密备忘名");
    expect(chatAliases(hub.db, "public").variants("公开日常群")).not.toContain("合成私密备忘名");
    expect(chatAliases(hub.db, "distill").variants("公开日常群")).not.toContain("合成私密备忘名");
  } finally { hub.cleanup(); }
  hub = setup();
  try {
    expect(hub.db.ingest([
      { ...weChatMessage({ chat: "合成机密群", method: "ax", at: at("10:00"), body: "会议室在三楼东侧走廊尽头" }), sensitivity: "private" as const },
      weChatMessage({ chat: "合成机密君", at: at("10:00"), body: "会议室在三楼东侧走廊尽头" }),
    ]).accepted).toBe(2);
    const view = (q: string) => hub.db.list(new URLSearchParams({ q }), { recordFilter: publicRecord, publicAliasesOnly: true })
      .records.map(record => record.context?.chat);
    expect(view("合成机密君")).toEqual(["合成机密君"]);
    expect(view("合成机密群")).toEqual([]);
  } finally { hub.cleanup(); }
});

// Third review the same day: removed or skipped messages still made their neighbours look adjacent, a gap on the
// stored side went unchecked, a note in the upload let a link through, and two caches missed a reused rowid.

test("上一版建的副本表升级后照常打开，旧记录保留", () => {
  const hub = setup();
  try {
    hub.db.db.exec(`DROP TABLE wechat_copies; CREATE TABLE wechat_copies(source TEXT NOT NULL, source_ref TEXT NOT NULL,
      record_id TEXT NOT NULL, forward INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(source,source_ref));
      INSERT INTO wechat_copies VALUES('mac.wechat','fp:old','01J0000000000000000000000A',0,'2026-12-11T00:00:00Z');`);
    hub.db.close();
    hub.db = new HubDB(hub.file, hub.config.dbKey);
    expect(hub.db.db.prepare("SELECT source_ref,app,chat FROM wechat_copies").all())
      .toEqual([{ source_ref: "fp:old", app: null, chat: null }]);
  } finally { hub.cleanup(); }
});

test("数字分开写、正负号写在货币符号前、货币符号写在后面，也按原样比", () => {
  for (const [stored, incoming] of [["座位 1 23", "座位 12 3"], ["余额 -$100", "余额 +$100"], ["价格 100€", "价格 100£"]]) {
    const hub = setup();
    try {
      expect(hub.db.ingest([weChatMessage({ fromMe: true, method: "ax", at: at("10:00"), body: stored! })]).accepted).toBe(1);
      expect(hub.db.ingest([macForward({ fromMe: true, at: at("10:00"), body: incoming! })])).toEqual(counts(1, 0));
      expect(hub.db.ingest([android({ fromMe: true, at: at("10:00"), body: stored!.replace(" ", "  ") })])).toEqual(counts(0, 1));
    } finally { hub.cleanup(); }
  }
});

test("窗口那边隔了一个多小时的两句，不给中间那句差一个字的作证", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      weChatMessage({ at: at("09:00"), body: "排练前先到仓库领道具" }),
      weChatMessage({ at: at("10:30"), body: "彩排走东门进场地" }),
      weChatMessage({ at: at("10:31"), body: "结束后把椅子搬回仓库" }),
    ]).accepted).toBe(3);
    const corrected = macForward({ at: at("09:50"), body: "排练前先到仓库领道具" });
    const west = macForward({ at: at("10:30"), body: "彩排走西门进场地" });
    expect(hub.db.ingest([corrected, west, macForward({ at: at("10:31"), body: "结束后把椅子搬回仓库" })])).toEqual(counts(1, 2));
    expect(hub.db.stored(west.id)?.body).toBe("彩排走西门进场地");
  } finally { hub.cleanup(); }
});

test("已被别的转发抵掉的那条仍隔开前后，中间差一个字的那句照存", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([
      weChatMessage({ at: at("10:00"), body: "排练前先到仓库领道具" }),
      weChatMessage({ at: at("10:01"), body: "另一批货下午送到" }),
      weChatMessage({ at: at("10:02"), body: "彩排走东门进场地" }),
      weChatMessage({ at: at("10:03"), body: "结束后把椅子搬回仓库" }),
    ]).accepted).toBe(4);
    expect(hub.db.ingest([macForward({ at: at("10:01"), body: "另一批货下午送到" })])).toEqual(counts(0, 1));
    const west = macForward({ at: at("10:02"), body: "彩排走西门进场地" });
    expect(hub.db.ingest([macForward({ at: at("10:00"), body: "排练前先到仓库领道具" }), west,
      macForward({ at: at("10:03"), body: "结束后把椅子搬回仓库" })])).toEqual(counts(1, 2));
    expect(hub.db.stored(west.id)?.body).toBe("彩排走西门进场地");
  } finally { hub.cleanup(); }
});

test("同一次上传里夹着别的记录，排在后面的窗口群名也挡住并名", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(lines.map((body, i) => weChatMessage({ chat: "合成北棚", at: at(`10:0${i}`), body }))).accepted).toBe(3);
    expect(hub.db.ingest([...lines.map((body, i) => macForward({ chat: "合成南棚", at: at(`10:0${i}`), body })),
      fixture({ source: "manual.note" }), weChatMessage({ chat: "合成南棚", at: at("10:05"), body: "南棚另有一个入口" })]))
      .toEqual(counts(5, 0));
    expect(links(hub)).toEqual([]);
  } finally { hub.cleanup(); }
});

test("没有稳定键的副本回执不会挡住带同样字样 source_ref 的新消息", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest([macForward({ at: at("10:00"), body: "带来两袋种子" })]).accepted).toBe(1);
    const keyless = weChatMessage({ at: at("10:00"), body: "带来两袋种子" });
    delete keyless.source_ref;
    expect(hub.db.ingest([keyless])).toEqual(counts(0, 1));
    const fresh = weChatMessage({ at: at("11:30"), body: "另一句完全不同的话" });
    fresh.source_ref = `id:${keyless.id}`;
    expect(hub.db.ingest([fresh])).toEqual(counts(1, 0));
  } finally { hub.cleanup(); }
});

test("删掉末尾一条普通记录后新存的私密消息占了它的行号，并名照样撤下", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(lines.map((body, i) => weChatMessage({ chat: "公开日常群", sender: "示例乙", at: at(`10:0${i}`), body })))
      .accepted).toBe(3);
    expect(hub.db.ingest(lines.map((body, i) => android({ chat: "合成私密备忘名", sender: "Grove", at: at(`10:0${i}`), body }))))
      .toEqual(counts(0, 3));
    const note = fixture({ source: "manual.note" });
    expect(hub.db.ingest([note]).accepted).toBe(1);
    expect(chatAliases(hub.db, "public").variants("公开日常群")).toContain("合成私密备忘名");
    const rowid = (id: string) => hub.db.db.prepare<[string], { rowid: number }>("SELECT rowid FROM records WHERE id=?").get(id)!.rowid;
    const noteRow = rowid(note.id);
    expect(hub.db.deleteMany([note.id])).toBe(1);
    const hidden = { ...android({ chat: "合成私密备忘名", sender: "Grove", at: at("10:10"), body: "仅私密内容" }), sensitivity: "private" as const };
    expect(hub.db.ingest([hidden]).accepted).toBe(1);
    expect(rowid(hidden.id)).toBe(noteRow);
    expect(chatAliases(hub.db, "public").variants("公开日常群")).not.toContain("合成私密备忘名");
  } finally { hub.cleanup(); }
});

test("删掉一条私密修正、再给另一条记一条，修正数和行号都没变也重算公开别名", () => {
  const hub = setup();
  try {
    expect(hub.db.ingest(lines.map((body, i) => weChatMessage({ chat: "公开日常群", sender: "示例乙", at: at(`10:0${i}`), body })))
      .accepted).toBe(3);
    expect(hub.db.ingest(lines.map((body, i) => android({ chat: "合成转发名", sender: "Grove", at: at(`10:0${i}`), body }))))
      .toEqual(counts(0, 3));
    const elsewhere = weChatMessage({ chat: "合成别的群", at: at("12:00"), body: "别的群里的一句" });
    const inside = android({ chat: "合成转发名", sender: "Grove", at: at("12:00"), body: "转发里后来的一句" });
    expect(hub.db.ingest([elsewhere, inside]).accepted).toBe(2);
    const first = privately(elsewhere);
    expect(hub.db.ingest([first]).accepted).toBe(1);
    expect(chatAliases(hub.db, "public").variants("公开日常群")).toContain("合成转发名");
    const stamp = () => hub.db.db.prepare<[], { v: string }>(
      "SELECT COUNT(*)||':'||MAX(rowid) v FROM records WHERE source='manual.correction'").get()!.v;
    const before = stamp();
    expect(hub.db.deleteMany([first.id])).toBe(1);
    expect(hub.db.ingest([privately(inside)]).accepted).toBe(1);
    expect(stamp()).toBe(before);
    expect(chatAliases(hub.db, "public").variants("公开日常群")).not.toContain("合成转发名");
  } finally { hub.cleanup(); }
});

test("没有检查点的旧版当天回顾含被并名的转发时，整份清掉重写", () => {
  const hub = setup();
  try {
    const exported = lines.map((body, i) => macForward({ chat: "合成导出名", fromMe: true, at: at(`12:0${i}`), body }));
    expect(hub.db.ingest(exported).accepted).toBe(3);
    const day = Date.parse(exported[0]!.t_start), start = localDayStartAt(day), end = localDayStartAt(day, 1);
    const items = closingReview(hub.db, start, end, null).ready.map(({ snapshot }) => ({
      id: snapshot.id, t_start: new Date(snapshot.start).toISOString(), t_end: new Date(snapshot.end).toISOString(),
      title: "合成导出名", description: "合成导出名里的安排", record_ids: snapshot.record_ids, evidence: [], active_seconds: 60,
      sources: [], apps: [], project_id: null,
    }));
    const detail = { summary: null, timeline: [], items, cutoff: new Date(end).toISOString(),
      record_ids: exported.map(record => record.id), omitted_record_ids: [] };
    hub.db.db.prepare("INSERT OR REPLACE INTO days(date,detail,needs_regen) VALUES(?,?,0)").run(localDateString(day), JSON.stringify(detail));
    expect(hub.db.ingest(lines.map((body, i) => weChatMessage({ chat: "合成窗口名", fromMe: true, at: at(`12:0${i}`), body }))))
      .toEqual(counts(0, 3));
    expect(links(hub)).toHaveLength(1);
    const stored = new DistillStore(hub.db).day(localDateString(day))!;
    expect(stored.needs_regen).toBe(1);
    expect(stored.detail).toBeNull();
  } finally { hub.cleanup(); }
});
