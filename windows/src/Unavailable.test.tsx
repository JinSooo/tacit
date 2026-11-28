import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { installDom, removeDom, render, settle } from "./testing";

const searches: string[] = [];
mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    timeline: async (filter: { q?: string }) => { searches.push(filter.q ?? ""); return { days: [], next_cursor: null }; },
    searchRecords: async () => ({ records: [], next_cursor: null }),
    icon: async () => null,
  },
}));
const { SearchPage } = await import("./SearchPage");
const { ProjectMissing } = await import("./ProjectPage");

beforeAll(installDom);
afterAll(removeDom);

const search = (ready: boolean) => <SearchPage lang="en" projects={[]} open={() => {}} openTask={() => {}} query="garden" setQuery={() => {}} ready={ready} />;

test("searching while the background is away says so, and searches by itself once it is back", async () => {
  searches.length = 0;
  const view = await render(search(false));
  await settle(300);
  expect(view.container.textContent).toContain("unavailable right now");
  expect(searches).toEqual([]);
  await act(async () => view.rerender(search(true)));
  await settle(300);
  expect(searches).toEqual(["garden"]);
  expect(view.container.textContent).not.toContain("unavailable right now");
  expect(view.container.textContent).toContain("No matching records");
  await view.unmount();
});

test("an empty search box stays quiet while the background is away", async () => {
  const view = await render(<SearchPage lang="en" projects={[]} open={() => {}} openTask={() => {}} query="" setQuery={() => {}} ready={false} />);
  await settle();
  expect(view.container.textContent).not.toContain("unavailable");
  await view.unmount();
});

test("a project page whose project is missing explains an unavailable background instead of staying blank", async () => {
  let left = 0;
  const page = (ready: boolean, loaded: boolean) => <ProjectMissing lang="en" ready={ready} loaded={loaded} leave={() => { left += 1; }} />;
  const view = await render(page(false, false));
  expect(view.container.textContent).toContain("unavailable right now");
  await act(async () => view.rerender(page(true, false)));
  expect(left).toBe(0);
  expect(view.container.textContent).not.toContain("unavailable right now");
  // A list that loaded and still lacks the project means it was removed: leave the page.
  await act(async () => view.rerender(page(true, true)));
  expect(left).toBe(1);
  await view.unmount();
});
