import { expect, test } from "bun:test";
import fc from "fast-check";
import { propertyDatabase } from "./property-database.ts";
import type { HubDB } from "../src/db.ts";
import type { RecordListOptions } from "../src/record-search.ts";
import { fixture } from "./helpers.ts";

// 同一时刻多条记录、不同来源和设备、单字和双字中文、英文词，检查分页翻完与一次取完是否一致。全部为虚构内容。
const words = ["温室", "育苗", "种子", "苗", "北门", "garden", "seed", "Seed", "入口"];
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 10, minute)).toISOString();
const record = fc.record({
  minute: fc.integer({ min: 0, max: 12 }),
  source: fc.constantFrom("mac.screen", "codex.session", "manual.note", "mac.browser"),
  device: fc.constantFrom("mac", "android-test"),
  body: fc.array(fc.constantFrom(...words), { minLength: 1, maxLength: 4 }).map(list => list.join(" ")),
  window: fc.constantFrom("Inventory", "Map"),
}).map(r => fixture({
  t_start: at(r.minute), source: r.source, device: r.device, body: r.body, title: "合成记录",
  ...(r.source === "codex.session" || r.source === "mac.browser" ? { source_ref: `s#${r.minute}-${r.body}` } : {}),
  ...(r.source === "mac.screen" || r.source === "mac.browser" ? { context: { app: "synthetic.workshop", window: r.window } } : {}),
}));
const query = fc.record({
  q: fc.option(fc.constantFrom(...words, "温室 种子", "seed garden"), { nil: undefined }),
  source: fc.option(fc.constantFrom("mac.screen", "codex.session"), { nil: undefined }),
  device: fc.option(fc.constantFrom("mac", "android-test"), { nil: undefined }),
});
const modes: RecordListOptions[] = [{}, { collapseScreenMatches: true, prioritizeContent: true }];

function pages(hub: HubDB, filters: Record<string, string>, options: RecordListOptions, limit: number) {
  const params = new URLSearchParams({ limit: String(limit), body: "1", ...filters });
  const records: { id: string; source: string; device: string; body?: string }[] = [];
  for (let page = 0; page < 200; page++) {
    const result = hub.list(params, options);
    records.push(...result.records as typeof records);
    if (!result.next_cursor) return records;
    expect(result.records.length).toBeGreaterThan(0);
    params.set("cursor", result.next_cursor);
  }
  throw new Error("分页没有结束");
}

test("逐页翻完和一次取完的结果相同，不重复，且都符合筛选条件", () => {
  const sample = propertyDatabase();
  fc.assert(fc.property(fc.array(record, { minLength: 1, maxLength: 30 }), query, fc.integer({ min: 1, max: 4 }), fc.constantFrom(0, 1),
    (records, filters, limit, mode) => sample(hub => {
      const ingested = hub.ingest(records);
      expect(ingested.rejected).toEqual([]);
      expect(ingested.accepted).toBeGreaterThan(0);
      // The first record always has a searchable word. Two empty result sets
      // would otherwise pass the pagination comparison for every sample.
      const first = records[0]!;
      const word = first.body.split(" ")[0]!;
      expect(pages(hub, { q: word }, {}, 500).some(row => row.id === first.id)).toBe(true);
      // Agent search can collapse several screen records into one representative.
      expect(pages(hub, { q: word }, modes[1]!, 500).length).toBeGreaterThan(0);
      const params = Object.fromEntries(Object.entries(filters).filter(([, v]) => v !== undefined)) as Record<string, string>;
      const options = modes[mode]!;
      const whole = pages(hub, params, options, 500);
      const paged = pages(hub, params, options, limit);
      expect(paged.map(r => r.id)).toEqual(whole.map(r => r.id));
      expect(new Set(paged.map(r => r.id)).size).toBe(paged.length);
      for (const r of paged) {
        if (params.source) expect(r.source).toBe(params.source);
        if (params.device) expect(r.device).toBe(params.device);
      }
    })), { numRuns: 60 });
}, 120_000);
