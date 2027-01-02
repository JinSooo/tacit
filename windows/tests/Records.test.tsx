import { test, open, expect } from "nsh/test";
const size = { platform: "windows" as const, width: 1040, height: 750 };
test("changing the selected record removes its old content and private records offer no quote action", async () => {
  const a = await open("./Records.tsx", size);
  await a.waitFor("id:record-more");
  await a.press("id:second");
  await a.waitFor("私人笔记");
  await a.press("id:record-more");
  await a.waitUntil(() => !!a.menu());
  expect(a.menu()!.some((item) => item.label === "选一句原话")).toBe(false);
  await a.closeMenu();
  // AppKit clears the menu model before it stops consuming clicks on the window.
  await a.wait(320);
  await a.waitUntil(() => !a.menu());
  expect(a.texts().join("")).not.toContain("木棉");
  await a.press("id:first");
  await a.waitFor("试验记录甲");
  await a.waitFor("id:record-more");
  expect(a.texts().join("")).not.toContain("私人笔记");
  await a.press("id:marked");
  await a.waitFor("id:record-body", { state: "gone" });
  expect(a.texts().join("")).not.toContain("木棉");
});
test("a quote selection after CRLF maps back to the persisted version before marking", async () => {
  const a = await open("./Records.tsx", size);
  await a.waitFor("id:record-more");
  await a.press("id:record-more");
  await a.waitUntil(() => !!a.menu());
  expect(
    a
      .menu()!
      .filter((m) => m.label)
      .map((m) => m.label),
  ).toEqual(["修正…", "选一句原话", "AI 读过没有", "删除…"]);
  await a.chooseMenuItem("选一句原话");
  await a.waitFor("id:quote-text");
  await a.waitFor("id:toggle-mark");
  await a.press("id:toggle-mark");
  await a.waitFor("取消重点");
  await a.keyboard.press("escape");
  await a.waitFor("marked");
});
test("a conflicting edit keeps the draft and a deliberate retry targets the current revision", async () => {
  const a = await open("./Records.tsx", size);
  await a.waitFor("id:record-more");
  await a.press("id:record-more");
  await a.chooseMenuItem("修正…");
  await a.waitFor("id:correction-text");
  await a.clear("id:correction-text");
  await a.type("id:correction-text", "校对后的记录");
  await a.compose("id:correction-text", "xiu");
  await expect(a.press("id:save-correction")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await a.compose("id:correction-text", "");
  await a.press("id:save-correction");
  await a.waitFor("其他窗口的新稿");
  expect(a.value("id:correction-text")).toBe("校对后的记录");
  await a.press("id:save-correction");
  await a.waitFor("saved");
  await a.waitFor("校对后的记录");
  // The original opens automatically because it contains the search match.
  expect(a.texts().join("")).toContain("木棉");
  await a.press("id:toggle-history");
  expect(a.texts().join("")).not.toContain("木棉");
});
test("deleting an original is explicit and removes it from the visible reader", async () => {
  const a = await open("./Records.tsx", size);
  await a.waitFor("id:record-more");
  await a.press("id:record-more");
  await a.chooseMenuItem("删除…");
  await a.waitFor("id:confirm-delete-record");
  await a.press("id:confirm-delete-record");
  await a.waitFor("deleted");
  await a.waitFor("id:record-body", { state: "gone" });
  expect(a.texts().join("")).not.toContain("木棉");
});
