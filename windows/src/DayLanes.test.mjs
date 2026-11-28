import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DayLanes } from "./DayLanes";
import { DeviceFilter } from "./DetailedDay";

test("short adjacent chapters keep complete labels as separate filter buttons", () => {
  const day = "2026-01-12";
  const midnight = Date.parse(day + "T00:00:00");
  const html = renderToStaticMarkup(createElement(DayLanes, {
    day, domain: [midnight, midnight + 86_400_000], lang: "zh",
    records: [{ id: "1", source: "windows.screen", title: "示例窗口", t_start: day + "T21:00:00" }],
    chapters: [
      { start: "08:42", end: "08:44", text: "晨间安排" },
      { start: "08:44", end: "08:45", text: "换种登记" },
    ],
    setSource() {}, setBrush() {}, reveal() {},
  }));
  expect(html).toMatch(/<button[^>]+aria-pressed="false">晨间安排<\/button>/);
  expect(html).toMatch(/<button[^>]+aria-pressed="false">换种登记<\/button>/);
  expect(html.match(/class="lane-chapters">(.*?)<\/div>/)?.[1]).not.toContain("width:");
});

test("the device filter only appears when there is a choice of devices", () => {
  const render = devices => renderToStaticMarkup(createElement(DeviceFilter, { lang: "zh", devices, change() {} }));
  expect(render([])).toBe("");
  expect(render(["win-sample01"])).toBe("");
  expect(render(["win-sample01", "win-sample02"])).toContain('aria-label="设备"');
});
