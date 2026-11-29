import { expect, test } from "bun:test";
import { readingText } from "./ActivityRecords";

// Screen text read from a screenshot arrives as short broken lines; the page joins runs of them.
test("broken screen lines are joined into readable ones for screen records only", () => {
  const body = ["Tacit FiKture", "文件", "编辑", "", "第一行：虚构的会议纪要 meeting-notes-17", "Third line about the garden schedule", "查看", "帮助"].join("\n");
  expect(readingText({ source: "windows.screen", body }, "en").split("\n")).toEqual([
    "Tacit FiKture",
    "文件 · 编辑",
    "",
    "第一行：虚构的会议纪要 meeting-notes-17",
    "Third line about the garden schedule",
    "查看 · 帮助",
  ]);
  // The stored text is untouched, and records from other sources are shown as they are.
  expect(readingText({ source: "claude_code.session", body }, "en")).toBe(body);
});

test("English localizes stored speaker markers without rewriting captured screen or browser text", () => {
  const body = "我：虚构花园计划的第一项是种下一棵苹果树。\n其他人：周日下午会带工具来帮忙。\n[我]把水壶放在门口，等大家来了再用。";
  for (const source of ["windows.screen", "windows.browser", "manual"]) {
    expect(readingText({ source, body }, "en")).toBe(body);
  }
  const translated = "Me：虚构花园计划的第一项是种下一棵苹果树。\nOthers：周日下午会带工具来帮忙。\n[Me]把水壶放在门口，等大家来了再用。";
  for (const source of ["windows.audio", "codex.session"]) {
    expect(readingText({ source, body }, "en")).toBe(translated);
  }
});
