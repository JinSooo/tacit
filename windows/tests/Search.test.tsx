import { test, open, expect } from "nsh/test";
test("search filters stay put as the question appears, results arrive and the field clears", async () => {
  const a = await open("./Search.tsx", { platform: "windows", width: 1080, height: 640 });
  await a.waitFor("id:date-filter");
  const y = a.layout("id:date-filter")!.y;
  await a.type("id:search-query", "手作");
  await a.waitFor("id:ask");
  expect(a.layout("id:date-filter")!.y).toBe(y);
  await a.waitFor("id:segment-lamps");
  expect(a.layout("id:date-filter")!.y).toBe(y);
  await a.press("id:clear-search");
  await a.waitFor("id:ask", { state: "gone" });
  expect(a.layout("id:date-filter")!.y).toBe(y);
});

test("IME composition cancels the pending search and submit only reads the final phrase once", async () => {
  const a = await open("./Search.tsx", { platform: "windows", width: 1080, height: 640 });
  await a.type("id:search-query", "手");
  await a.compose("id:search-query", "zuo");
  await a.wait(330);
  expect(a.texts()).toContain("queries=");
  await a.compose("id:search-query", "");
  await a.type("id:search-query", "作");
  await a.submit("id:search-query");
  await a.waitFor("id:segment-lamps");
  await a.wait(300);
  expect(a.texts()).toContain("queries=手作");
  expect(a.texts()).toContain("requests=0");
});

test("clearing the search prevents a slow reply from putting old hits back", async () => {
  const a = await open("./Search.tsx", { platform: "windows", width: 1080, height: 640 });
  await a.type("id:search-query", "慢查");
  await a.waitFor("text:queries=慢查");
  await a.press("id:clear-search");
  await a.wait(500);
  expect(a.layout("id:segment-lamps")).toBeNull();
  expect(a.layout("id:ask")).toBeNull();
  expect(a.texts()).toContain("requests=0");
});

test("partial search never triggers an automatic paid question; retry fetches the missing source", async () => {
  const a = await open("./Search.tsx", { platform: "windows", width: 1080, height: 770 });
  await a.type("search-query", "仙人掌");
  await a.submit("search-query");
  await a.waitFor("retry-part");
  await a.submit("search-query");
  expect(a.texts()).toContain("requests=0");
  await a.press("retry-part");
  await a.waitFor("retry-part", { state: "gone" });
  await a.press("ask");
  await a.waitFor("citation-1");
  expect(a.texts()).toContain("离线地图支持断点续传。");
  await a.type("follow-up", "再具体一点");
  await a.submit("follow-up");
  await a.waitFor("text:保留追问范围");
  await a.press("clear-search");
  await a.waitFor("ask-answer", { state: "gone" });
});
test("changing the main query cancels a registered ask and ignores the late answer", async () => {
  const a = await open("./Search.tsx", { platform: "windows", width: 1080, height: 770 });
  await a.type("search-query", "等待");
  await a.press("ask");
  await a.waitFor("text:requests=1");
  await a.type("search-query", "新词");
  await a.waitFor("text:cancelled");
  await a.wait(460);
  expect(a.texts().includes("离线地图支持断点续传。")).toBe(false);
});

test("overlapping search hits show three excerpts until expanded; the standalone result stays reachable", async () => {
  const a = await open("./Search.tsx", { platform: "windows", width: 1190, height: 1080 });
  await a.type("search-query", "灯罩");
  await a.submit("search-query");
  await a.waitFor("id:matches-lamps");
  expect(a.texts()).toContain("另有 2 条匹配");
  expect(a.layout("id:hit-third")).not.toBeNull();
  expect(a.layout("id:hit-fourth")).toBeNull();
  await a.press("id:matches-lamps");
  await a.waitFor("id:hit-fifth");
  expect(a.layout("id:hit-aside")).not.toBeNull();
  await a.press("id:matches-lamps");
  await a.waitFor("id:hit-fourth", { state: "gone" });
  expect(a.layout("id:hit-reference")).not.toBeNull();
});

test("search input navigates visible hits and toggles a segment without leaving the results", async () => {
  const a = await open("./Search.tsx", { platform: "windows", width: 1190, height: 1080 });
  await a.type("id:search-query", "灯罩");
  await a.submit("id:search-query");
  await a.waitFor("id:matches-lamps");
  await a.keyboard.press("ArrowDown");
  await a.keyboard.press("Enter");
  await a.waitFor("id:expanded-lamps");
  await a.keyboard.press("Enter");
  await a.waitFor("id:expanded-lamps", { state: "gone" });
  for (let i = 0; i < 4; i++) await a.keyboard.press("ArrowDown");
  await a.keyboard.press("Enter");
  await a.waitFor("id:hit-fifth");
  await a.keyboard.press("Escape");
  expect(a.value("id:search-query")).toBe("灯罩");
  await a.keyboard.press("Escape");
  expect(a.value("id:search-query")).toBe("");
  await a.keyboard.press("ArrowDown");
  await a.keyboard.press("Enter");
  expect(a.value("id:search-query")).toBe("灯罩");
  await a.waitFor("id:matches-lamps");
  expect(a.layout("id:hit-fifth")).toBeNull();
});

test("two visible project dates share an overlapping timezone lookup only within the live search", async () => {
  const a = await open("./Search.tsx", { platform: "windows", width: 1080, height: 880 });
  for (const count of [1, 2]) {
    await a.type("id:search-query", "共读");
    await a.submit("id:search-query");
    await a.waitFor("id:segment-paper-2026-05-08");
    await a.waitFor("id:segment-paper-2026-05-10");
    await a.wait(150);
    expect(a.texts()).toContain("adjacent=" + count);
    await a.press("id:clear-search");
    await a.waitFor("id:segment-paper-2026-05-10", { state: "gone" });
  }
});

test("project names reflect the whole diary day, with a single read shared by matching segments", async () => {
  const a = await open("./Search.tsx", { platform: "windows", width: 1040, height: 860 });
  await a.type("id:search-query", "手作");
  await a.submit("id:search-query");
  await a.waitFor("id:segment-lamps");
  await a.waitFor("纸灯工坊");
  expect(a.texts().filter((v) => v === "纸灯工坊").length).toBe(2);
  expect(a.texts()).toContain("day-reads=1");
  await a.press("id:clear-search");
  await a.waitFor("id:segment-lamps", { state: "gone" });
  expect(a.texts()).not.toContain("纸灯工坊");
});

test("Mac arrow keys select the accessible result while leaving the query editable", async () => {
  const a = await open("./Search.tsx", { platform: "macos", width: 1190, height: 1080 });
  await a.type("id:search-query", "灯罩");
  await a.submit("id:search-query");
  await a.waitFor("id:hit-third");
  for (let i = 0; i < 4; i++) await a.keyboard.press("ArrowDown");
  const match = a.accessibility("id:hit-third");
  expect(match?.selected).toBe(true);
  expect(match?.name).toContain("灯罩");
  await a.keyboard.press("ArrowUp");
  expect(a.accessibility("id:hit-third")?.selected).toBe(false);
  expect(a.value("id:search-query")).toBe("灯罩");
});
