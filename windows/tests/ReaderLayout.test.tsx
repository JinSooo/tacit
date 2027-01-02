import { test, open, expect } from "nsh/test";
import { shiftDay, toDayKey } from "../src/dates";
import { captionWidth } from "../src/ui/layout";

const size = { platform: "windows", width: 1080, height: 640 } as const;

test("calendar keyboard focus crosses a month and Escape leaves the selected day in place", async () => {
  const a = await open("./Diary.tsx", size);
  await a.waitFor("id:activities");
  const today = toDayKey();
  const previous = shiftDay(today.slice(0, 7) + "-01", -1);
  await a.press("id:day-heading-" + today);
  await a.waitFor("id:calendar");
  await a.keyboard.press("Home");
  await a.keyboard.press("ArrowLeft");
  await a.waitFor("id:date-" + previous);
  await a.keyboard.press("Enter");
  await a.waitFor("id:day-heading-" + previous);
  await a.press("id:day");
  await a.press("id:month-next");
  await a.waitFor("id:date-" + today);
  await a.press("id:month-previous");
  await a.waitFor("id:date-" + previous);
  await a.keyboard.press("Escape");
  await a.waitFor("id:calendar", { state: "gone" });
  expect(a.layout("id:day-heading-" + previous)).not.toBeNull();
});

test("the date picker stays inside a short window and dismissing it preserves the note and its end time", async () => {
  const a = await open("./Diary.tsx", size);
  await a.press("id:add-note");
  await a.type("id:note-title", "核对种子编号");
  await a.press("id:toggle-end");
  await a.clear("id:note-end");
  await a.type("id:note-end", "17:05");
  await a.press("id:note-end-day");
  await a.waitFor("id:calendar");
  const bounds = a.layout("id:calendar")!;
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(size.height);
  await a.keyboard.press("Escape");
  await a.waitFor("id:calendar", { state: "gone" });
  expect(a.value("id:note-title")).toBe("核对种子编号");
  expect(a.value("id:note-end")).toBe("17:05");
});

test("using a source switch does not navigate, and the source finder keeps its value on return", async () => {
  const a = await open("./Diary.tsx", size);
  await a.press("id:nav-settings");
  await a.press("id:nav-sources");
  await a.waitFor("id:source-query");
  const chrome = a.layout("id:toolbar")!;
  expect(a.layout("id:source-query")!.y).toBeGreaterThanOrEqual(chrome.y + chrome.height);
  await a.press("id:enable-audio");
  await a.waitFor("id:source-query");
  expect(a.layout("id:enable-agent-sessions")).not.toBeNull();
  await a.type("id:source-query", "屏幕");
  await a.press("id:settings-screenSources");
  await a.waitFor("id:image-days");
  await a.press("id:back");
  await a.waitFor("id:source-query");
  expect(a.value("id:source-query")).toBe("屏幕");
});

test("the titlebar leaves the system buttons reachable in the compact English reader", async () => {
  const a = await open("./Details.tsx", size);
  await a.press("id:nav-settings");
  await a.press("id:language");
  await a.press("English");
  await a.waitFor("Back to Timeline");
  await a.press("id:leave-settings");
  await a.press("id:device-selector");
  await a.press("Windows PC");
  await a.press("id:detailed");
  await a.press("id:lane-screen");
  await a.waitFor("id:clear-both");
  await a.press("id:sidebar-toggle");
  await a.waitFor("id:toolbar-settings");
  for (const id of ["toolbar-settings", "day-menu"]) {
    const end = a.layout("id:" + id)!;
    expect(end.x + end.width).toBeLessThanOrEqual(size.width - captionWidth);
  }
  await a.press("id:toolbar-settings");
  await a.waitFor("id:settings-general");
});

test("a long overview scrolls independently of the original at the largest type size", async () => {
  const a = await open("./Details.tsx", size);
  await a.waitFor("id:activities");
  await a.keyboard.press("alt+4");
  await a.waitFor("id:overview");
  await a.keyboard.press("alt+2");
  await a.waitFor("id:record-body");
  for (let i = 0; i < 3; i++) await a.keyboard.press("mod+=");
  const body = a.layout("id:record-body")!;
  expect(body.height).toBeGreaterThan(size.height / 3);
  const original = a.layout("id:original-today-seed")!;
  const chart = a.layout("id:day-chart")!;
  expect(original.y).toBeGreaterThanOrEqual(chart.y + chart.height - 1);
  expect(original.y + original.height).toBeLessThanOrEqual(size.height + 1);
  expect(body.y + body.height).toBeLessThanOrEqual(size.height + 1);
  await a.setViewport(910, 472);
  expect(a.layout("id:day-blocks")).toBeNull();
  expect(a.layout("id:record-body")!.height).toBeGreaterThan(120);
  await a.setViewport(size.width, size.height);
  await a.waitFor("id:day-blocks");
  await a.press("id:all-in-block");
  await a.waitFor("id:activity-inspector");
});

const mac = {
  platform: "macos",
  width: 1280,
  height: 820,
  host: { params: { mac: true, preferences: { "mac.glass": "true" } } },
} as const;

test("Chinese headings remain distinct from drafts and body on each desktop", async () => {
  for (const host of [mac, size]) {
    const a = await open("./Diary.tsx", host);
    await a.waitFor("id:segment-today-activity-seed");
    const weight = (text: string) => a.spanStyle("text:" + text).fontWeight;
    const title = weight("确定换种活动的登记流程");
    expect(weight("给候鸟照片补拍摄地点")).toBe(400);
    expect(weight("先按河口和芦苇地分组，同一地点的照片放在一起。")).toBe(400);
    // In the Windows CJK fallback 500 maps to the same face as 400.
    expect(title).toBe(host.platform === "windows" ? 600 : 500);
  }
});

test("Mac keeps the window controls clear and the grouped date actions independently usable", async () => {
  const a = await open("./Diary.tsx", mac);
  await a.waitFor("id:activities");
  const nav = a.layout("id:navigation-group")!;
  const sidebar = a.layout("id:sidebar")!;
  const day = a.layout("id:day-controls")!;
  expect(sidebar.width).toBe(228);
  expect(nav.x).toBeGreaterThanOrEqual(sidebar.x + sidebar.width);
  expect(nav.y + nav.height / 2).toBe(26);
  expect(day.height).toBe(36);
  expect(a.layout("id:add-note")).toBeNull();
  const today = toDayKey();
  await a.press("id:previous-day");
  await a.waitFor("id:day-heading-" + shiftDay(today, -1));
  await a.press("id:day");
  await a.waitFor("id:day-heading-" + today);
  await a.press("id:day-heading-" + today);
  await a.waitFor("id:calendar");
  await a.keyboard.press("Escape");
  await a.press("id:sidebar-toggle");
  await a.waitFor("id:toolbar-search");
  expect(a.layout("id:sidebar-toggle")!.x).toBeGreaterThanOrEqual(88);
  await a.press("id:toolbar-search");
  await a.waitFor("id:search-field");
  await a.type("id:search-query", "手作");
  await a.waitFor("id:ask");
  const question = a.layout("id:ask")!;
  expect(question.y).toBeGreaterThanOrEqual(a.layout("id:search-field")!.y + a.layout("id:search-field")!.height);
  expect(question.y + question.height).toBeLessThanOrEqual(a.layout("id:date-filter")!.y);
  await a.press("id:toolbar-settings");
  await a.waitFor("id:settings-general");
});

test("Mac material changes keep the same toolbar and allow an opaque sidebar", async () => {
  const a = await open("./Diary.tsx", mac);
  await a.waitFor("id:activities");
  const group = a.layout("id:day-controls");
  expect(a.viewStyle("id:sidebar")!.backgroundColor?.endsWith("ff")).toBe(false);
  const update = (preferences: Record<string, string>) => a.host.send("preferences", preferences);
  await update({ "mac.glass": "true", "mac.reduceTransparency": "true" });
  expect(a.layout("id:day-controls")).toEqual(group);
  expect(a.viewStyle("id:sidebar")!.backgroundColor?.endsWith("ff")).toBe(true);
  expect(a.viewStyle("id:day-controls")!.backgroundColor).toBeTruthy();
  await update({ "mac.glass": "false" });
  expect(a.viewStyle("id:day-controls")!.backgroundColor).toBeTruthy();
  expect(a.layout("id:day-controls")).toEqual(group);
});
