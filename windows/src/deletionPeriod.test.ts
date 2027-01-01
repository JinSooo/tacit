import { expect, test } from "bun:test";
import { deletionPeriod } from "./deletionPeriod";
import periods from "../../schema/fixtures/recent-deletion.json";
test("preview uses both frozen times, including midnight and the repeated hour", () => {
  for (const { from, to, zone, times, days, offsets } of periods) {
    const text = deletionPeriod(from, to, "zh", zone);
    for (const day of days) expect(text).toContain(day + "日");
    const parts = text.split(" – ");
    expect(parts).toHaveLength(2);
    times.forEach((time, i) => expect(parts[i]).toContain(time));
    for (const offset of offsets) expect(text).toContain(offset);
  }
});
