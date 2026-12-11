import { expect, test } from "bun:test";
import fc from "fast-check";
import { summaryChunks } from "../src/conversations.ts";
import contract from "../src/distill/prompts/conversation-summary.json";

// 对话正文里混入井号、编号字符、句号、表情和换行，检查切块后的编号和正文。全部为虚构对话。
const digits = contract.lineDigits;
const text = fc.string({
  unit: fc.constantFrom("先", "看", "展", "柜", "北", "门", "。", "！", "?", ".", "#", "4", "2", " ", "＃", "①", "⑨", "😀", "\n", "C", "a"),
  minLength: 1, maxLength: 60,
});
const turns = fc.array(fc.record({
  label: fc.constantFrom("10:05我", "10:06示例甲", "", "11:00对方 1", "#3号"),
  lines: fc.array(text, { minLength: 1, maxLength: 4 }),
}), { minLength: 1, maxLength: 8 }).map(list => {
  let index = 0;
  return list.map(turn => ({ label: turn.label, lines: turn.lines.map(t => ({
    text: t, source: { record_id: "fixture", revision_id: "fixture", line_index: index++ },
  })) }));
});

/** 按提示词里的规则读编号：#k 给出十位，编号字符给出个位。 */
function decode(chunk: string): number[] {
  const numbers: number[] = [];
  let tens = -1;
  for (const match of chunk.matchAll(new RegExp(`#(\\d+)(?=[${digits}])|[${digits}]`, "gu"))) {
    if (match[1] !== undefined) { tens = Number(match[1]); continue; }
    numbers.push(tens * 10 + digits.indexOf(match[0]));
  }
  return numbers;
}

test("每块不超预算，编号从 1 连续到底、读得回来，切开的正文拼回原句", () => {
  fc.assert(fc.property(turns, fc.integer({ min: 16, max: 120 }), (input, budget) => {
    const result = summaryChunks(input, budget);
    for (const chunk of result.chunks) {
      expect(Array.from(chunk.text).length).toBeLessThanOrEqual(budget);
      expect(decode(chunk.text)).toEqual([...chunk.sources.keys()]);
    }
    if (result.omitted) return;
    const numbers = result.chunks.flatMap(chunk => [...chunk.sources.keys()]);
    expect(numbers).toEqual(numbers.map((_, i) => i + 1));
    const lines = input.flatMap(turn => turn.lines);
    const parts = new Map<number, string>();
    for (const chunk of result.chunks) for (const line of chunk.spellings.values()) {
      const part = line.promptText ?? "";
      expect(chunk.text).toContain(part);
      parts.set(line.source.line_index, (parts.get(line.source.line_index) ?? "") + part);
    }
    for (const line of lines) {
      const escaped = line.text.replace(new RegExp(`[${digits}]`, "gu"), d => `(${digits.indexOf(d)})`).replace(/#(?=[ 　]*[0-9])/gu, "＃");
      expect(parts.get(line.source.line_index)).toBe(escaped);
    }
  }), { numRuns: 1000 });
});
