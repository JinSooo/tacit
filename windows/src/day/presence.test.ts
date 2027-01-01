import { expect, test } from "bun:test";
import type { TimelineItem } from "../backendTypes";
import presence from "../../../schema/fixtures/timeline-presence.json";
import { activityPeriods } from "./presence";
const day = "2026-11-30";
const item = (id: string, start: string, end: string, active_seconds: number): TimelineItem => ({
  id,
  title: id,
  t_start: day + "T" + start,
  t_end: day + "T" + end,
  active_seconds,
  sources: ["codex.session"],
});
const instant = (time: string, date = day) => new Date(`${date}T${time}`).toISOString();
const at = (time: string) => Date.parse(instant(time));
test("only the shared fixture’s genuine presence is drawn", () => {
  const ranges = activityPeriods(day, [
    {
      ...item("v", presence.t_start, presence.t_end, presence.active_seconds),
      active_intervals: presence.active_intervals.map(({ start, end }) => ({
        start: instant(start),
        end: instant(end),
      })),
    },
  ]);
  expect(ranges.ranges).toEqual(presence.expected.map(({ start, end }) => [at(start), at(end)]));
});
test("simple activity strip merges overlaps and leaves gaps, sparse spans and events unpainted", () => {
  const bands = activityPeriods(day, [
    item("draft", "14:00:00", "14:20:00", 20 * 60),
    item("sparse", "11:00:00", "13:00:00", 20 * 60),
    { ...item("overlap", "09:10:00", "09:40:00", 30 * 60), active_intervals: null },
    item("settled", "09:00:00", "09:20:00", 20 * 60),
    item("point", "15:00:00", "15:00:00", 0),
  ]);
  expect(bands.ranges).toEqual([
    [at("09:00"), at("09:40")],
    [at("14:00"), at("14:20")],
  ]);
});
test("a brief visit keeps its true width and the same cuts when input order changes", () => {
  const early = { ...item("quiet", "08:00:00", "08:00:20", 20), quiet: true };
  const late = item("writing", "17:50:00", "18:00:00", 600);
  const bands = activityPeriods(day, [early, late]);
  expect(bands.pale).toEqual([[at("08:00:00"), at("08:00:20")]]);
  expect(bands.strong).toEqual([[at("17:50"), at("18:00")]]);
  expect(activityPeriods(day, [late, early])).toEqual(bands);
  expect(activityPeriods(day, [item("still", "12:00", "12:00", 0)]).ranges).toEqual([]);
});
test("exact intervals are clipped to the selected local day and end at 24:00 in Chinese", () => {
  const early = {
    ...item("early", "00:00:00", "00:10:00", 20 * 60),
    active_intervals: [{ start: instant("23:50:00", "2026-11-29"), end: instant("00:10:00") }],
  };
  const late = {
    ...item("late", "23:50:00", "23:50:00", 20 * 60),
    t_end: "2026-12-01T00:10:00",
    active_intervals: [{ start: instant("23:50:00"), end: instant("00:10:00", "2026-12-01") }],
  };
  expect(activityPeriods(day, [early, late]).ranges).toEqual([
    [at("00:00"), at("00:10")],
    [at("23:50"), at("24:00")],
  ]);
});
test("the strip unions exact intervals at millisecond precision and skips invalid or inactive ranges", () => {
  const interval = (start: string, end: string) => ({ start: instant(start), end: instant(end) });
  const first = {
    ...item("first", "09:00:01", "09:00:03", 2),
    active_intervals: [
      interval("09:00:00.900", "09:00:01.425"),
      interval("09:00:02.500", "09:00:03.900"),
      { start: "invalid", end: instant("10:00:00") },
      { start: `${day}T09:00:00.000`, end: instant("10:00:00") },
      { start: "2026-09-31T00:00:00.000Z", end: instant("10:00:00") },
      interval("09:30:00", "09:30:00"),
      interval("11:00:00", "10:00:00"),
    ],
  };
  const second = {
    ...item("second", "09:00:01", "09:00:02", 1),
    active_intervals: [
      { start: instant("09:00:01.425").replace("Z", "+00:00"), end: instant("09:00:01.650") },
      interval("09:00:02.700", "09:00:03.500"),
    ],
  };
  const inactive = {
    ...item("inactive", "12:00:00", "12:00:00", 0),
    active_intervals: [interval("12:00:00", "12:05:00")],
  };
  expect(activityPeriods(day, [first, second, inactive]).ranges).toEqual([
    [at("09:00:00.900"), at("09:00:01.650")],
    [at("09:00:02.500"), at("09:00:03.900")],
  ]);
});
