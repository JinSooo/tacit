import path from "node:path";
import { createHash } from "node:crypto";
import type { Json } from "../session-events.ts";
import { directoriesIn, type DatabaseSessionAdapter } from "./types.ts";
import { appendText, desktopData, messageTime, snapshot, type Rows } from "./desktop.ts";
import { levelRevision } from "./leveldb.ts";
import { indexedValues } from "./indexeddb.ts";

const stores = new Set(["conversations", "messages"]);
const hidden = (m: Json) => m.deleted || m.is_deleted || m.deleted_at || m.is_hidden || m.is_recalled;
function body(m: Json) {
  let blocks = m.content_block ?? m.content;
  if (typeof blocks === "string") {
    if (!/^\s*[[{]/.test(blocks)) return blocks;
    try { blocks = JSON.parse(blocks); } catch { return; }
  }
  if (!Array.isArray(blocks)) blocks = [blocks];
  return blocks.map((block: Json) => (block?.content ?? block)?.text_block?.text)
    .filter((text: unknown) => typeof text === "string").join("\n");
}

interface Chat { meta?: Json; messages: Map<string, Json> }

// A task can occur in both a conversation cell and a message page. Only use
// the newest version for each ID. Never fall back to the task title or preview.
function read(dir: string, floor: number) {
  const chats = new Map<string, Chat>();
  for (const { name, data } of indexedValues(dir, /^DoubaoPC_/, stores)) {
    const visited = new Set<object>();
    function visit(item: any) {
      if (!item || typeof item !== "object" || visited.has(item)) return;
      visited.add(item);
      if (Array.isArray(item)) { item.forEach(visit); return; }
      if (item.conversation_id) {
        const id = createHash("sha256").update(JSON.stringify([name, item.conversation_id])).digest("hex");
        const chat: Chat = chats.get(id) ?? { messages: new Map() };
        chats.set(id, chat);
        if (item.message_id) {
          const old = chat.messages.get(String(item.message_id));
          if (!old || Number(item.message_body_version ?? 0) >= Number(old.message_body_version ?? 0)) {
            chat.messages.set(String(item.message_id), item);
          }
          return;
        }
        if (("name" in item || "conversation_type" in item) &&
          (!chat.meta || Number(item.conv_version ?? 0) >= Number(chat.meta.conv_version ?? 0))) chat.meta = item;
      }
      for (const key of ["data", "cells", "conversation", "conversations", "messages", "message", "message_list"]) visit(item[key]);
    }
    visit(data);
  }
  const rows: Rows = [];
  let readable = false;
  for (const [id, { meta, messages }] of chats) {
    if (!meta || hidden(meta)) continue;
    let user = false;
    const ordered = [...messages.values()].sort((a, b) =>
      Number(a.index_in_conv) - Number(b.index_in_conv) || Number(a.create_time) - Number(b.create_time));
    for (const m of ordered) {
      const role = m.role ?? ({ "1": "user", "2": "assistant" } as Record<string, string>)[String(m.user_type)];
      if (role === "user") user = false;
      if (hidden(m) || (role !== "user" && role !== "assistant") || m.is_streaming || m.is_finished === false) continue;
      const time = messageTime(m.create_time);
      const text = body(m);
      if (!time || !text?.trim()) continue;
      if (role === "user") user = true;
      if (!user) continue; // Pinned bots and greetings are not conversations.
      readable = true;
      appendText(rows, id, null, role, time, text, floor, role === "assistant");
    }
  }
  return { rows, visibility: readable ? undefined : chats.size ? "no_transcript" as const : "empty" as const };
}

export const doubaoWork: DatabaseSessionAdapter = {
  id: "doubaowork",
  *databases({ doubaoworkDir }) {
    const dir = desktopData(doubaoworkDir ?? process.env.RA_DOUBAOWORK_DIR, "DoubaoWork");
    if (!dir) return;
    for (const profile of directoriesIn(dir)) {
      if (!/^(Default|Profile \d+)$/.test(path.basename(profile))) continue;
      for (const storage of directoriesIn(path.join(profile, "IndexedDB"))) {
        if (/^chrome_doubaowork-[a-z0-9-]+_0\.indexeddb\.leveldb$/i.test(path.basename(storage))) yield { path: storage };
      }
    }
    // Presence only. Do not enumerate accounts or open the encrypted message store.
    yield { path: path.join(dir, "sdk_storage") };
  },
  readDatabase({ path: dir }, previous, floor, rescan) {
    if (path.basename(dir) === "sdk_storage") {
      return { progress: { identity: "protected", updated: 0, boundary: [], visibility: "no_transcript" }, rows: [] };
    }
    return snapshot(previous, rescan, () => levelRevision(dir), () => read(dir, floor));
  },
};
