import { test, open, expect } from "nsh/test";
import { shiftDay, toDayKey } from "../src/dates";
const size = { platform: "windows", width: 366, height: 720 } as const;
test("tray links open the requested reader destination and preserve the record's day", async () => {
  const a = await open("./Panel.tsx", size);
  await a.waitFor("id:recent-0");
  await a.press("id:recent-0");
  await a.waitFor("open record map " + toDayKey());
  await a.waitFor("昨天 · 按比例缩放。");
  await a.press("id:recent-1");
  await a.waitFor("open record previous-map " + shiftDay(toDayKey(), -1));
  for (const [button, route] of [
    ["panel-settings", "settings"],
    ["panel-pending", "pending"],
    ["reads-today", "agentReads"],
    ["panel-current", "timeline"],
  ]) {
    await a.press("id:" + button);
    await a.waitFor("open " + route);
  }
  await a.keyboard.press("escape");
  await a.waitFor("dismissed");
  await a.keyboard.press("mod+o");
  await a.waitFor("open timeline");
});
test("pause saving can be retried without resuming, and permission repair keeps pause available", async () => {
  const a = await open("./Panel.tsx", size);
  await a.waitFor("id:panel-open");
  await a.keyboard.press("alt+1");
  await a.waitFor("示例暂停未保存");
  await a.press("id:retry-pause");
  await a.waitFor("pause retry_save");
  await a.waitFor("示例暂停未保存", { state: "gone" });
  expect(a.layout("id:resume")).not.toBeNull();
  await a.press("id:resume");
  await a.waitFor("pause resume");
  await a.keyboard.press("alt+2");
  await a.press("id:grant-microphone");
  await a.waitFor("asked for microphone");
  await a.press("id:pause");
  await a.waitUntil(() => !!a.menu());
  await a.chooseMenuItem("暂停 1 小时");
  await a.waitFor("pause hour");
});
test("a stopped service gives a reason and removes stale results while keeping settings reachable", async () => {
  const a = await open("./Panel.tsx", size);
  await a.waitFor("id:recent-0");
  await a.keyboard.press("alt+3");
  await a.waitFor("虚构服务暂时停止");
  expect(a.texts()).toContain("读不到此刻在做什么。");
  expect(a.texts()).toContain("读不到最近的记录");
  expect(a.layout("id:recent-0")).toBeNull();
  expect(a.layout("id:panel-repair")).toBeNull();
  await a.press("id:panel-settings");
  await a.waitFor("open settings");
});
test("loss of pairing and a collection-only role withdraw both recent records and the pending count", async () => {
  const a = await open("./Panel.tsx", size);
  await a.waitFor("id:recent-0");
  await a.keyboard.press("alt+5");
  await a.waitFor("id:recent-0", { state: "gone" });
  expect(a.layout("id:panel-pending")).toBeNull();
  await a.keyboard.press("alt+7");
  await a.waitFor("id:recent-0");
  await a.keyboard.press("alt+4");
  await a.waitFor("id:panel-repair");
  expect(a.layout("id:recent-0")).toBeNull();
  expect(a.layout("id:panel-pending")).toBeNull();
  await a.press("id:panel-repair");
  await a.waitFor("open backend");
});
test("recent deletion targets only a direct administrator and carries the binding generation", async () => {
  const a = await open("./Panel.tsx", size);
  await a.waitFor("id:pause");
  await a.keyboard.press("alt+7");
  await a.press("id:pause");
  await a.waitUntil(() => !!a.menu());
  expect(a.menu()!.map((row) => row.label)).not.toContain("删除最近的记录…");
  await a.closeMenu();
  await a.wait(320);
  await a.keyboard.press("alt+6");
  await a.press("id:pause");
  await a.waitUntil(() => !!a.menu());
  await a.chooseMenuItem("删除最近的记录…");
  await a.waitFor("open recentDeletion 7");
});
test("cache withdrawal is acknowledged only after the native panel drops the old text", async () => {
  const a = await open("./Panel.tsx", size);
  await a.waitFor("绘制虚构的地图");
  await a.keyboard.press("alt+8");
  await a.waitFor("withdrawn synthetic");
  expect(a.layout("id:recent-0")).toBeNull();
  expect(a.texts().join("")).not.toContain("虚构的地图");
  expect(a.layout("id:panel-loading")).not.toBeNull();
});
