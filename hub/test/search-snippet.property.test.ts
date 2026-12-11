import { expect, test } from "bun:test";
import fc from "fast-check";
import { foldSearchText, searchHitRange, searchSnippet } from "../../packages/record/search-snippet.ts";

// 混入组合附加符、表情、汉字和空白，覆盖“折叠后偏移变化”和“字素对齐”两条路径。
const unit = fc.oneof(
  { arbitrary: fc.constantFrom("a", "b", "c", "A", "é", "é", "ü", "́", "你", "好", "会", "议", " ", "\n", "\t", "👍", "👩‍💻", "🇨🇳", "Å", "ﬁ", "İ"), weight: 4 },
  { arbitrary: fc.string({ unit: "grapheme", maxLength: 1 }), weight: 1 },
);
const text = fc.string({ unit, maxLength: 60 });

test("命中范围落在原文里、落在字素边界上，折叠后包含查询", () => {
  const segmenter = new Intl.Segmenter();
  fc.assert(fc.property(text, fc.nat(), fc.integer({ min: 1, max: 8 }), (body, at, length) => {
    if (!body) return;
    const from = at % body.length;
    const query = body.slice(from, from + length);
    const hit = searchHitRange(body, query);
    const terms = query.split(/\s+/u).map(foldSearchText).filter(Boolean);
    if (!terms.length) return expect(hit).toBeUndefined();
    if (!hit) return;
    expect(hit.start).toBeGreaterThanOrEqual(0);
    expect(hit.end).toBeLessThanOrEqual(body.length);
    expect(hit.end).toBeGreaterThan(hit.start);
    const starts = new Set([...segmenter.segment(body)].map(s => s.index));
    expect(starts.has(hit.start)).toBe(true);
    expect(hit.end === body.length || starts.has(hit.end)).toBe(true);
    const matched = foldSearchText(body.slice(hit.start, hit.end)).toLowerCase();
    expect(terms.some(term => matched.includes(term.toLowerCase()))).toBe(true);
  }), { numRuns: 1000 });
});

test("正文里原样出现的词一定能找到", () => {
  fc.assert(fc.property(text, fc.constantFrom("会议", "abc", "Tacit", "进展"), text, (before, word, after) => {
    expect(searchHitRange(before + " " + word + " " + after, word)).toBeDefined();
  }), { numRuns: 500 });
});

test("摘录前后各最多 36 个字素，命中部分取自原文", () => {
  const segmenter = new Intl.Segmenter();
  const graphemes = (value: string) => [...segmenter.segment(value)].length;
  fc.assert(fc.property(text, fc.nat(), fc.integer({ min: 1, max: 6 }), (body, at, length) => {
    if (!body) return;
    const from = at % body.length;
    const snippet = searchSnippet(body, body.slice(from, from + length));
    if (!snippet) return;
    expect(graphemes(snippet.before.replace(/^…/u, ""))).toBeLessThanOrEqual(36);
    expect(graphemes(snippet.after.replace(/…$/u, ""))).toBeLessThanOrEqual(36);
    expect(body.replace(/\s+/gu, " ")).toContain(snippet.match);
  }), { numRuns: 1000 });
});
