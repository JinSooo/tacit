import { test, open, expect } from "nsh/test";
test("controls", async () => {
  const a = await open("./Controls.tsx", { platform: "windows", width: 1080, height: 640 });
  await a.press("id:pick");
  await a.press("工具");
  expect(a.texts()).toContain("工具");
  await a.press("id:button");
  expect(a.texts().includes("zh")).toBe(true);
});

test("Chinese setting labels and secondary text request the Windows CJK fallback at regular weight", async () => {
  const a = await open("./Controls.tsx", { platform: "windows", width: 760, height: 620 });
  for (const text of ["示例", "能看到这条说明", "开始"]) {
    const span = a.spanStyle("text:" + text);
    expect(span.fontFamily ?? "").toContain("Microsoft YaHei UI");
    expect(span.fontWeight).toBe(400);
  }
});
