import { test, open, expect } from "nsh/test";
test("the reader cannot be opened through a shortcut or escape before making the initial history choice", async () => {
  const a = await open("./Welcome.tsx", { platform: "windows", width: 1190, height: 790 });
  await a.waitFor("id:first-start");
  await a.keyboard.press("Escape");
  await a.keyboard.press("mod+f");
  expect(a.layout("id:sidebar")).toBeNull();
  expect(a.layout("id:search-query")).toBeNull();
  await a.press("id:first-start");
  await a.waitFor("id:sidebar");
  expect(a.layout("id:restore-dialog")).toBeNull();
  await a.keyboard.press("mod+f");
  await a.waitFor("id:search-query");
});
