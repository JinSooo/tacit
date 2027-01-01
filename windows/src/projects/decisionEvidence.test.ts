import { expect, test } from "bun:test";
import review from "../../../schema/fixtures/desktop-decision-review.json";
import type { Fact, TaskEvidence } from "../backendTypes";
import { decisionTarget, laterRecords } from "./decisionEvidence";

const evidence = review.task as TaskEvidence;
const facts = evidence.facts!,
  rows = evidence.records!,
  current = facts[1];
const replacement = review.history.current.evidence[0].id,
  previous = review.history.previous.evidence[0].id;
const target = (record: string, index: TaskEvidence = evidence, live = [current], history = [current.id]) =>
  decisionTarget({ record }, evidence.id, evidence.project_id, live, index, history);

test("open the unique current decision or expand its verified predecessor", () => {
  expect(target(replacement)).toEqual({ id: current.id, previous: false });
  expect(target(previous)).toEqual({ id: current.id, previous: true });
  expect(target(previous, evidence, [current], [])).toBeUndefined();
  expect(target("receipt")).toBeUndefined();
  expect(target(replacement, evidence, [review.other as Fact])).toBeUndefined();
  expect(target(replacement, { ...evidence, project_id: review.other.project_id })).toBeUndefined();
  expect(target(replacement, { ...evidence, id: review.other.thread_id })).toBeUndefined();
  expect(
    decisionTarget(
      { record: replacement, project: review.other.project_id },
      evidence.id,
      evidence.project_id,
      [current],
      evidence,
      [current.id],
    ),
  ).toBeUndefined();
});
test("withdrawn, private, preview, ambiguous or obsolete evidence cannot establish a link", () => {
  const duplicate = { ...current, id: "second" };
  expect(target(replacement, { ...evidence, facts: [...facts, duplicate] }, [current, duplicate])).toBeUndefined();
  expect(target(replacement, { ...evidence, records: rows.slice(1) })).toBeUndefined();
  expect(target(replacement, evidence, [{ ...current, evidence: ["elsewhere"] }])).toBeUndefined();
  expect(target(replacement, evidence, [{ ...current, invalid_at: "2026-10-01" }])).toBeUndefined();
  for (const flag of [{ sensitivity: "private" } as const, { sync_copy: true }]) {
    const hidden = rows.map((row) => (row.id === replacement ? { ...row, ...flag } : row));
    expect(target(replacement, { ...evidence, records: hidden })).toBeUndefined();
    expect(laterRecords([replacement], hidden)).toBeUndefined();
  }
  expect(
    target(previous, { ...evidence, facts: [...facts, { ...facts[0], id: "ambiguous", evidence: ["different"] }] }),
  ).toBeUndefined();
});
test("sort strictly later records by instant, requiring every cited timestamp and excluding synchronized previews", () => {
  expect(laterRecords([replacement], rows)?.map((item) => item.id)).toEqual(review.later);
  expect(laterRecords([previous, replacement], rows)?.map((item) => item.id)).toEqual(review.later);
  expect(laterRecords([replacement, review.later[0]], rows)).toEqual([]);
  expect(laterRecords([replacement], [...rows, rows[0]])).toBeUndefined();
  for (const id of ["absent", "unknown", "no-zone", "hidden", "preview"])
    expect(laterRecords([id, replacement], rows)).toBeUndefined();
});
