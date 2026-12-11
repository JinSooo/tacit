import { ANDROID_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import { chatAliases } from "./chat-aliases.ts";
import { chatApp, chatBodyKey, chatKey } from "./chat.ts";
import type { HubDB, StoredRecord } from "./db.ts";
import { isWeChatSource, sourceList, WECHAT_SOURCES } from "./record-sources.ts";

const timeWindowMs = 60 * 60 * 1000;
const desktopSources = sourceList([...WECHAT_SOURCES].filter(source => source !== ANDROID_WECHAT_SOURCE));
const androidSource = sourceList([ANDROID_WECHAT_SOURCE]);
type Candidate = { source: string; body: string; context: string };

function senderKey(context: StoredRecord["context"]): string | null {
  const extra = context?.extra;
  if (extra?.from_me === 1) return "1";
  if (extra?.from_me === 0 && typeof extra.sender === "string") return `0:${chatKey(extra.sender)}`;
  return null;
}

/** Called inside the ingest write transaction, after redaction and the same-source/tombstone check. */
export function duplicateWeChatMessage(hub: HubDB, record: StoredRecord): boolean {
  if (!isWeChatSource(record.source) || !record.context?.chat) return false;
  const chat = record.context.chat;
  const sender = senderKey(record.context), body = chatBodyKey(record.body);
  if (sender === null || !body) return false;

  const sources = record.source === ANDROID_WECHAT_SOURCE ? desktopSources : androidSource;
  const start = Date.parse(record.t_start);
  const candidates = hub.db.prepare<[number, number], Candidate>(`
    SELECT source,body,context FROM records
    WHERE source IN (${sources}) AND t_start_ms BETWEEN ? AND ? AND context IS NOT NULL
  `).all(start - timeWindowMs, start + timeWindowMs);
  let aliases: ReturnType<typeof chatAliases> | undefined;
  let canonicalChat: string | undefined;
  for (const candidate of candidates) {
    if (chatBodyKey(candidate.body) !== body) continue;
    const context = JSON.parse(candidate.context) as StoredRecord["context"];
    if (!context?.chat || senderKey(context) !== sender) continue;
    aliases ??= chatAliases(hub);
    canonicalChat ??= chatKey(aliases.name(chatApp(record), chat));
    if (chatKey(aliases.name(chatApp({ source: candidate.source, context }), context.chat)) === canonicalChat) return true;
  }
  return false;
}
