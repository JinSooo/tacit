import { expect, test } from "bun:test";
import fixture from "../../../schema/fixtures/enso-geometry.json";
import { enso, ensoOutlines } from "./enso";

test("the mark is the same stroke on every platform", () => {
  const { outlineCount, outlineSamples, ...shape } = fixture;
  expect(JSON.parse(JSON.stringify(enso))).toEqual(shape);
  const outline = ensoOutlines()[0];
  expect(outline).toHaveLength(outlineCount);
  for (const { index, x, y } of outlineSamples) {
    expect(Math.abs(outline[index][0] - x)).toBeLessThanOrEqual(0.051);
    expect(Math.abs(outline[index][1] - y)).toBeLessThanOrEqual(0.051);
  }
});
