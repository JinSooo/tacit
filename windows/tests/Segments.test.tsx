import { open, test, expect } from "nsh/test";
const view = { platform: "windows", width: 1360, height: 1100 } as const;
async function preview(action: string) {
  const a = await open("./Segments.tsx", view);
  await a.waitFor("id:segment-today-activity-seed");
  await a.press("id:segment-today-activity-seed");
  await a.press("id:" + action + "-today-activity-seed");
  await a.waitFor("id:edit-segment");
  return a;
}
test("cancel leaves originals intact, a pending delete hides the activity and overview, denial restores both", async () => {
  const a = await preview("delete");
  await a.keyboard.press("escape");
  await a.waitFor("id:edit-segment", { state: "gone" });
  expect(a.texts()).toContain("writes 0");
  await a.waitFor("id:overview");
  await a.press("id:delete-today-activity-seed");
  await a.press("id:segment-confirm");
  await a.waitFor("writes 1");
  expect(a.texts().join(" ")).toContain("DELETE today-seed,today-screen 种子包装只写");
  await a.waitFor("id:segment-today-activity-seed", { state: "gone" });
  expect(a.layout("id:overview")).toBeNull();
  await a.keyboard.press("alt+x");
  await a.waitFor("这台设备没有权限改写或删除这段。");
  await a.waitFor("id:segment-today-activity-seed");
  await a.waitFor("id:overview");
  expect(a.texts()).toContain("writes 1");
});
test("a changed segment needs confirmation of the new description before its originals can be removed", async () => {
  const a = await preview("delete");
  await a.press("id:segment-confirm");
  await a.keyboard.press("alt+c");
  await a.waitFor("这段有变化，请核对更新后的内容再确认。");
  expect(a.texts()).toContain("换种会改在上午");
  expect(a.texts()).toContain("writes 1");
  await a.press("id:segment-confirm");
  await a.waitFor("writes 2");
  expect(a.texts().join(" ")).toContain("DELETE today-seed,today-screen 换种会改在上");
  await a.keyboard.press("alt+s");
  await a.waitFor("cleared");
  await a.waitFor("id:segment-today-activity-atlas");
  expect(a.layout("id:segment-today-activity-seed")).toBeNull();
});
test("rewrite keeps the draft through a conflict and never overwrites the new version automatically", async () => {
  const a = await preview("rewrite");
  await a.clear("id:description");
  await a.type("id:description", "摆好展示架");
  await a.compose("id:description", "xiu");
  await expect(a.press("id:segment-confirm")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await a.compose("id:description", "");
  await a.press("id:segment-confirm");
  await a.keyboard.press("alt+c");
  await a.waitFor("这段有变化，请核对更新后的内容再确认。");
  expect(a.value("id:description")).toBe("摆好展示架");
  expect(a.texts()).toContain("writes 1");
  await a.press("id:segment-confirm");
  await a.waitFor("writes 2");
  expect(a.texts().join(" ")).toContain("PATCH today-seed,today-screen 换种会改在上 摆好展示架");
  await a.keyboard.press("alt+s");
  await a.waitFor("id:edit-segment", { state: "gone" });
  await a.waitFor("摆好展示架");
});
test("withdrawal uses exclude without a delete request, and a quota failure is shown", async () => {
  const a = await preview("withdraw");
  await a.press("id:segment-confirm");
  await a.waitFor("POST today-seed,today-screen");
  await a.keyboard.press("alt+r");
  await a.waitFor("已达到删除额度，这次没有删除任何记录。");
  expect(a.texts()).toContain("writes 1");
  await a.press("id:segment-confirm");
  await a.keyboard.press("alt+s");
  await a.waitFor("cleared");
});
test("a conflict from before lock must never reopen its confirmation on unlock", async () => {
  const a = await preview("delete");
  await a.press("id:segment-confirm");
  await a.waitFor("writes 1");
  await a.keyboard.press("alt+l");
  await a.keyboard.press("alt+c");
  await a.keyboard.press("alt+u");
  await a.waitFor("id:segment-today-activity-seed");
  expect(a.layout("id:edit-segment")).toBeNull();
  expect(a.texts()).toContain("writes 1");
});

test("permission loss dismisses the existing deletion prompt without sending a write", async () => {
  const a = await preview("delete");
  await a.keyboard.press("alt+p");
  await a.waitFor("id:edit-segment", { state: "gone" });
  expect(a.texts()).toContain("writes 0");
  expect(a.layout("id:delete-today-activity-seed")).toBeNull();
});
