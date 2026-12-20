import { expect, test } from "bun:test";
import examples from "../../../schema/fixtures/week-review.json";
import { weekDays, weekLine } from "./week";

test("the shared examples pick the days of a week and the line for each", () => {
  for (const { selected, today, expected } of examples.dates) expect(weekDays(selected, today), selected).toEqual(expected);
  for (const { summary, titles, expected } of examples.content) expect(weekLine(summary, titles), expected).toBe(expected);
});
