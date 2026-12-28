import { expect, test } from "bun:test";
import examples from "../../../schema/fixtures/record-search-hits.json";
import shorterCases from "../../../schema/fixtures/desktop-search-shorter.json";
import { searchSnippet as highlightedText } from "./highlight";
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
