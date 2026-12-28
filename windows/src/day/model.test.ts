import { expect, test } from "bun:test";
import fixture from "../../../schema/fixtures/history-fold.json";
import type { HistoryGroups, RecordSummary } from "../backendTypes";
import { conversationOwners, foldBlocks, foldRecords, makeBlocks, sessionHeading } from "./model";

test("only a repeated opening line gives way to the session folder", () => {
  const record = { source: "codex.session", context: { repo: "C:\\demo\\seeds" } };
  const body = "[我] How should we label the seeds?\n\n[AI] Include the month.";
  expect(sessionHeading(record, "en", "How should we label the seeds?", body)).toBe("seeds");
  expect(sessionHeading(record, "en", "How should we", body)).toBeUndefined();
  expect(sessionHeading({ source: "codex.session" }, "en", "Notes", "[我] Notes\r\n")).toBe("Codex");
  expect(sessionHeading(record, "en", "Label review", body)).toBeUndefined();
  expect(sessionHeading(record, "en", "How should we label the seeds?", null)).toBeUndefined();
  expect(sessionHeading({ source: "manual.note" }, "en", "How should we label the seeds?", body)).toBeUndefined();
});

test("desktop fixture groups runs of short blocks and merges adjacent equal originals", () => {
  const blocks = makeBlocks(fixture.records, { segments: fixture.segments.map(segment => ({ ...segment, thread: segment.thread
    ? { ...segment.thread, brief: null } : null })), conversations: [] }, "en");
  expect(foldBlocks(blocks).map(item => item.blocks.map(block => block.id))).toEqual(fixture.list);
  for (const [id, expected] of Object.entries(fixture.runs)) {
    const block = blocks.find(block => block.id === id)!;
    expect(foldRecords(block.records, new Map()).map(run => run.records.map(record => record.id))).toEqual(expected);
  }
});

test("an audio conversation supplies a subtitle and joins only its records in each activity", () => {
  const records: RecordSummary[] = [
    { id: "a", source: "windows.audio", title: "Audio A", t_start: "2026-01-12T10:00:00Z" },
    { id: "b", source: "windows.audio", title: "Audio B", t_start: "2026-01-12T10:01:00Z" },
    { id: "c", source: "windows.audio", title: "Audio C", t_start: "2026-01-12T13:03:00Z" },
    { id: "screen", source: "windows.screen", title: "Firefox · Seed calendar", t_start: "2026-01-12T10:00:30Z" },
  ];
  const groups: HistoryGroups = {
    segments: [
      { id: "later", start_ms: Date.parse(records[2].t_start), thread: null, record_ids: ["c"], apps: [{ source: "windows.audio" }] },
      { id: "earlier", start_ms: Date.parse(records[0].t_start), thread: null, record_ids: ["a", "screen", "b"], apps: [{ source: "windows.audio" }] },
    ],
    conversations: [{ title: "Seed inventory", record_ids: ["a", "b", "c"] }],
  };
  const blocks = makeBlocks(records, groups, "en");
  expect(blocks.map(block => [block.id, block.title, block.conversationTitle, block.records.map(record => record.id)])).toEqual([
    ["later", "Recording", "Seed inventory", ["c"]],
    ["earlier", "Recording", "Seed inventory", ["b", "screen", "a"]],
  ]);
  expect(foldRecords(blocks[1].records, conversationOwners(groups.conversations)).map(run => run.records.map(record => record.id)))
    .toEqual([["b", "a"], ["screen"]]);
  const subset = makeBlocks(records, groups, "en", new Set(["screen"]));
  expect(subset.map(block => [block.id, block.title, block.start])).toEqual([["earlier", "Firefox", Date.parse(records[3].t_start)]]);
});
