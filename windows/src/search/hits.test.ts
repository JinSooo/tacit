import { test, expect, spyOn } from "bun:test";
import { api, RequestError } from "../api";
import type { TimelineDay } from "../backendTypes";
import grouped from "../../../schema/fixtures/desktop-search-groups.json";
import scopes from "../../../schema/fixtures/desktop-search-scope.json";
import { searchBatch } from "./results";
import { hits } from "./hits";
import { recordSnippet } from "./snippet";

test("a text hit has one owner even where activities overlap, while title-only matches stand alone", () => {
  const results = {
    days: grouped.days as TimelineDay[],
    missing: [],
    records: grouped.records.map((r) => ({ ...r, snippet: recordSnippet(r, grouped.query) })),
  };
  const partial = hits(results, [], new Set());
  const ids = (rows: ReturnType<typeof hits>) => rows.flatMap((hit) => (hit.kind === "record" ? [hit.record.id] : []));
  expect(ids(partial)).toEqual([...grouped.preview, ...grouped.standalone]);
  const more = partial.find((row) => row.kind === "disclosure");
  if (more?.kind !== "disclosure") throw Error("missing expansion control");
  expect(more.count).toBe(grouped.remaining.length);
  const full = hits(results, [], new Set([more.key]));
  expect(
    full.flatMap((row) =>
      row.kind === "record" && row.excerpt ? [row.record.id] : row.kind === "disclosure" ? ["collapse"] : [],
    ),
  ).toEqual(grouped.expandedOrder);
  expect(ids(full)).toEqual([...grouped.preview, ...grouped.remaining, ...grouped.standalone]);
});

for (const example of scopes)
  test("search scope · " + example.name, async () => {
    const activity = spyOn(api, "timeline"),
      original = spyOn(api, "searchRecords");
    try {
      if (example.timeline === "ok") activity.mockResolvedValue({ days: [], next_cursor: null });
      else
        activity.mockRejectedValue(
          example.timeline === "unreachable"
            ? new RequestError(0, "background_unavailable")
            : new RequestError(example.timeline === "busy" ? 503 : 403),
        );
      original.mockResolvedValue({ records: [grouped.records[1]!], next_cursor: null, offline: example.offline });
      const result = searchBatch(grouped.query, {}, new AbortController().signal);
      if (example.withdraw) {
        await expect(result).rejects.toBeInstanceOf(RequestError);
        return;
      }
      const found = await result;
      expect(found.offline).toBe(example.scope);
      expect(found.records.map((row) => row.id)).toEqual(["first"]);
      expect(found.missing).toEqual(example.timeline === "ok" ? [] : ["timeline"]);
    } finally {
      activity.mockRestore();
      original.mockRestore();
    }
  });
