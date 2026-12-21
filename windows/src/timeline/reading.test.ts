import { expect, test } from "bun:test";
import fixture from "../../../schema/fixtures/timeline-reading.json";
import { activityKey, readLocalTimeline } from "../localTimeline";
import { readingGroups } from "./reading";

for (const [day, expected] of Object.entries(fixture.days)) test("compact timeline: " + day, async () => {
  const old = process.env.TZ;
  process.env.TZ = fixture.zone;
  try {
    const data = await readLocalTimeline(day, {
      readDay: async date => ({ date, detail: { items: fixture.items.filter(item => item.t_start.startsWith(date))
        .map(item => ({ record_ids: [], ...item })) } }),
      readTimeZone: async () => fixture.zone,
    });
    const rows = [...data!.rows, ...data!.adjacent].map(row => ({ ...row, key: activityKey(row.item, row.item.canonicalDate) }));
    const groups = readingGroups(rows, day);
    expect(groups.map(g => g.members.map(m => m.item.id))).toEqual(expected);
    expect(data!.rows.every(row => row.item.t_start.startsWith(day))).toBe(true);
    const book = groups.find(g => g.latest.item.id === "after")!;
    expect(book.members.map(m => m.item.canonicalDate)).toEqual(["2026-05-10", "2026-05-11"]);
  } finally {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  }
});

test("the 30 minute gap follows presence, even when an answer arrives later", () => {
  const day = "2026-05-10";
  const row = (id: string, start: string, end: string) => ({ key: id, draft: false, item: {
    id, title: id, t_start: day + "T" + start, t_end: day + "T" + end, active_seconds: 60,
    canonicalDate: day, thread_id: "list", sources: ["codex.session"],
  } });
  const a = row("a", "10:00:00", "10:01:00"), b = row("b", "10:31:00", "10:32:00"), c = row("c", "11:02:01", "11:03:01");
  const reply = { ...b, item: { ...b.item, evidence: [{ at: day + "T11:05:00", source: "codex.session" }] } };
  expect(readingGroups([c, reply, a], day).map(group => group.members.map(m => m.key))).toEqual([["a", "b"], ["c"]]);
});
