import type { HistoryGroups, RecordSummary } from "../backendTypes";
import { chatName, conversationOwners, foldBlocks, foldRecords, isChat, newestFirst, type Block } from "./model";

type Header = { key: string; hour?: number };
export type DayRow = Header &
  (
    | { kind: "minor"; blocks: Block[]; expanded: boolean }
    | { kind: "activity"; block: Block; nested: boolean; expanded: boolean }
    | { kind: "message"; block: Block; record: RecordSummary; room?: string; repeated: boolean }
    | { kind: "original"; block: Block; record: RecordSummary; title?: string; duplicates: number }
    | { kind: "more"; size: number; expanded: boolean; block: Block; group: string }
  );

export const chatLimit = 40;
export function chatWindow(messages: RecordSummary[], anchor?: string) {
  const index = messages.findIndex((m) => m.id === anchor);
  const start = Math.max(0, Math.min(messages.length - chatLimit, index - Math.floor(chatLimit / 2)));
  return messages.slice(start, start + chatLimit);
}

function chatRows(rows: DayRow[], block: Block, disclosed: Set<string>, anchor?: string) {
  const rooms = new Map<string, RecordSummary[]>();
  for (const record of block.records.toSorted((a, b) => newestFirst(b, a))) {
    const room = chatName(record)!;
    const list = rooms.get(room);
    if (list) list.push(record);
    else rooms.set(room, [record]);
  }
  for (const [name, all] of rooms) {
    const group = "messages/" + block.id + "/" + all[0].id,
      expanded = disclosed.has(group);
    const messages = expanded ? all : chatWindow(all, anchor);
    let last: number | undefined;
    messages.forEach((record, i) => {
      const minute = Math.floor(Date.parse(record.t_start) / 60000);
      rows.push({
        kind: "message",
        key: "record/" + record.id,
        record,
        block,
        room: i === 0 && rooms.size > 1 ? name : undefined,
        repeated: minute === last,
      });
      last = minute;
    });
    if (all.length > chatLimit) rows.push({ kind: "more", key: group, size: all.length, expanded, block, group });
  }
}

// Flatten only visible disclosure levels. NSH can virtualize individual
// records even inside a long activity, instead of mounting the entire day.
export function dayRows(
  blocks: Block[],
  conversations: HistoryGroups["conversations"],
  disclosed: Set<string>,
  anchor?: string,
) {
  const owners = conversationOwners(conversations);
  const rows: DayRow[] = [];
  let lastHour: number | undefined;
  for (const item of foldBlocks(blocks)) {
    const start = new Date(item.blocks[0].start);
    // Subtract elapsed minutes so the two 01:00 hours on a fall-back day
    // remain distinct and zones offset by 30 or 45 minutes stay aligned.
    const hour = start.getTime() - ((start.getMinutes() * 60 + start.getSeconds()) * 1000 + start.getMilliseconds());
    const header = lastHour === hour ? undefined : hour;
    lastHour = hour;
    if (item.folded) {
      const expanded = disclosed.has(item.id);
      rows.push({ kind: "minor", key: item.id, hour: header, blocks: item.blocks, expanded });
      if (!expanded) continue;
    }
    for (const block of item.blocks) {
      const expanded = disclosed.has(block.id);
      rows.push({
        kind: "activity",
        key: "block/" + block.id,
        hour: item.folded ? undefined : header,
        block,
        nested: item.folded,
        expanded,
      });
      if (!expanded || block.records.length < 2) continue;
      if (isChat(block)) {
        chatRows(rows, block, disclosed, anchor);
        continue;
      }
      for (const run of foldRecords(block.records, owners)) {
        const records = run.conversation ? run.records : [run.records.find((r) => r.id === anchor) ?? run.records[0]];
        for (const record of records) {
          rows.push({
            kind: "original",
            key: "record/" + record.id,
            block,
            record,
            title: run.conversation?.title ?? undefined,
            duplicates: run.conversation ? 1 : run.records.length,
          });
        }
      }
    }
  }
  return rows;
}
