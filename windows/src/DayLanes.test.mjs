import { expect, test } from "bun:test";
import {
  chapterRanges,
  chapterTooltip,
  plotDomain,
  nowPosition,
  tickIntervals,
  clampWindow,
  hour,
  minSpan,
} from "./day/lanes";
const day = "2026-01-12";
const start = Date.parse(day + "T00:00:00"),
  end = start + 24 * hour;
const domain = [start, end];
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

test("short adjacent chapters retain separate hit targets and their full titles", () => {
  const spans = chapterRanges(
    [
      { start: "08:42", end: "08:44", text: "晨间安排" },
      { start: "08:44", end: "08:45", text: "换种登记" },
    ],
    day,
    domain,
  );
  expect(spans.map((s) => [s.title, s.start - start, s.end - start])).toEqual([
    ["晨间安排", 522 * 60000, 524 * 60000],
    ["换种登记", 524 * 60000, 525 * 60000],
  ]);
  expect(plotDomain(domain, [], spans, end)).toEqual([start + 8 * hour, start + 12 * hour]);
});
test("the current time stays on the day scale up to midnight, then leaves", () => {
  const records = [{ t_start: day + "T21:00:00", t_end: day + "T21:15:00" }];
  const full = plotDomain(domain, records, [], end - 1);
  expect(full).toEqual([end - 4 * hour, end]);
  expect(nowPosition(end - 1, full)).toBeCloseTo(1, 5);
  expect(nowPosition(end, full)).toBeUndefined();
  expect(nowPosition(full[0] - 1, full)).toBeUndefined();
  expect(nowPosition(full[0], full)).toBe(0);
});
test("keyboard, pinch and wheel zoom keep the selected span inside occupied hours", () => {
  expect(clampWindow(domain, start - hour, 0)).toEqual([start, start + minSpan]);
  expect(clampWindow(domain, end - 1, 2 * hour)).toEqual([end - 2 * hour, end]);
  expect(clampWindow(domain, start + hour, 48 * hour)).toEqual(domain);
  for (const lang of ["en", "zh"]) {
    for (const width of [450, 1100]) {
      const { major, minor, inset } = tickIntervals(24 * hour, width, lang);
      expect(major % minor).toBe(0);
      expect((major * width) / (24 * hour)).toBeGreaterThanOrEqual(3 * inset + 8);
    }
  }
});
