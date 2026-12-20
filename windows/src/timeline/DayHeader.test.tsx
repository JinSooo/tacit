import { afterAll, beforeAll, expect, test } from "bun:test";
import { act } from "react";
import { toDayKey } from "../dates";
import { click, installDom, removeDom, render } from "../testing";
import { DayHeader, DayToolbar } from "./DayHeader";

beforeAll(installDom);
afterAll(removeDom);

test("the Chinese heading separates the reading date and weekday and shows the year for older dates", async () => {
  const currentYear = new Date().getFullYear();
  const ui = await render(<DayHeader day={`${currentYear - 1}-11-30`} today={toDayKey()} pick={() => {}} lang="zh" ready={false} />);
  try {
    expect(ui.container.querySelector(".date-number")?.textContent).toBe(`${currentYear - 1} 年 11 月 30 日`);
    expect(ui.container.querySelector(".weekday")?.textContent).toMatch(/^星期[一二三四五六日]$/);
  } finally {
    await ui.unmount();
  }
});

test("calendar-day arrows include empty days and stop at today even while offline", async () => {
  const selected: string[] = [];
  const ui = await render(<DayToolbar day="2026-05-01" today="2026-05-01" pick={day => selected.push(day)} lang="en" />);
  try {
    await click(ui.container.querySelector('[aria-label="Previous day"]'));
    expect(selected).toEqual(["2026-04-30"]);
    expect(ui.container.querySelector<HTMLButtonElement>('[aria-label="Next day"]')?.disabled).toBe(true);
  } finally {
    await ui.unmount();
  }
});

test("the calendar starts on the day being read, moves with the arrow keys and never past today", async () => {
  const picked: string[] = [];
  const ui = await render(<DayHeader day="2026-05-01" today="2026-05-04" pick={day => picked.push(day)} lang="en" ready={false} />);
  const focused = () => (document.activeElement as HTMLElement).dataset.day;
  const press = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  try {
    await click(ui.container.querySelector(".date-button"));
    expect(focused()).toBe("2026-05-01");
    await press("ArrowLeft");
    expect(focused()).toBe("2026-04-30");
    await press("ArrowDown");
    expect(focused()).toBe("2026-05-04");
    await click(document.activeElement);
    expect(picked).toEqual(["2026-05-04"]);
    expect(document.querySelector(".day-calendar")).toBeNull();
    expect(document.activeElement).toBe(ui.container.querySelector(".date-button"));
  } finally {
    await ui.unmount();
  }
});

test("the calendar follows the computer’s week start and returns to today from a browsed month", async () => {
  const { CalendarWeekStart, DateButton } = await import("./Calendar");
  const picks: string[] = [];
  const view = await render(<CalendarWeekStart.Provider value={1}>
    <DateButton className="date-button" day="2026-12-18" today="2026-12-18" ready={false} lang="en" pick={day => picks.push(day)}>Dec 18</DateButton>
  </CalendarWeekStart.Provider>);
  try {
    await click(view.container.querySelector(".date-button"));
    const calendar = document.querySelector(".day-calendar")!;
    expect(calendar.querySelector(".calendar-weekday")?.textContent).toBe("Mo");
    const grid = calendar.querySelector(".calendar-grid")!;
    expect(grid.children[8]?.getAttribute("data-day")).toBe("2026-12-01");
    expect(calendar.querySelector(".calendar-today")).toBeNull();
    await click(calendar.querySelector('button[aria-label="Previous month"]'));
    const today = calendar.querySelector(".calendar-today");
    expect(today?.textContent?.trim()).toBe("Today");
    await click(today);
    expect(picks).toEqual(["2026-12-18"]);
    expect(document.querySelector(".day-calendar")).toBeNull();
    expect(document.activeElement).toBe(view.container.querySelector(".date-button"));
  } finally { await view.unmount(); }
});

test("the English header spells out the month and marks today in the calendar", async () => {
  const view = await render(<DayHeader day="2025-11-26" today="2026-11-26" pick={() => {}} lang="en" ready={false} />);
  try {
    expect(view.container.querySelector(".date-number")?.textContent).toBe("November 26, 2025");
    const date = view.container.querySelector(".date-button");
    expect(date?.getAttribute("title")).toBe("Jump to date");
    await click(date);
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(view.container.querySelector(".date-button")).toBe(document.activeElement);
    await act(async () => view.rerender(<DayHeader day="2026-11-26" today="2026-11-26" pick={() => {}} lang="en" ready={false} />));
    await click(date);
    expect(document.querySelector('[aria-current="date"]')?.getAttribute("aria-label")).toBe("November 26, 2026, Today");
  } finally { await view.unmount(); }
});
