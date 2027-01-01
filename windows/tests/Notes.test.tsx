import { test, open, expect } from "nsh/test";
const view = { platform: "windows", width: 1240, height: 950 } as const;
async function note() {
  const a = await open("./Notes.tsx", view);
  await a.press("id:previous-day");
  await a.waitFor("昨天");
  await a.press("id:add-note");
  await a.waitFor("id:note-title");
  return a;
}
test("compact clocks and arrows set a span, a lost receipt keeps the draft and retries the same note ID", async () => {
  const a = await note();
  await a.type("id:note-title", " 布置  展台 ");
  await a.type("id:note-text", "左侧摆样品");
  await a.clear("id:note-start");
  await a.type("id:note-start", "0930");
  expect(a.value("id:note-start")).toBe("09:30");
  await a.keyboard.press("up");
  expect(a.value("id:note-start")).toBe("09:31");
  await a.press("id:toggle-end");
  await a.clear("id:note-end");
  await a.type("id:note-end", "09:20");
  await a.waitFor("结束时间不能早于开始时间。");
  await expect(a.press("id:save-note")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await a.clear("id:note-end");
  await a.type("id:note-end", "11:00");
  await a.press("id:save-note");
  await a.waitFor("1 same span 09:31 11:00 布置 展台 左侧摆样品");
  expect(a.value("id:note-text")).toBe("左侧摆样品");
  await a.press("id:save-note");
  await a.waitFor("2 same span 09:31 11:00 布置 展台 左侧摆样品");
  await a.waitFor("id:note", { state: "gone" });
  await a.waitFor("昨天");
});
test("editing a retry gives the changed note a new ID, choosing a new date preserves the clock", async () => {
  const a = await note();
  await a.type("id:note-title", "联络场地");
  await a.clear("id:note-start");
  await a.type("id:note-start", "0000");
  await a.press("id:note-start-day");
  await a.waitFor("id:calendar");
  await a.press("id:calendar-today");
  expect(a.value("id:note-start")).toBe("00:00");
  await a.press("id:save-note");
  await a.waitFor("1 same event 00:00 联络场地");
  await a.type("id:note-text", "换到大厅");
  await a.press("id:save-note");
  await a.waitFor("2 changed event 00:00 联络场地 换到大厅");
  await a.waitFor("id:note", { state: "gone" });
  await a.waitFor("今天");
});
test("IME composition in the title or body blocks save and an incomplete time shows no premature warning", async () => {
  const a = await note();
  await a.type("id:note-title", "候鸟");
  for (const field of ["id:note-title", "id:note-text"]) {
    await a.compose(field, "tupian");
    await expect(a.press("id:save-note")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
    await a.compose(field, "");
  }
  await a.clear("id:note-start");
  await a.type("id:note-start", "1");
  expect(a.texts()).not.toContain("请输入有效时间，例如 09:30。");
  await expect(a.press("id:save-note")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(a.texts()).toContain("no notes");
  await a.type("id:note-start", "668");
  await a.waitFor("请输入有效时间，例如 09:30。");
});
test("an empty day links to the nearest earlier day or the first later one", async () => {
  const a = await open("./Notes.tsx", view);
  await a.press("id:previous-day");
  await a.waitFor("id:previous-active-day");
  await a.press("id:previous-active-day");
  await a.waitFor("id:segment-earlier-activity-seed");
  await a.keyboard.press("alt+y");
  await a.waitFor("id:next-active-day");
  await a.press("id:next-active-day");
  await a.waitFor("id:segment-old-activity");
});
