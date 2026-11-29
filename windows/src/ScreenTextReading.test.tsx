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
