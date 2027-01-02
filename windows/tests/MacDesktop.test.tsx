import { test, open, expect } from "nsh/test";
const size = { platform: "macos", width: 550, height: 526 } as const;

test("Mac backup menus send the selected index and discard the previous result", async () => {
  const a = await open("./MacDesktop.tsx", size);
  await a.press("表单");
  await a.waitFor("第一份");
  await a.press("id:form-point");
  await a.press("十二月三十一日");
  await a.waitFor("point 10 1");
  await a.waitFor("第二份");
  expect(a.texts().join("")).not.toContain("第一份");
  await a.keyboard.press("Escape");
  await a.waitFor("close 11");
});

test("Return cannot approve a destructive Mac sheet", async () => {
  const a = await open("./MacDesktop.tsx", size);
  await a.press("表单");
  await a.waitFor("删除备份");
  await a.keyboard.press("Enter");
  expect(a.texts().join("")).toContain("无操作");
  await a.press("id:form-close");
  await a.waitFor("close 10");
});

test("a paired Mac must acknowledge the phone warning before switching", async () => {
  const a = await open("./MacDesktop.tsx", size);
  await a.press("连接");
  await a.waitFor("id:service-switch");
  expect(a.texts().join("")).not.toContain("本机设置");
  await expect(a.press("id:service-switch")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  expect(a.texts().join("")).toContain("无操作");
  await a.press("id:service-phones");
  await a.waitFor("phones 10");
  await a.press("id:service-switch");
  await a.waitFor("switch 11");
});
