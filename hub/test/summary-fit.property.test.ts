import { expect, test } from "bun:test";
import fc from "fast-check";
import { excerpt, fitSentences, summarySentences } from "../src/distill/prompts.ts";
import { summaryLength } from "../src/i18n/units.ts";

const zhSentence = fc.tuple(
  fc.string({ unit: fc.constantFrom("今天", "整理", "项目", "进展", "讨论", "了", "下午", "会议", "3", "点", "，", "“", "”"), minLength: 1, maxLength: 12 }),
  fc.constantFrom("。", "！", "？", "。”", "！！"),
).map(([body, end]) => body + end);
const enSentence = fc.tuple(
  fc.array(fc.constantFrom("we", "met", "at", "3", "p.m.", "U.S.", "e.g.", "Dr.", "reviewed", "the", "plan", "v1.2", "3.5"), { minLength: 1, maxLength: 10 }),
  fc.constantFrom(".", "!", "?", ".\"", ".)"),
).map(([words, end]) => words.join(" ") + end);

const cases = fc.oneof(
  fc.tuple(fc.constant("zh" as const), fc.array(zhSentence, { maxLength: 8 }).map(s => s.join(""))),
  fc.tuple(fc.constant("en" as const), fc.array(enSentence, { maxLength: 8 }).map(s => s.join(" "))),
);

test("截出的概述是原文的整句前缀，不超字数和句数，且已是能截出的最长一段", () => {
  fc.assert(fc.property(cases, fc.integer({ min: 1, max: 80 }), fc.integer({ min: 1, max: 5 }), ([lang, text], limit, maxSentences) => {
    const fitted = fitSentences(text, lang, limit, maxSentences);
    if (summaryLength(text, lang) <= limit && summarySentences(text, lang) <= maxSentences) return expect(fitted).toBe(text);
    if (fitted === null) {
      // 连第一句都放不下才返回 null。
      const first = fitSentences(text, lang, Infinity, 1);
      if (first !== null) expect(summaryLength(first, lang)).toBeGreaterThan(limit);
      return;
    }
    expect(text.startsWith(fitted)).toBe(true);
    expect(summaryLength(fitted, lang)).toBeLessThanOrEqual(limit);
    expect(summarySentences(fitted, lang)).toBeLessThanOrEqual(maxSentences);
    expect(summarySentences(fitted, lang)).toBeGreaterThan(0);
    // 再多一句就会超限。
    const longer = fitSentences(text, lang, Infinity, summarySentences(fitted, lang) + 1);
    if (longer && longer !== fitted && summarySentences(fitted, lang) < maxSentences) {
      expect(summaryLength(longer, lang)).toBeGreaterThan(limit);
    }
  }), { numRuns: 1000 });
});

test("英文缩写和小数里的点不算句末", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom("U.S.", "e.g.", "Dr.", "v1.2", "3.5", "p.m.", "i.e.", "etc."), { minLength: 1, maxLength: 6 }), words => {
    expect(summarySentences(`We met ${words.join(" ")} today.`, "en")).toBe(1);
  }), { numRuns: 300 });
});

test("摘要片段不超过上限，短文原样保留，长文保留首尾", () => {
  fc.assert(fc.property(fc.string({ unit: "grapheme", maxLength: 80 }), fc.integer({ min: 0, max: 40 }), (text, max) => {
    const out = excerpt(text, max);
    const clean = Array.from(text.replace(/\n{3,}/g, "\n\n").trim());
    if (clean.length <= max) return expect(out).toBe(clean.join(""));
    const cps = Array.from(out);
    expect(cps.length).toBe(max + 1);
    expect(out.startsWith(clean.slice(0, Math.ceil(max / 2)).join(""))).toBe(true);
    expect(out.endsWith(clean.slice(clean.length - Math.floor(max / 2)).join(""))).toBe(true);
  }), { numRuns: 500 });
});
