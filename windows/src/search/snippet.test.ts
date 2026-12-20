import { expect, test } from "bun:test";
import examples from "../../../schema/fixtures/record-search-hits.json";
import { searchHitRange, searchSnippet } from "../../../packages/record/search-snippet";

for (const example of examples) {
  test(`record search: ${example.name}`, () => {
    const body = "·\n".repeat(example.prefixLines ?? 0) + example.body;
    expect(searchSnippet(body, example.query)).toEqual(example.snippet ?? undefined);
    const hit = searchHitRange(body, example.query);
    expect(hit ? body.slice(hit.start, hit.end) : null).toBe(example.rawMatch);
    expect(hit ? body.slice(0, hit.start).split("\n").length : null).toBe(example.line);
  });
}
