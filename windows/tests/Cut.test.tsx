import { test, open, expect } from "nsh/test";
const size = { platform: "windows" as const, width: 1080, height: 900 };
test("a lost commit reply checks the operation once and shows each delivery independently", async () => {
  const a = await open("./Cut.tsx", size);
  await a.press("id:lost");
  await a.waitFor("id:confirm-cut");
  await a.press("id:confirm-cut");
  await a.waitFor("id:cut-receipt");
  const text = a.texts().join("");
  for (const label of ["清理失败", "需要升级", "已清理", "离线设备"]) expect(text).toContain(label);
  await a.press("id:close-cut");
  await a.waitFor("empty");
  expect(a.texts()).toContain("commits=1 previews=1");
});
test("a change needs a second explicit confirmation", async () => {
  const a = await open("./Cut.tsx", size);
  await a.press("id:changed");
  await a.waitFor("id:confirm-cut");
  await a.press("id:confirm-cut");
  await a.waitFor("预览已更新，请重新确认");
  await a.press("id:confirm-cut");
  await a.waitFor("id:cut-receipt");
  await a.press("id:close-cut");
  await a.waitFor("commits=2 previews=2");
});
test("an unmapped line prevents commit and cancelling closes the plan", async () => {
  const a = await open("./Cut.tsx", size);
  await a.press("id:unknown");
  await a.waitFor("id:confirm-cut");
  await expect(a.press("id:confirm-cut")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await a.keyboard.press("escape");
  await a.waitFor("cancelled");
});
test("cancelling while the preview is in flight releases the later plan", async () => {
  const a = await open("./Cut.tsx", size);
  await a.press("id:slow");
  await a.waitFor("id:segment-cut");
  await a.keyboard.press("escape");
  await a.waitFor("cancelled");
});
