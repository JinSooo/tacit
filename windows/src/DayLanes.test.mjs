import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chapterTooltip, DayLanes } from "./DayLanes";
import { FilterMenu } from "./timeline/DayHeader";

test("short adjacent chapters keep complete labels on independently positioned filter buttons", () => {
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
  expect(html).toMatch(/aria-pressed="false" aria-label="晨间安排"[^>]+style="left:.*?%;width:.*?%"><span>晨间安排<\/span>/);
  expect(html).toMatch(/aria-pressed="false" aria-label="换种登记"[^>]+style="left:.*?%;width:.*?%"><span>换种登记<\/span>/);
});

test("the device filter only appears when there is a choice of devices", () => {
  const render = options => renderToStaticMarkup(createElement(FilterMenu, { lang: "zh", title: "设备", all: "全部设备", options, change() {}, name: id => id }));
  expect(render([])).toBe("");
  expect(render(["win-sample01"])).toBe("");
  expect(render(["win-sample01", "win-sample02"])).toContain('aria-label="设备"');
});

test("chapter tooltip names the active chapter and at most two overlapping chapters", () => {
  const at = (hour, minute = 0) => new Date(2026, 0, 12, hour, minute).getTime();
  const chapters = [
    { id: 0, start: at(9), end: at(12), title: "Sort seed packets" },
    { id: 1, start: at(10), end: at(12), title: "Meet the volunteers" },
    { id: 2, start: at(10, 5), end: at(11), title: "Open the greenhouse" },
    { id: 3, start: at(10, 10), end: at(11), title: "Inventory trays" },
  ];
  expect(chapterTooltip(chapters[3], chapters, at(10, 15), "zh")).toEqual([
    { meta: "10:10–11:00", title: "Inventory trays" },
    { meta: "09:00–12:00", title: "Sort seed packets" },
    { meta: "10:00–12:00", title: "Meet the volunteers" },
  ]);
});
