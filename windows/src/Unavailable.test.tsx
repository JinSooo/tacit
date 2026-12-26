import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import type { RecordSummary, TimelineFocus } from "./backendTypes";
import { click, deferred, installDom, removeDom, render, settle } from "./testing";

const searches: string[] = [];
const locations: string[] = [];
const detailReads: string[] = [];
const recordQueries: { q: string; filter?: { from: string; to: string; source?: string } }[] = [];
let records: (RecordSummary & { body?: string })[] = [];
let locate = async () => ({ date: "2026-02-01", segment_id: null });
mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    timeline: async (filter: { q?: string }) => { searches.push(filter.q ?? ""); return { days: [], next_cursor: null }; },
    recordSources: async () => [...new Set(records.map(row => row.source))],
    searchRecords: async (q: string, _cursor?: string, filter?: { from: string; to: string; source?: string }) => {
      recordQueries.push({ q, filter });
      return { records: records.filter(r => !filter || (!filter.source || r.source === filter.source)
        && Date.parse(r.t_start) >= Date.parse(filter.from) && Date.parse(r.t_start) <= Date.parse(filter.to)), next_cursor: null };
    },
    timelineLocation: async (id: string) => { locations.push(id); return locate(); },
    record: async (id: string) => { detailReads.push(id); return null; },
    icon: async () => null,
  },
}));
const { SearchPage } = await import("./search/SearchPage");
const { ProjectMissing } = await import("./projects/ProjectPage");

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  records = [];
  recordQueries.length = 0;
  locations.length = 0;
  detailReads.length = 0;
  locate = async () => ({ date: "2026-02-01", segment_id: null });
});

const search = (ready: boolean) => <SearchPage lang="en" projects={[]} open={() => {}} openTask={() => {}} openRecord={() => {}} query="garden" setQuery={() => {}} ready={ready} />;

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
  expect(view.container.textContent).toContain("No matching activities or records.");
  await view.unmount();
});

test("an empty search box stays quiet while the background is away", async () => {
  const view = await render(<SearchPage lang="en" projects={[]} open={() => {}} openTask={() => {}} openRecord={() => {}} query="" setQuery={() => {}} ready={false} />);
  await settle();
  expect(view.container.textContent).not.toContain("unavailable");
  await view.unmount();
});

const original = (id: string, title: string, body?: string) => ({
  id, title, body, source: "manual.note", t_start: "2026-02-02T09:00:00", t_end: "2026-02-02T09:03:00",
});

test("Chinese search marks real body and title hits without reading individual records", async () => {
  records = [
    original("a", "现场笔记", "前".repeat(40) + "\n  借阅台\n  查登记表，借阅台" + "后".repeat(40)),
    original("b", "借阅台", "只在标题命中，正文不该显示"),
    original("c", "借阅台"),
  ];
  const view = await render(<SearchPage lang="zh" projects={[]} open={() => {}} openTask={() => {}} openRecord={() => {}} query=" 借阅台 " setQuery={() => {}} ready />);
  try {
    const rows = view.container.querySelectorAll(".search-record");
    expect(rows).toHaveLength(3);
    expect(rows[0]!.querySelector("mark")?.textContent).toBe("借阅台");
    expect(rows[0]!.querySelector(".search-record-snippet")?.textContent)
      .toBe("…" + "前".repeat(17) + " 借阅台 查登记表，借阅台" + "后".repeat(40));
    expect(rows[1]!.textContent).toContain("借阅台");
    expect(rows[1]!.textContent).not.toContain("正文不该显示");
    for (const row of [rows[1]!, rows[2]!]) {
      expect(row.querySelector(".search-record-heading mark")?.textContent).toBe("借阅台");
      expect(row.querySelector(".search-record-snippet")).toBeNull();
    }
    expect(detailReads).toEqual([]);
  } finally { await view.unmount(); }
});

test("a multi-term search highlights both words when they are separated", async () => {
  records = [original("terms", "花园笔记", "登记表放在温室，第二天搬去借阅台。")];
  const view = await render(<SearchPage lang="zh" projects={[]} open={() => {}} openTask={() => {}} openRecord={() => {}} query="借阅台 登记表" setQuery={() => {}} ready />);
  try {
    const row = view.container.querySelector(".search-record");
    expect(Array.from(row?.querySelectorAll("mark") ?? [], mark => mark.textContent)).toEqual(["登记表", "借阅台"]);
    expect(row?.querySelector(".search-record-snippet")?.textContent).toBe("登记表放在温室，第二天搬去借阅台。");
    expect(detailReads).toEqual([]);
    expect(row?.querySelector(".search-record-duration")?.textContent).toBe("3 分钟");
  } finally { await view.unmount(); }
});

test("the full phrase anchors the excerpt and accents remain in all its highlights", async () => {
  const prefix = "前".repeat(24);
  records = [original("phrase", "Garden note", `Café ${prefix} café   noir, then CAFE\u0301.`)];
  const view = await render(<SearchPage lang="en" projects={[]} open={() => {}} openTask={() => {}} openRecord={() => {}} query="cafe noir" setQuery={() => {}} ready />);
  try {
    const snippet = view.container.querySelector(".search-record-snippet");
    expect(snippet?.textContent).toBe(`…${prefix.slice(-17)} café noir, then CAFE\u0301.`);
    expect(Array.from(snippet?.querySelectorAll("mark") ?? [], mark => mark.textContent)).toEqual(["café noir", "CAFE\u0301"]);
  } finally { await view.unmount(); }
});

test("overlapping hits are highlighted once without splitting original text", async () => {
  records = [original("overlap", "Garden note", "ababa, then aba.")];
  const view = await render(<SearchPage lang="en" projects={[]} open={() => {}} openTask={() => {}} openRecord={() => {}} query="aba ab" setQuery={() => {}} ready />);
  try {
    const snippet = view.container.querySelector(".search-record-snippet");
    expect(snippet?.textContent).toBe("ababa, then aba.");
    expect(Array.from(snippet?.querySelectorAll("mark") ?? [], mark => mark.textContent)).toEqual(["ababa", "aba"]);
  } finally { await view.unmount(); }
});

test("a record result locates the original, while a cleared search ignores a pending navigation", async () => {
  records = [{ ...original("correction", "登记表", "修订后的登记表"), corrects: "original" }];
  const jumps: TimelineFocus[] = [];
  function Search() {
    const [query, setQuery] = useState("登记表");
    return <SearchPage lang="zh" projects={[]} open={focus => jumps.push(focus)} openTask={() => {}} openRecord={() => {}} query={query} setQuery={setQuery} ready />;
  }
  const view = await render(<Search />);
  try {
    const findRow = () => view.container.querySelector(".search-record");
    await click(findRow());
    expect(locations).toEqual(["correction"]);
    expect(jumps).toEqual([{ day: "2026-02-01", record: "original", search: { version: "correction", query: "登记表" } }]);
    const late = deferred<Awaited<ReturnType<typeof locate>>>();
    locate = () => late.promise;
    await click(findRow());
    await click(view.container.querySelector('button[aria-label="清除搜索"]'));
    late.resolve({ date: "2026-02-01", segment_id: null });
    await settle();
    expect((view.container.querySelector("input") as HTMLInputElement).value).toBe("");
    expect(findRow()).toBeNull();
    expect(jumps).toHaveLength(1);
  } finally { await view.unmount(); }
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

test("date and source find a recording without remembering its words", async () => {
  const day = new Date();
  day.setHours(12, 0, 0, 0);
  const row = { id: "fan", kind: "event", source: "mac.audio", t_start: day.toISOString(), title: "温室走访", body: "风机有低频共振。", sensitivity: "normal" } as const;
  records = [row, { ...row, id: "other", source: "mac.wechat", body: "不同来源" },
    { ...row, id: "yesterday", t_start: new Date(day.getTime() - 86_400_000).toISOString(), body: "另一天" }];
  searches.length = 0;
  const view = await render(<SearchPage lang="zh" projects={[]} open={() => {}} openTask={() => {}} openRecord={() => {}}
    query="" setQuery={() => {}} ready />);
  try {
    expect(recordQueries).toHaveLength(0);
    // Opening the date choice alone filters nothing; picking a day does.
    await click(view.container.querySelector(".record-search-filters button"));
    expect(recordQueries).toHaveLength(0);
    const date = view.container.querySelector('select[aria-label="日期"]') as HTMLSelectElement;
    await act(async () => { date.value = "今天"; date.dispatchEvent(new Event("change", { bubbles: true })); });
    const source = view.container.querySelector('select[aria-label="来源"]') as HTMLSelectElement;
    await act(async () => { source.value = "mac.audio"; source.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle();
    expect(recordQueries.at(-1)).toMatchObject({ q: "", filter: { source: "mac.audio" } });
    expect(searches).toHaveLength(0);
    expect(view.container.textContent).toContain(row.body);
    expect(view.container.textContent).not.toContain("不同来源");
    expect(view.container.textContent).not.toContain("另一天");
    await click(view.container.querySelector(".search-reset"));
    expect(view.container.textContent).not.toContain(row.body);
  } finally { await view.unmount(); }
});
