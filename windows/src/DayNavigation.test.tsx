import { afterAll, beforeAll, expect, test } from "bun:test";
import { DayNavigation } from "./DayNavigation";
import { toDayKey } from "./dates";
import { click, installDom, removeDom, render } from "./testing";

beforeAll(installDom);
afterAll(removeDom);

test("Chinese calendar header separates the reading date and weekday and shows the year for older dates", async () => {
  const currentYear = new Date().getFullYear();
  const day = `${currentYear - 1}-11-30`;
  const ui = await render(<DayNavigation day={day} today={toDayKey()} setDay={() => {}}
    detailed={false} setDetailed={() => {}} lang="zh" ready={false} />);
  try {
    expect(ui.container.querySelector(".date-number")?.textContent).toBe(`${currentYear - 1} 年 11 月 30 日`);
    expect(ui.container.querySelector(".weekday")?.textContent).toMatch(/^星期[一二三四五六日]$/);
  } finally {
    await ui.unmount();
  }
});

test("calendar-day arrows include empty days and stop at today even while offline", async () => {
  const selected: string[] = [];
  const ui = await render(<DayNavigation day="2026-05-01" today="2026-05-01" setDay={d => selected.push(d)}
    detailed={false} setDetailed={() => {}} lang="en" ready={false} />);
  try {
    await click(ui.container.querySelector('[aria-label="Previous day"]'));
    expect(selected).toEqual(["2026-04-30"]);
    expect(ui.container.querySelector<HTMLButtonElement>('[aria-label="Next day"]')?.disabled).toBe(true);
  } finally {
    await ui.unmount();
  }
});
