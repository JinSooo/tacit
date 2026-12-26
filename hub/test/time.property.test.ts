import { expect, test } from "bun:test";
import fc from "fast-check";
import { unionSeconds, unionSpans } from "../src/durations.ts";
import { localDateString, localDayStart, localDayStartAt, localMonthBounds } from "../src/local-date.ts";

const span = fc.tuple(fc.integer({ min: 0, max: 10_000 }), fc.integer({ min: -50, max: 500 }))
  .map(([start, length]) => [start, start + length] as [number, number]);
const covered = (spans: [number, number][], point: number) => spans.some(([s, e]) => s <= point && point < e);

test("时段并集有序、互不相接，且覆盖的时刻与输入完全相同", () => {
  fc.assert(fc.property(fc.array(span, { maxLength: 30 }), fc.array(fc.integer({ min: -10, max: 10_600 }), { maxLength: 40 }), (spans, points) => {
    const input = spans.map(s => [...s] as [number, number]);
    const union = unionSpans(spans);
    expect(spans).toEqual(input);
    for (const [start, end] of union) expect(end).toBeGreaterThan(start);
    for (let i = 1; i < union.length; i++) expect(union[i]![0]).toBeGreaterThan(union[i - 1]![1]);
    for (const point of points) expect(covered(union, point)).toBe(covered(spans, point));
    expect(unionSpans(union)).toEqual(union);
    const total = union.reduce((sum, [s, e]) => sum + e - s, 0);
    expect(total).toBeLessThanOrEqual(spans.reduce((sum, [s, e]) => sum + Math.max(0, e - s), 0));
    expect(total).toBeGreaterThanOrEqual(Math.max(0, ...spans.map(([s, e]) => e - s)));
  }), { numRuns: 300 });
});

test("时段并集的秒数不随输入顺序变化", () => {
  fc.assert(fc.property(fc.array(span.map(([s, e]) => [s * 1000, e * 1000] as [number, number]), { maxLength: 20 }), spans => {
    expect(unionSeconds([...spans].reverse())).toBe(unionSeconds(spans));
  }));
});

// 含夏令时、零点跳时（圣保罗、圣地亚哥、哈瓦那）、跨过日期变更线（阿皮亚 2011 年跳过 12-30）的时区。
const zones = ["Asia/Shanghai", "America/Los_Angeles", "America/Sao_Paulo", "America/Santiago", "America/Havana", "Pacific/Apia", "Australia/Lord_Howe", "Asia/Kathmandu"];

function inZone(zone: string, run: () => void) {
  const previous = process.env.TZ;
  process.env.TZ = zone;
  try { run(); } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

const instant = fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2040, 0, 1) });

test("阿皮亚跨日期变更线后，倒序读取不会重复同一天，向前向后都只数实际存在的日期", () => inZone("Pacific/Apia", () => {
  const before = Date.parse("2011-12-29T00:00:00-10:00");
  const after = Date.parse("2011-12-31T00:00:00+14:00");
  const nextYear = Date.parse("2012-01-01T00:00:00+14:00");
  expect(localDayStart("2011-12-30")).toBeNull();
  expect(localDayStartAt(before, 1)).toBe(after);
  expect(localDayStartAt(after + 3600000, -1)).toBe(before);
  expect(localDayStartAt(nextYear, -2)).toBe(before);
  expect(localDayStartAt(before, 2)).toBe(nextYear);
}));

test.each(zones)("%s：每个时刻恰好落在一个本地日里，日期和日界互相还原", zone => inZone(zone, () => {
  fc.assert(fc.property(instant, ms => {
    const start = localDayStartAt(ms), next = localDayStartAt(ms, 1);
    expect(start).toBeLessThanOrEqual(ms);
    expect(next).toBeGreaterThan(ms);
    const date = localDateString(ms);
    expect(localDateString(start)).toBe(date);
    expect(localDateString(next - 1)).toBe(date);
    expect(localDateString(next)).not.toBe(date);
    expect(localDayStart(date)).toBe(start);
    expect(localDayStartAt(next, -1)).toBe(start);
  }), { numRuns: 400 });
}));

test.each(zones)("%s：一个月的起止就是首日 0 点和下月首日 0 点", zone => inZone(zone, () => {
  fc.assert(fc.property(fc.integer({ min: 2000, max: 2039 }), fc.integer({ min: 1, max: 12 }), (year, month) => {
    const key = `${year}-${String(month).padStart(2, "0")}`;
    const bounds = localMonthBounds(key)!;
    const nextKey = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
    expect(bounds.start).toBe(localDayStart(bounds.firstDate)!);
    expect(bounds.end).toBe(localDayStart(`${nextKey}-01`)!);
    expect(localDateString(bounds.end - 1)).toBe(bounds.lastDate);
    expect(localDateString(bounds.start)).toBe(bounds.firstDate);
  }));
}));
