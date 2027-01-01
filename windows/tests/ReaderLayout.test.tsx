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
  await a.waitFor("Back to Tacit");
  await a.press("id:leave-settings");
  await a.press("id:device-selector");
  await a.press("Windows PC");
  await a.press("id:detailed");
  await a.press("id:lane-screen");
  await a.waitFor("id:clear-both");
  await a.press("id:sidebar-toggle");
  await a.waitFor("id:toolbar-settings");
  const end = a.layout("id:toolbar-settings")!;
  expect(end.x + end.width).toBeLessThanOrEqual(size.width - captionWidth);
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
