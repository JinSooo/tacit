import { test, expect } from "bun:test";
import type { RecordSummary } from "../backendTypes";
import { dayRows, chatWindow } from "./listRows";
import type { Block } from "./model";

function block(id: string, records: RecordSummary[], start = Date.parse(records[0]!.t_start)): Block {
  return { id, records, start, title: id, end: start + 300000, seconds: 300, privateCount: 0, apps: [] };
}
const base = Date.parse("2026-04-17T14:30:00Z");
const messages: RecordSummary[] = Array.from({ length: 120 }, (_, i) => ({
  id: String(i),
  source: "windows.wechat",
  title: "A",
  t_start: new Date(base + i * 10000).toISOString(),
  context: { chat: "Garden" },
}));

test("a long chat owns only forty mounted rows until expanded, centred on the search anchor", () => {
  expect(chatWindow(messages).at(-1)?.id).toBe("39");
  expect(chatWindow(messages, "65").at(0)?.id).toBe("45");
  expect(chatWindow(messages, "119").at(0)?.id).toBe("80");
  const group = block("a", messages.toReversed());
  const expanded = new Set(["a"]);
  const rows = dayRows([group], [], expanded, "65");
  expect(rows.filter((r) => r.kind === "message")).toHaveLength(40);
  expect(rows.at(-1)).toMatchObject({ kind: "more", size: 120, expanded: false });
  expanded.add(rows.at(-1)!.key);
  const all = dayRows([group], [], expanded);
  expect(all.filter((r) => r.kind === "message")).toHaveLength(120);
  expect(all[1]).toMatchObject({ kind: "message", record: { id: "0" }, repeated: false });
  expect(all[2]).toMatchObject({ kind: "message", record: { id: "1" }, repeated: true });
  expect(all[7]).toMatchObject({ kind: "message", record: { id: "6" }, repeated: false });
  expect(new Set(all.map((r) => r.key)).size).toBe(all.length);
});

test("same-minute messages in different chats start separate groups", () => {
  const rows = dayRows(
    [block("a", [...messages.slice(0, 2), { ...messages[2]!, context: { chat: "Pottery" } }])],
    [],
    new Set(["a"]),
  );
  expect(rows[1]).toMatchObject({ room: "Garden", repeated: false });
  expect(rows[2]).toMatchObject({ repeated: true });
  expect(rows[3]).toMatchObject({ room: "Pottery", repeated: false });
});

test("a duplicate run keeps the linked original, while a linked audio conversation retains each recording", () => {
  const records = messages
    .slice(0, 4)
    .map((m, i) => ({ ...m, source: i < 2 ? "windows.audio" : "windows.screen" }))
    .reverse();
  const rows = dayRows([block("b", records)], [{ title: "Class", record_ids: ["0", "1"] }], new Set(["b"]), "2");
  expect(rows).toHaveLength(4);
  expect(rows[1]).toMatchObject({ kind: "original", record: { id: "2" }, duplicates: 2 });
  expect(rows[2]).toMatchObject({ title: "Class", record: { id: "1" }, duplicates: 1 });
  expect(rows[3]).toMatchObject({ title: "Class", record: { id: "0" }, duplicates: 1 });
});

test("fall-back hours have distinct dividers, a half-hour offset still aligns to the wall clock", () => {
  const zone = process.env.TZ;
  try {
    process.env.TZ = "Europe/London";
    const at = Date.parse("2025-10-26T01:07:00Z");
    const group = (time: number) => block(String(time), messages.slice(0, 1), time);
    const rows = dayRows([group(at + 120000), group(at), group(at - 3600000)], [], new Set());
    expect(rows.map((r) => r.hour)).toEqual([at - 420000, undefined, at - 4020000]);
    process.env.TZ = "Asia/Kolkata";
    expect(dayRows([group(at)], [], new Set())[0]?.hour).toBe(at - 37 * 60000);
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
