import { expect, test } from "bun:test";
import sample from "../../schema/fixtures/capture-pauses.json";
import { capturePauses, capturePeriod } from "./capture-pauses.ts";

test("两端暂停从起点生效，到恢复时间解除，相邻时段间没有缝隙", () => {
  const parse = (times: number[]) => capturePauses({ RA_CAPTURE_PAUSES: JSON.stringify(times) });
  const bounds = parse(sample.intervals);
  for (const { at, paused } of sample.cases) expect(capturePeriod(bounds, at) % 2 === 1).toBe(paused);
  expect(capturePeriod(parse([0, 1, 1, 2]), 1)).toBe(3);
  expect(capturePauses({})).toEqual([]);
  expect(parse([])).toEqual([]);
});

test("损坏、倒置或不完整的全局暂停时段不能降级为允许补采", () => {
  for (const raw of ["", "null", "{}", "[1]", "[1,1]", "[1,2,0,4]", "[1,2.5]", "[-1,0]", "[1,1e20]"]) {
    expect(() => capturePauses({ RA_CAPTURE_PAUSES: raw })).toThrow("Invalid capture pauses");
  }
});
