import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { ReadsToday } from "./ReadsToday";
import { installDom, removeDom, render } from "./testing";

beforeAll(installDom);
afterAll(removeDom);

test("the number waits while the window is hidden and then counts up from what was last seen", async () => {
  let visible = true, now = 0;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visible ? "visible" : "hidden" });
  const frames: FrameRequestCallback[] = [];
  const frame = spyOn(globalThis, "requestAnimationFrame").mockImplementation(next => frames.push(next));
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const element = (count: number) => <ReadsToday count={count} scope="local" lang="en" className="" open={() => {}} />;
  const view = await render(element(40));
  const text = () => view.container.textContent;
  try {
    expect(text()).toBe("40 AI reads today");
    visible = false;
    await act(async () => view.rerender(element(52)));
    expect(text()).toBe("40 AI reads today");
    visible = true;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    const seen = [text()];
    while (frames.length) {
      now += 300;
      await act(async () => frames.shift()!(now));
      seen.push(text());
    }
    expect(seen).toEqual(["40 AI reads today", "48 AI reads today", "52 AI reads today", "52 AI reads today"]);
  } finally {
    Reflect.deleteProperty(document, "visibilityState");
    frame.mockRestore();
    clock.mockRestore();
    await view.unmount();
  }
});
