import { expect, test } from "bun:test";
import { ANDROID_WECHAT_SOURCE, WINDOWS_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import { ulid } from "../../packages/record/index.ts";
import { reviewInput } from "../src/distill/day-review.ts";
import { sliceStep } from "../src/distill/run.ts";
import { DistillStore } from "../src/distill/store.ts";
import { localDateString, localDayStartAt } from "../src/local-date.ts";
import { setup, weChatMessage } from "./helpers.ts";

const android = (overrides: Parameters<typeof weChatMessage>[0] = {}) =>
  weChatMessage({ source: ANDROID_WECHAT_SOURCE, device: "android-demo", ...overrides });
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
