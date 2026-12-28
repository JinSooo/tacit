import { expect, test } from "bun:test";
import { toLocalIso } from "../../packages/record/index.ts";
import { reviewPlan } from "../src/distill/day-review.ts";
import { fixture, weChatMessage } from "./helpers.ts";
import { propertyDatabase } from "./property-database.ts";

test("随机样本成功或抛错后，下一轮都看不到前一轮的记录和删除标记", () => {
  const sample = propertyDatabase();
  const note = fixture({ source: "manual.note", body: "合成展签确认" });
  sample(hub => {
    expect(hub.ingest([note]).accepted).toBe(1);
  });
  expect(() => sample(hub => {
    expect(hub.get(note.id)).toBeNull();
    expect(hub.ingest([note]).accepted).toBe(1);
    expect(hub.deleteMany([note.id])).toBe(1);
    throw new Error("synthetic failure");
  })).toThrow("synthetic failure");
  sample(hub => {
    expect(hub.ingest([note]).accepted).toBe(1);
    expect(hub.get(note.id)?.body).toBe(note.body);
  });
});

test("重复使用相同行号和末条消息，群名匹配仍只来自本轮记录", () => {
  const sample = propertyDatabase(), base = Date.parse("2026-11-16T10:00:00");
  function message(chat: string, minute: number, body: string) {
    const at = toLocalIso(base + minute * 60_000);
    return weChatMessage({ chat, at, shownTime: at.slice(0, 16).replace("T", " "), body, fromMe: true });
  }
  const shared = message("合成展览组", 0, "入口改到北门。");
  const anchor = message("合成展览组", 2, "图例还差两项。");
  function sizes(first: typeof shared) {
    return sample(hub => {
      expect(hub.ingest([first, shared, anchor]).accepted).toBe(3);
      return reviewPlan(hub, base, base + 6 * 3_600_000).segments.map(s => s.records.length);
    });
  }
  expect(sizes(message("合成展览群", 0, shared.body))).toEqual([3]);
  expect(sizes(message("合成展览群", 1, "周六九点集合。"))).toEqual([2]);
});
