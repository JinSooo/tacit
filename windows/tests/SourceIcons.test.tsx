import { test, open, expect } from "nsh/test";

const size = { platform: "windows", width: 420, height: 210 } as const;

test("WeChat uses the second installed icon candidate and drops it when the row changes", async () => {
  const a = await open("./SourceIcons.tsx", size);
  await a.press("id:wechat");
  await a.waitFor("weixin.exe,wechat.exe");
  await a.waitFor("id:source-app-icon");
  expect(a.layout("id:source-app-icon")!.width).toBe(28);
  await a.press("id:recording");
  await a.waitFor("id:source-app-icon", { state: "gone" });
  expect(a.layout("id:mark")!.width).toBe(28);
  expect(a.layout("id:mark")!.height).toBe(28);
});

test("an unreadable app image falls back in place without losing the source", async () => {
  const a = await open("./SourceIcons.tsx", size);
  // The portable headless renderer does not decode PNGs. The native
  // target rejects failImages and reports the real decoder error instead.
  try {
    await a.failImages("data:image/png*");
  } catch (error) {
    if ((error as { code?: string }).code !== "ERR_NSH_TEST_UNSUPPORTED") throw error;
  }
  await a.press("id:broken");
  await a.waitFor("weixin.exe,wechat.exe");
  await a.waitFor("id:service-icon-wechat");
  expect(a.count("id:source-app-icon")).toBe(0);
  expect(a.layout("id:service-icon-wechat")!.width).toBe(28);
  expect(a.layout("id:service-icon-wechat")!.height).toBe(28);
});
