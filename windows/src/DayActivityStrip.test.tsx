import { afterAll, beforeAll, expect, test } from "bun:test";
import { act } from "react";
import type { TimelineItem } from "./backendTypes";
import { DayActivityStrip } from "./DayActivityStrip";
import { installDom, removeDom, render } from "./testing";

beforeAll(installDom);
afterAll(removeDom);

const day = "2026-11-30";
const item = (id: string, start: string, end: string, active_seconds: number): TimelineItem => ({
  id, title: id, t_start: day + "T" + start, t_end: day + "T" + end, active_seconds, sources: ["codex.session"],
});
const instant = (time: string, date = day) => new Date(`${date}T${time}`).toISOString();

test("simple activity strip merges overlaps and leaves gaps, sparse spans and events unpainted", async () => {
  const view = await render(<DayActivityStrip day={day} lang="zh" items={[
    item("draft", "14:00:00", "14:20:00", 20 * 60),
    item("sparse", "11:00:00", "13:00:00", 20 * 60),
    { ...item("overlap", "09:10:00", "09:40:00", 30 * 60), active_intervals: null },
    item("settled", "09:00:00", "09:20:00", 20 * 60),
    item("point", "15:00:00", "15:00:00", 0),
  ]} />);
  try {
    const strip = view.container.querySelector(".day-activity-strip")!;
    const bars = [...strip.querySelectorAll("b")];
    expect(bars.map(bar => bar.title)).toEqual(["09:00–09:40", "14:00–14:20"]);
    expect(parseFloat(bars[0].style.width)).toBeCloseTo(12.5);
    expect(parseFloat(bars[1].style.left)).toBeCloseTo(93.75);
  } finally { await view.unmount(); }
});

test("a brief visit keeps its true width and the same cuts when input order changes", async () => {
  const early = { ...item("quiet", "08:00:00", "08:00:20", 20), quiet: true };
  const late = item("writing", "17:50:00", "18:00:00", 600);
  const strip = (items: TimelineItem[]) => <DayActivityStrip day={day} lang="zh" items={items} />;
  const view = await render(strip([early, late]));
  try {
    const marks = () => [...view.container.querySelectorAll("b path")].map(path => path.getAttribute("d"));
    const short = view.container.querySelector<HTMLElement>("b[data-light=true]")!;
    expect(parseFloat(short.style.width)).toBeCloseTo(100 * 20 / 36_000, 5);
    expect(short.querySelector("path")?.getAttribute("d")).toMatch(/^M[\d.]+ \d+V\d+$/);
    expect(view.container.querySelector("figure")?.getAttribute("aria-label")).toContain("08:00 至 08:00、17:50 至 18:00");
    const before = marks();
    await act(async () => view.rerender(strip([late, early])));
    expect(marks()).toEqual(before);
    await act(async () => view.rerender(strip([item("instant", "12:00:00", "12:00:00", 0)])));
    expect(view.container.querySelector("figure")).toBeNull();
  } finally { await view.unmount(); }
});

test("exact intervals are clipped to the selected local day and end at 24:00 in Chinese", async () => {
  const early = {
    ...item("early", "00:00:00", "00:10:00", 20 * 60),
    active_intervals: [{ start: instant("23:50:00", "2026-11-29"), end: instant("00:10:00") }],
  };
  const late = {
    ...item("late", "23:50:00", "23:50:00", 20 * 60),
    t_end: "2026-12-01T00:10:00",
    active_intervals: [{ start: instant("23:50:00"), end: instant("00:10:00", "2026-12-01") }],
  };
  const view = await render(<DayActivityStrip day={day} lang="zh" items={[early, late]} />);
  try {
    const strip = view.container.querySelector(".day-activity-strip")!;
    expect([...strip.querySelectorAll("b")].map(bar => bar.title)).toEqual(["00:00–00:10", "23:50–24:00"]);
    expect(strip.getAttribute("aria-label")).toContain("23:50 至 24:00");
  } finally { await view.unmount(); }
});

test("the strip unions exact intervals at millisecond precision and skips invalid or inactive ranges", async () => {
  const interval = (start: string, end: string) => ({ start: instant(start), end: instant(end) });
  const first = {
    ...item("first", "09:00:01", "09:00:03", 2),
    active_intervals: [
      interval("09:00:00.900", "09:00:01.425"), interval("09:00:02.500", "09:00:03.900"),
      { start: "invalid", end: instant("10:00:00") },
      { start: `${day}T09:00:00.000`, end: instant("10:00:00") },
      { start: "2026-09-31T00:00:00.000Z", end: instant("10:00:00") },
      interval("09:30:00", "09:30:00"), interval("11:00:00", "10:00:00"),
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
  const view = await render(<DayActivityStrip day={day} lang="zh" items={[first, second, inactive]} />);
  try {
    const bars = [...view.container.querySelectorAll<HTMLElement>(".day-activity-strip b")];
    expect(bars).toHaveLength(2);
    expect(parseFloat(bars[0].style.width)).toBeCloseTo(25);
    expect(parseFloat(bars[1].style.left)).toBeCloseTo(160 / 3);
    expect(parseFloat(bars[1].style.width)).toBeCloseTo(140 / 3);
  } finally { await view.unmount(); }
});
