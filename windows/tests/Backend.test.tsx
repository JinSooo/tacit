import { test, open, expect } from "nsh/test";
async function start(scenario: string) {
  const a = await open("./Backend.tsx", { platform: "windows", width: 1190, height: 940 });
  await a.waitFor(scenario);
  await a.press(scenario);
  await a.waitFor("id:backend");
  return a;
}
test("backend preview must be reconfirmed when a phone appeared before commit", async () => {
  const a = await start("local");
  await a.press("id:remote-connect");
  await a.type("id:remote-invite", "view");
  await a.waitFor("请使用有管理权限的邀请链接。");
  expect(a.enabled("id:remote-check")).toBe(false);
  await a.clear("id:remote-invite");
  await a.type("id:remote-invite", "synthetic");
  await a.waitFor("示例中枢");
  await a.press("id:remote-check");
  await a.waitFor("id:remote-next");
  await a.press("id:remote-next");
  await a.waitFor("外出用手机");
  expect(a.texts().join("")).toContain("3 条");
  expect(a.enabled("id:remote-commit")).toBe(false);
  await a.press("id:remote-ack");
  await a.press("id:remote-commit");
  await a.waitFor("新增手机");
  expect(a.enabled("id:remote-commit")).toBe(false);
  expect(a.texts().join("")).not.toContain("committed");
  await a.press("id:remote-ack");
  await a.press("id:remote-commit");
  await a.waitFor("committed 3");
});
test("a frozen service rejects another service's invitation and can only repair the same identity", async () => {
  const a = await start("frozen");
  await a.press("id:remote-repair");
  await a.type("id:remote-invite", "wrong");
  await a.waitFor("请粘贴当前后台签发的邀请链接，连接其他后台前需先切回这台电脑。");
  expect(a.enabled("id:remote-check")).toBe(false);
  await a.clear("id:remote-invite");
  await a.type("id:remote-invite", "synthetic");
  await a.waitFor("示例中枢");
  await a.press("id:remote-check");
  await a.waitFor("id:remote-next");
  await a.press("id:remote-next");
  await a.waitFor("committed 0");
});
test("replacement expiry blocks commit and permits starting over", async () => {
  const a = await start("expired");
  await a.press("id:remote-repair");
  await a.type("id:remote-invite", "expired");
  await a.waitFor("示例中枢");
  await a.press("id:remote-check");
  await a.waitFor("邀请链接已过期，请返回并粘贴新链接。");
  expect(a.enabled("id:remote-next")).toBe(false);
  await a.press("id:target-back");
  expect(a.value("id:remote-invite")).toBe("");
});
test("uploads keep the local backup locked until completed", async () => {
  const a = await start("upload");
  await a.waitFor("id:remote-toggle");
  expect(a.enabled("id:remote-delete")).toBe(false);
  await a.press("id:remote-toggle");
  await a.waitFor("paused");
});
test("relay management requires direct access", async () => {
  const a = await start("mailbox");
  await a.waitFor("管理远端后台和使用 AI 工具需要直连。");
  expect(a.enabled("id:remote-models")).toBe(false);
});
test("sync issues can be retried, deletion warns about local-only records, return uses preview", async () => {
  const a = await start("issues");
  await a.waitUntil(() => a.enabled("id:remote-models"));
  await a.press("id:remote-details");
  await a.waitFor("id:retry-01ARZ3NDEKTSV4RRFFQ69G5FAV");
  await a.press("id:retry-01ARZ3NDEKTSV4RRFFQ69G5FAV");
  await a.press("关闭 >> nth=0");
  await a.waitFor("retry true");
  await a.press("id:remote-delete");
  await a.waitFor("备份里仅存在于这台电脑的记录会永久删除。");
  await a.press("取消");
  await a.press("id:remote-return");
  await a.waitFor("id:confirm-return");
  await a.press("id:confirm-return");
  await a.waitFor("allow empty false");
});
test("empty return is only permitted after preview", async () => {
  const a = await start("empty");
  await a.press("id:remote-return");
  await a.waitFor("id:confirm-return");
  await a.press("id:confirm-return");
  await a.waitFor("allow empty true");
});
test("only the original action can be resumed or cancelled after interruption", async () => {
  const a = await start("interrupted");
  await a.waitFor("上次切回尚未完成。");
  expect(a.enabled("id:remote-delete")).toBe(false);
  await a.press("id:return-cancel");
  await a.waitFor("cancelled return");
});
test("an interrupted repair can resume", async () => {
  const a = await start("repair");
  await a.press("id:remote-resume");
  await a.waitFor("recovered");
});
test("a retained service can be reached through a manual address without a new invitation", async () => {
  const a = await start("retained");
  await a.press("id:remote-reconnect-hub-sample02");
  await a.waitFor("id:direct-address");
  await a.type("id:direct-address", "https://example.test");
  await a.press("id:remote-check");
  await a.waitFor("id:remote-next");
  await a.press("id:target-back");
  await a.waitFor("cancelled");
});
test("port edits validate bounds and wait for the service to come back on the new port", async () => {
  const a = await start("offline");
  await a.waitUntil(() => a.value("id:hub-port") === "47823");
  await a.clear("id:hub-port");
  await a.type("id:hub-port", "100");
  expect(a.enabled("id:apply-port")).toBe(false);
  await a.clear("id:hub-port");
  await a.type("id:hub-port", "47925");
  await a.press("id:apply-port");
  await a.waitFor("offline port 47925");
  await a.waitFor("端口已更新。");
});
