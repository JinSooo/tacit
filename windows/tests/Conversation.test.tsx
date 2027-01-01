import { test, open, expect } from "nsh/test";

const sourceLines = Array.from({ length: 1800 }, (_, i) => {
  const clock = [14, Math.floor(i / 60), i % 60].map((n) => String(n).padStart(2, "0")).join(":");
  return "[" + clock + "] 我：测试谈话第 " + (i + 1) + " 句，明天整理试验用的种子。";
});
test("a summary point in a long conversation locates the source row even when it was not mounted", async () => {
  const a = await open("./Conversation.tsx", { platform: "windows", width: 1050, height: 770 });
  await a.waitFor("id:summary-expand");
  await a.press("id:summary-expand");
  await a.waitFor("id:point-0");
  await a.press("id:point-0");
  await a.waitFor("id:source-1679");
  await a.press("id:source-1679");
  await a.waitFor("id:original-1679");
  expect(a.texts().join(" ")).toContain("测试谈话第 1680 句");
  await a.press("id:show-readable");
  await a.waitFor("id:reading-turns");
});

test("select all spans 1,800 sentences even though the original list mounts only a few", async () => {
  const a = await open("./Conversation.tsx", { platform: "windows", width: 1050, height: 770 });
  await a.waitFor("id:show-original");
  await a.press("id:show-original");
  await a.waitFor("id:original-0");
  expect(a.layout("id:original-1799")).toBeNull();
  await a.keyboard.press("mod+a");
  await a.waitFor("id:copy-selected");
  const expected = sourceLines.join("\n");
  const length = expected.length;
  expect(a.texts()).toContain("已选 " + length + " 个字符");
  expect(a.layout("id:cut-selection")).not.toBeNull();
  // The in-app command writes to nsh/test's clipboard, never a system input.
  await a.press("id:copy-selected");
  await a.waitUntil(() => a.clipboard()?.length === length);
  expect(a.clipboard() === expected).toBe(true);
  await a.press("id:show-readable");
  await a.waitFor("id:copy-selected", { state: "gone" });
  await a.press("id:show-original");
  expect(a.layout("id:cut-selection")).toBeNull();
});
test("shift selection across recycled rows copies every intervening line to the isolated clipboard", async () => {
  const a = await open("./Conversation.tsx", { platform: "windows", width: 755, height: 560, clipboard: "" });
  await a.press("id:show-original");
  await a.waitFor("id:original-1");
  await a.drag("id:original-1", { x: -134, y: 0 });
  await a.waitFor("id:copy-selected");
  const rowHeight = a.layout("id:original-2")!.y - a.layout("id:original-1")!.y;
  await a.scroll("id:original-lines", rowHeight * 45);
  await a.waitFor("id:original-48");
  // Native selection can pin the anchor. The unmounted middle must still be copied.
  expect(a.layout("id:original-20")).toBeNull();
  await a.keyboard.down("shift");
  try {
    await a.drag("id:original-48", { x: -95, y: 0 });
  } finally {
    await a.keyboard.up("shift");
  }
  await a.waitFor("id:copy-selected");
  await a.press("id:copy-selected");
  await a.waitUntil(() => !!a.clipboard());
  const lines = a.clipboard()!.split("\n");
  expect(lines.length).toBe(48);
  expect(lines.slice(1, -1)).toEqual(sourceLines.slice(2, 48));
  expect(sourceLines[1]!.endsWith(lines[0]!)).toBe(true);
  expect(sourceLines[48]!.startsWith(lines[47]!)).toBe(true);
});

test("changing a reading copy requires confirmation for the selected model and leaves the transcript intact", async () => {
  const a = await open("./Conversation.tsx", { platform: "windows", width: 960, height: 715 });
  await a.waitFor("id:refine");
  await a.press("id:refine");
  await a.waitUntil(() => !!a.menu());
  const choice = a.menu()!.find((m) => m.label?.startsWith("高精度"))!;
  expect(choice.label).toContain("↓");
  await a.chooseMenuItem(choice.label!);
  await a.waitFor("id:start-refine");
  expect(a.texts().join(" ")).toContain("原文和默认设置不变");
  await a.press("id:start-refine");
  await a.waitUntil(() => a.texts().some((t) => t.includes("部分内容已更新")), { timeout: 4500 });
  await a.press("id:show-original");
  await a.waitFor("id:original-0");
  expect(a.texts()).toContain(sourceLines[0]!);
  expect(a.layout("id:refine")).toBeNull();
});

test("confirming transcription alone cannot download a model that fails verification", async () => {
  const a = await open("./Conversation.tsx", { platform: "windows", width: 960, height: 715 });
  await a.waitFor("id:refine");
  await a.press("id:refine");
  await a.waitUntil(() => !!a.menu());
  const choice = a.menu()!.find((m) => m.label?.startsWith("精细"))!;
  expect(choice.label).not.toContain("↓");
  await a.chooseMenuItem(choice.label!);
  await a.waitFor("id:start-refine");
  expect(a.texts()).not.toContain("下载并转写");
  await a.press("id:start-refine");
  await a.waitFor("precise download false");
  await a.waitFor("下载并转写", { timeout: 4500 });
  expect(a.texts().join(" ")).toContain("1.88 GB");
  await a.press("取消");
  expect(a.texts()).toContain("precise download false");
  await a.press("id:refine");
  await a.waitUntil(() => !!a.menu());
  const missing = a.menu()!.find((m) => m.label?.startsWith("精细"))!;
  expect(missing.label).toContain("↓");
  await a.chooseMenuItem(missing.label!);
  await a.press("下载并转写");
  await a.waitFor("precise download true");
  await a.waitUntil(() => a.texts().some((t) => t.includes("部分内容已更新")), { timeout: 4500 });
});
