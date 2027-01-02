import { expect, test } from "bun:test";
import examples from "../../../schema/fixtures/record-search-hits.json";
import shorterCases from "../../../schema/fixtures/desktop-search-shorter.json";
import { searchSnippet as highlightedText } from "../../../packages/tacit-ui/search/highlight";
import { searchHitRange, searchSnippet, shorterSearchTerms } from "../../../packages/record/search-snippet";

test("expanded replies keep line breaks, indentation and the whole accented character", () => {
  const body = "  字幕\n\tCafe\u0301   + 字幕  ";
  const fragments = highlightedText(body, "字幕 cafe", { full: true })!;
  expect(fragments.map(part => part.text).join("")).toBe(body);
  expect(fragments.filter(part => part.isMatch).map(part => part.text)).toEqual(["字幕", "Cafe\u0301", "字幕"]);
});

test("only simple keyword lists offer a shorter search", () => {
  for (const { query, terms } of shorterCases) expect(shorterSearchTerms(query), query).toEqual(terms);
});

for (const example of examples) {
  test(`record search: ${example.name}`, () => {
    const body = "·\n".repeat(example.prefixLines ?? 0) + example.body;
    expect(searchSnippet(body, example.query)).toEqual(example.snippet ?? undefined);
    const hit = searchHitRange(body, example.query);
    expect(hit ? body.slice(hit.start, hit.end) : null).toBe(example.rawMatch);
    expect(hit ? body.slice(0, hit.start).split("\n").length : null).toBe(example.line);
  });
}

test("long search previews cut at complete graphemes on both sides of a folded hit", () => {
  for (const glyph of ["茶", "👩🏽‍🌾", "a\u0301", "🇫🇮", "가"]) {
    const before = glyph.repeat(321);
    const after = glyph.repeat(112);
    for (const extra of ["", glyph]) {
      const body = before + "Cafe\u0301" + after + extra;
      expect(highlightedText(body, "cafe")).toEqual([
        { text: "…" + glyph.repeat(18), isMatch: false },
        { text: "Cafe\u0301", isMatch: true },
        { text: after + (extra ? "…" : ""), isMatch: false },
      ]);
    }
  }
});

test("plain text and mixed graphemes preserve overlapping terms and repeated hits", () => {
  for (const gap of ["，", "🌱"]) {
    expect(highlightedText("甲".repeat(19) + "桃桃桃" + gap + "桃桃", "桃桃")).toEqual([
      { text: "…" + "甲".repeat(18), isMatch: false },
      { text: "桃桃桃", isMatch: true },
      { text: gap, isMatch: false },
      { text: "桃桃", isMatch: true },
    ]);
  }
});

test("expanded hits map to original graphemes even when several terms share one glyph", () => {
  const family = "👨‍👩‍👧‍👦";
  const prefix = "清单\r\n\t" + "编号 07，留种。\n".repeat(600);
  const text = prefix + family + "  Cafe\u0301  " + family;
  expect(highlightedText(text, "👨 👩 cafe", { full: true })).toEqual([
    { text: prefix, isMatch: false },
    { text: family, isMatch: true },
    { text: "  ", isMatch: false },
    { text: "Cafe\u0301", isMatch: true },
    { text: "  ", isMatch: false },
    { text: family, isMatch: true },
  ]);
});

test("an expanded multi-line hit keeps the surrounding code and spacing intact", () => {
  const prefix = "🌱\n\t" + "  # 留种\n".repeat(1800);
  expect(highlightedText(prefix + "  取样  取样\n", "取样", { full: true })).toEqual([
    { text: prefix + "  ", isMatch: false },
    { text: "取样", isMatch: true },
    { text: "  ", isMatch: false },
    { text: "取样", isMatch: true },
    { text: "\n", isMatch: false },
  ]);
});
