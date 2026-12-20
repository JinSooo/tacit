import { expect, test } from "bun:test";
import fixture from "../../../schema/fixtures/timeline-top-notice.json";
import type { AuditRead } from "../backendTypes";
import { shiftDay } from "../dates";
import { BackendWatch, backupDue, firstAgentRead, firstReadDetail, notBackedUp, noticeSlot } from "./notice";

test("one slot at the top, in the order shared with the Mac", () => {
  for (const { name, backend, health, missing_permission: missingPermission, model_missing: modelMissing, pending, slot } of fixture.slots) {
    expect(noticeSlot({ backend, health, missingPermission, modelMissing, pending } as never), name).toBe(slot as never);
  }
});

const { now, utc_offset_minutes: offset, selections, details } = fixture.first_read;
const read = (id: string, at: string, kind = "get") => ({ id, at, kind, tool: "codex", args: {}, result_ids: [], ok: true }) as AuditRead;

test("the first lookup by an AI tool, if that was today", () => {
  const day = new Date(Date.parse(now) + offset * 60_000).toISOString().slice(0, 10);
  const bounds = [day, shiftDay(day, 1)].map(key => Date.parse(key + "T00:00:00Z") - offset * 60_000) as [number, number];
  for (const { name, reads, previous_day: earlier, selected } of selections as { name: string; reads: string[][]; previous_day?: boolean; selected?: string }[]) {
    const found = firstAgentRead(reads.map(([id, at, kind]) => read(id, at, kind)), bounds);
    expect(found === "earlier" ? found : found?.id, name).toBe(earlier ? "earlier" : selected);
  }
});

test("what the first lookup was about", () => {
  for (const { read, zh, en } of details) {
    expect(firstReadDetail(read as never, "zh")).toBe(zh);
    expect(firstReadDetail(read as never, "en")).toBe(en);
  }
});

test("a backend that worked before gets fifteen seconds before anyone is told", () => {
  const first = new BackendWatch();
  expect(first.update("preparing", 0)).toBe("preparing");
  expect(first.update("ready", 1_000)).toBe("ready");
  expect(first.update("failed", 2_000)).toBe("ready");
  expect(first.update("preparing", 16_999)).toBe("ready");
  expect(first.update("failed", 17_000)).toBe("failed");
  expect(first.update("ready", 18_000)).toBe("ready");
  expect(first.update("failed", 19_000)).toBe("ready");
});

test("records without a copy are mentioned from a thousand on, and not while put off", () => {
  expect(backupDue(undefined, 0)).toBe(false);
  expect(backupDue(999, 0)).toBe(false);
  expect(backupDue(1000, 0)).toBe(true);
  expect(backupDue(1000, 100, 99)).toBe(false);
  expect([1000, 92_840, 20_000].map(n => notBackedUp(n, "zh"))).toEqual(["1000 条记录还没有备份", "9.3 万条记录还没有备份", "2 万条记录还没有备份"]);
  expect(notBackedUp(92_840, "en")).toBe("92,840 records aren’t backed up yet");
});
