import { afterAll, beforeAll, expect, test } from "bun:test";
import type { TimelineItem } from "./backendTypes";
import { DayActivityStrip } from "./DayActivityStrip";
import { installDom, removeDom, render } from "./testing";

beforeAll(installDom);
afterAll(removeDom);

const day = "2026-11-30";
const item = (id: string, start: string, end: string, active_seconds: number): TimelineItem => ({
  id, title: id, t_start: day + "T" + start, t_end: day + "T" + end, active_seconds, sources: ["codex.session"],
});

test("simple activity strip merges overlaps and leaves gaps, sparse spans and events unpainted", async () => {
  const view = await render(<DayActivityStrip day={day} lang="zh" items={[
    item("draft", "14:00:00", "14:20:00", 20 * 60),
    item("sparse", "11:00:00", "13:00:00", 20 * 60),
    item("overlap", "09:10:00", "09:40:00", 30 * 60),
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

test("a late activity ends at 24:00 on the selected Chinese diary day", async () => {
  const late = { ...item("late", "23:50:00", "23:50:00", 20 * 60), t_end: "2026-12-01T00:10:00" };
  const view = await render(<DayActivityStrip day={day} lang="zh" items={[late]} />);
  try {
    const strip = view.container.querySelector(".day-activity-strip")!;
    expect(strip.querySelector("b")?.title).toBe("23:50–24:00");
    expect(strip.getAttribute("aria-label")).toContain("23:50–24:00");
  } finally { await view.unmount(); }
});
