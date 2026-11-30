import { afterAll, beforeAll, expect, test } from "bun:test";
import { DayNavigation } from "./DayNavigation";
import { click, installDom, removeDom, render } from "./testing";

beforeAll(installDom);
afterAll(removeDom);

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
