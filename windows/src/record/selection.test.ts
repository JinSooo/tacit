import { expect, test } from "bun:test";
import type { ConversationRaw } from "../backendTypes";
import { originalRows, rowIndex, sourceKey, type TranscriptRow } from "./transcript";
import { transcriptSelection } from "./selection";

const sample = (id: string, body: string, segment_cut = true): ConversationRaw => ({
  id,
  revision_id: id + "-v2",
  body,
  segment_cut,
  t_start: "2026-12-02T03:00:00Z",
  t_end: null,
  participant_aliases: [{ participant: "1", name: "小松鼠", alias_revision: "1" }],
});
const point = (row: TranscriptRow, offset: number) => ({ key: sourceKey(row.source), offset });

test("selecting backwards across 1,852 virtualized rows reconstructs all characters and the correct clip boundaries", () => {
  const body = Array.from({ length: 1852 }, (_, i) => `试验 ${i} 号 🌲 文本`).join("\n");
  const rows = originalRows([sample("garden", body)]);
  const chosen = transcriptSelection(rows, rowIndex(rows), "zh").range(point(rows[1851]!, rows[1851]!.raw.length - 1), point(rows[0]!, 2));
  expect(chosen?.text).toBe(body.slice(2, -1));
  expect(chosen?.points).toEqual({
    first: { root: "garden", revision: "garden-v2", line: 0 },
    last: { root: "garden", revision: "garden-v2", line: 1851 },
  });
});
test("endpoints refer to the rendered alias in UTF-16 but clipping still uses stored revision coordinates", () => {
  const rows = originalRows([sample("a", "对方 1：第一行\n\n对方 1：🌲末尾"), sample("b", "第三行")]);
  const { range, display } = transcriptSelection(rows, rowIndex(rows), "zh");
  expect(display(0)).toBe("小松鼠：第一行");
  const start = point(rows[0]!, 4),
    end = point(rows[2]!, 6);
  const chosen = range(start, end);
  expect(chosen?.text).toBe("第一行\n\n小松鼠：🌲");
  expect(chosen?.points?.last).toEqual({ root: "a", revision: "a-v2", line: 2 });
  expect(range(start, point(rows[3]!, 0))?.points?.last.line).toBe(2);
  expect(range(start, point(rows[3]!, 2))?.points?.last.root).toBe("b");
  expect(rows[2]?.raw).toBe("对方 1：🌲末尾");
});
test("stale, missing, invalid, empty or split-surrogate endpoints never produce an actionable selection", () => {
  const rows = originalRows([sample("a", "🌲甲\n乙")]),
    { range } = transcriptSelection(rows, rowIndex(rows), "zh"),
    start = point(rows[0]!, 0);
  for (const end of [
    undefined,
    start,
    { key: "wrong", offset: 1 },
    { key: sourceKey({ ...rows[0]!.source, revision_id: "a-v1" }), offset: 2 },
    ...[-1, 1, 1.5, 4, Infinity, NaN].map((i) => point(rows[0]!, i)),
  ])
    expect(range(start, end)).toBeUndefined();
  expect(range(point(rows[0]!, 3), point(rows[0]!, 2))?.text).toEqual("甲");
});
test("an unregistered recording in the middle preserves copy but removes the delete action", () => {
  const rows = originalRows([sample("a", "甲"), sample("b", "乙", false), sample("c", "丙")]);
  const chosen = transcriptSelection(rows, rowIndex(rows), "zh").range(point(rows[0]!, 0), point(rows[2]!, 1));
  expect(chosen?.text).toEqual("甲\n乙\n丙");
  expect(chosen?.points).toBeUndefined();
});

test("dragging across a newline changes cut eligibility only when the next line is touched", () => {
  const rows = originalRows([sample("a", "甲乙"), sample("b", "花园", false), sample("c", "丙丁")]);
  const { range, all } = transcriptSelection(rows, rowIndex(rows), "zh");
  const before = range(point(rows[0]!, 1), point(rows[1]!, 0))!;
  const into = range(point(rows[0]!, 1), point(rows[1]!, 1))!;
  const further = range(point(rows[0]!, 1), point(rows[1]!, 2))!;
  const newline = range(point(rows[1]!, 0), point(rows[0]!, 2))!;
  expect(before.points?.last.root).toBe("a");
  expect(into.points).toBeUndefined();
  expect(further.points).toBeUndefined();
  expect(newline.points).toBeUndefined();
  expect(all()?.points).toBeUndefined();
  // Reading an earlier selection after another drag must still copy that exact range.
  expect([before.length, into.length, further.length, newline.length]).toEqual([2, 3, 4, 1]);
  expect([before.text, into.text, further.text, newline.text]).toEqual(["乙\n", "乙\n花", "乙\n花园", "\n"]);
});

test("select all counts displayed aliases, emoji and intervening blank lines just as copying does", () => {
  const rows = originalRows([sample("garden", "\n对方 1：🌿\n\n我：好。\n")]);
  const chosen = transcriptSelection(rows, rowIndex(rows), "zh").all()!;
  const copy = "\n小松鼠：🌿\n\n我：好。\n";
  expect(chosen.length).toBe(copy.length);
  expect(chosen.text).toBe(copy);
  expect(chosen.points?.first.line).toBe(1);
  expect(chosen.points?.last.line).toBe(3);
  expect(transcriptSelection([], new Map(), "zh").all()).toBeUndefined();
});
