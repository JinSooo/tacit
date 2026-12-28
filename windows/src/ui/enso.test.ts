import { expect, test } from "bun:test";
import fixture from "../../../schema/fixtures/enso-geometry.json";
import { enso } from "./enso";

test("the Windows brush follows the full and small icon contours, including the tapered tip", () => {
  const svg = (rows: number[][]) => rows.map((points, i) => (i ? "C" : "M") + points.join(" ")).join("") + "Z";
  expect(enso.stroke).toEqual(svg(fixture.curves));
  expect(enso.compact).toEqual(svg(fixture.compact));
  expect(enso.viewBox).toBe(fixture.viewBox.join(" "));
  expect(enso.nib).toBe(fixture.nib);
  expect(enso.spine).toBe(svg(fixture.spine).slice(0, -1));
  expect(enso.landing).toEqual(fixture.spine[0]);
});
