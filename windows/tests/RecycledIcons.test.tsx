import { test, open, expect } from "nsh/test";

const size = { platform: "windows", width: 450, height: 440 } as const;

test("a late WeChat icon never paints over a recycled recording row", async () => {
  const a = await open("./RecycledIcons.tsx", size);
  await a.press("id:wechat");
  await a.waitFor("reads 1");
  await a.waitFor("id:service-icon-wechat");
  await a.press("id:other");
  await a.waitFor("id:service-icon-wechat", { state: "gone" });
  await a.press("id:resolve");
  await a.waitFor("settled");
  expect(a.count("id:source-app-icon")).toBe(0);
  expect(a.count("id:service-icon-wechat")).toBe(0);
  expect(a.layout("id:slot")!.width).toBe(28);

  await a.press("id:wechat");
  await a.waitFor("id:source-app-icon");
  expect(a.texts()).toContain("reads 1");
  expect(a.count("id:source-app-icon")).toBe(1);
});

test("an empty result can be retried on the next row without growing its slot", async () => {
  const a = await open("./RecycledIcons.tsx", size);
  await a.press("id:wechat");
  await a.waitFor("reads 1");
  await a.press("id:absent");
  await a.waitFor("settled");
  await a.waitFor("id:service-icon-wechat");
  await a.press("id:other");
  await a.waitFor("id:service-icon-wechat", { state: "gone" });
  await a.press("id:wechat");
  await a.waitFor("reads 2");
  await a.waitFor("id:source-app-icon");
  expect(a.layout("id:slot")!.width).toBe(28);
});

test("WeChat variants share a slot without hiding WeCom or Codex in either language", async () => {
  const a = await open("./RecycledIcons.tsx", size);
  await a.press("id:group");
  for (const lang of ["zh", "en"]) {
    if (lang === "en") await a.press("id:language");
    await a.waitFor(lang);
    await a.waitFor("id:service-icon-wechat");
    expect(a.count("id:service-icon-wechat")).toBe(1);
    expect(a.count("id:service-icon-wecom")).toBe(1);
    expect(a.count("id:service-icon-codex")).toBe(1);
    expect(a.layout("id:service-icon-wechat")!.width).toBe(16);
    expect(a.layout("id:slot")!.width).toBe(56);
  }
});
