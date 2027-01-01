import { expect, test } from "bun:test";
import type { TimelineItem } from "../backendTypes";
import rules from "../../../schema/fixtures/timeline-segment-actions.json";
import { segmentTarget, updatedTarget } from "./segmentTarget";
const date = "2026-12-09";
const item = (over: Partial<TimelineItem> = {}): TimelineItem => ({
  id: "nursery",
  title: "Nursery visit",
  description: "Looked at two rooms.",
  t_start: `${date}T15:00:00Z`,
  t_end: `${date}T15:30:00Z`,
  active_seconds: 1800,
  sources: ["manual.note"],
  record_ids: ["one", "two"],
  ...over,
});

test("shared confirmations: what is offered is exactly what the backend checks", () => {
  for (const { id, date, confirm, current, status } of rules.confirmation as unknown as {
    id: string;
    date: string;
    confirm: { id: string; t_start: string; record_ids: string[] };
    current: (TimelineItem & { kind: string })[];
    status: number;
  }[]) {
    const shown = { ...item(), ...confirm, title: "Nursery", description: "" };
    const target = segmentTarget(shown, date, 0);
    if (!target) continue;
    const drafts = current
      .filter((entry) => entry.kind !== "formal")
      .map(({ kind: _, ...entry }) => ({ ...item({ title: "Nursery", description: "" }), ...entry }));
    const items = current
      .filter((entry) => entry.kind === "formal")
      .map(({ kind: _, ...entry }) => ({ ...item({ title: "Nursery", description: "" }), ...entry }));
    const updated = updatedTarget(target, { date, detail: { items }, drafts });
    // A refused confirmation is only offered again for one segment that still holds everything confirmed before.
    if (updated)
      expect(
        target.record_ids.every((member) => updated.record_ids.includes(member)),
        id,
      ).toBe(true);
    if (status === 200 && updated) expect(updated.id, id).not.toBe(target.id);
  }
});

test("never offer a destructive action for an ambiguous segment or a focus marker", () => {
  for (const patch of [
    { record_ids: [] },
    { record_ids: ["one", "one"] },
    { t_start: "invalid" },
    { kind: "focus" as const },
  ]) {
    expect(segmentTarget(item(patch), date, 7)).toBeUndefined();
  }
  const first = segmentTarget(item(), date, 7)!;
  const update = (...items: TimelineItem[]) => updatedTarget(first, { date, detail: { items }, drafts: [] });
  expect(update(item({ id: "a", record_ids: ["one"] }), item({ id: "b", record_ids: ["two"] }))).toBeUndefined();
  expect(update(item({ id: "churn", record_ids: ["one"] }))).toBeUndefined();
  expect(update(item({ id: "churn", record_ids: ["one", "two", "three"] }))?.generation).toBe(7);
  expect(update(item({ record_ids: ["two", "one"] }))).toBeUndefined();
});
