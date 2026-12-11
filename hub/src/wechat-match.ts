import { chatAliases, linkForwardedChat, type ChatAliases } from "./chat-aliases.ts";
import { chatApp, chatBodyKey, chatKey, isForwardImport } from "./chat.ts";
import type { HubDB, StoredRecord } from "./db.ts";
import { InputError } from "./input-error.ts";
import { publicRecord } from "./record-catalog.ts";
import { isWeChatSource, sourceList, WECHAT_SOURCES } from "./record-sources.ts";
import { DistillStore } from "./distill/store.ts";

const hour = 60 * 60 * 1000;
/** Shorter texts only pair when identical: one changed character there is usually another word. */
const nearMinLength = 6;
/** An identical text this long is one message even when the export and the window show different names. */
const anchorLength = 10;
/**
 * Short identical replies in a row also tie two reads together: a casual one-to-one chat rarely has a long message,
 * and its names differ between the export (WeChat name) and the window (the user's remark). Each counts its length,
 * capped at anchorLength, so a few chance "好的" do not add up.
 */
const sequencePairs = 3, sequenceWeight = 12;
const wechatSources = sourceList(WECHAT_SOURCES);

/**
 * One message as one path saw it. `key` keeps letters and digits only. A WeChat export names people by their
 * WeChat name while the window shows the group nickname or the user's remark, so `sender` is compared only when
 * nothing else ties two messages together; `me` is reliable on both paths.
 */
export type ChatMessage = { at: number; me: 0 | 1 | null; sender: string | null; key: string; length: number };

type Link = { strong: boolean; exact: boolean; length: number; score: number };

export function chatMessage(at: number, me: 0 | 1 | null, sender: string | null, body: string): ChatMessage {
  const key = chatBodyKey(body);
  return { at, me, sender: me === 1 || sender === null ? null : chatKey(sender), key, length: Array.from(key).length };
}

/** Misreading a screenshot changes a character or two; a later edit of a message usually changes its length. */
export function sameText(a: ChatMessage, b: ChatMessage): "exact" | "near" | null {
  if (!a.key || !b.key) return null;
  if (a.key === b.key) return "exact";
  const shorter = Math.min(a.length, b.length), longer = Math.max(a.length, b.length);
  if (shorter < nearMinLength || longer - shorter > 2) return null;
  return withinEdits(Array.from(a.key), Array.from(b.key), Math.max(1, Math.floor(longer / 8))) ? "near" : null;
}

function withinEdits(a: string[], b: string[], limit: number): boolean {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const current = new Array<number>(b.length + 1).fill(limit + 1);
    current[0] = i;
    let best = i;
    for (let j = Math.max(1, i - limit); j <= Math.min(b.length, i + limit); j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, current[j]!);
    }
    if (best > limit) return false;
    previous = current;
  }
  return previous[b.length]! <= limit;
}

function link(a: ChatMessage, b: ChatMessage): Link | null {
  if (Math.abs(a.at - b.at) > hour) return null;
  if (a.me !== null && b.me !== null && a.me !== b.me) return null;
  const text = sameText(a, b);
  if (!text) return null;
  const sameSpeaker = a.me === 1 && b.me === 1 || a.me !== 1 && b.me !== 1 && a.sender !== null && a.sender === b.sender;
  const exact = text === "exact", strong = exact && (sameSpeaker || a.length >= anchorLength);
  return { strong, exact, length: a.length, score: strong ? 4 : exact ? 3 : 2 };
}

/**
 * Pairs two reads of one chat, keeping both in order, so a corrected message sent after the original is not taken
 * for it. A pair that only looks alike (a misread character, a short reply under another name) counts only when the
 * same alignment also holds a pair that stands on its own, or enough identical replies in a row.
 */
export function alignChat(incoming: readonly ChatMessage[], stored: readonly ChatMessage[]): [number, number][] {
  const n = incoming.length, m = stored.length;
  if (!n || !m) return [];
  const width = m + 1, score = new Int32Array((n + 1) * width);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const paired = link(incoming[i - 1]!, stored[j - 1]!);
      score[i * width + j] = Math.max(score[(i - 1) * width + j]!, score[i * width + j - 1]!,
        paired ? score[(i - 1) * width + j - 1]! + paired.score : 0);
    }
  }
  const pairs: [number, number][] = [];
  let strong = 0, exact = 0, weight = 0;
  for (let i = n, j = m; i > 0 && j > 0;) {
    const here = score[i * width + j]!;
    if (here === score[(i - 1) * width + j]) i--;
    else if (here === score[i * width + j - 1]) j--;
    else {
      const paired = link(incoming[i - 1]!, stored[j - 1]!)!;
      if (paired.strong) strong++;
      if (paired.exact) { exact++; weight += Math.min(paired.length, anchorLength); }
      pairs.push([i - 1, j - 1]);
      i--; j--;
    }
  }
  return strong || exact >= sequencePairs && weight >= sequenceWeight ? pairs.reverse() : [];
}

type Candidate = Pick<StoredRecord, "id" | "source" | "t_start" | "body" | "context">;
type CandidateRow = Omit<Candidate, "context"> & { context: string };

function meFlag(record: Pick<StoredRecord, "context">): 0 | 1 | null {
  const value = record.context?.extra?.from_me;
  return value === 1 ? 1 : value === 0 ? 0 : null;
}

function messageOf(record: Candidate): ChatMessage {
  const sender = record.context?.extra?.sender;
  return chatMessage(Date.parse(record.t_start), meFlag(record), typeof sender === "string" ? sender : null, record.body);
}

function storedCandidates(hub: HubDB, from: number, to: number, forwardsOnly: boolean, filter = ""): Candidate[] {
  return hub.db.prepare<[number, number], CandidateRow>(`
    SELECT r.id,r.source,r.t_start,r.body,r.context FROM records r
    WHERE r.source IN (${wechatSources}) AND r.t_start_ms BETWEEN ? AND ? AND r.context IS NOT NULL
    ${forwardsOnly ? "AND json_extract(r.context,'$.extra.import')='forward'" : ""} ${filter}
    ORDER BY r.t_start_ms, r.rowid
  `).all(from, to).map(row => ({ ...row, context: JSON.parse(row.context) as StoredRecord["context"] }));
}

const byTime = (records: readonly Candidate[]) => records.map((record, index) => ({ record, index, at: Date.parse(record.t_start) }))
  .sort((a, b) => a.at - b.at || a.index - b.index).map(entry => entry.record);

const linkPairs = 3, linkCoverage = 0.5;

/** Share of the stored messages between the first and last matched one that the alignment matched. */
function coverage(pairs: readonly [number, number][]): number {
  if (!pairs.length) return 0;
  const rows = pairs.map(([, j]) => j);
  return pairs.length / (Math.max(...rows) - Math.min(...rows) + 1);
}

/**
 * A forwarded export names no chat, so the name it was saved under (a WeChat name, or whatever the user typed) is only
 * a guess. When its messages line up with exactly one chat the window read, and cover at least half of what the window
 * read of that chat over the matched stretch, that chat is where the export belongs. A name the window itself showed,
 * or one already linked, is left alone. `extraReads` are window reads of this batch that are not stored yet.
 */
function linkTarget(hub: HubDB, aliases: ChatAliases, forwards: readonly Candidate[], extraReads: readonly Candidate[]): string | null {
  const first = forwards[0];
  if (!first?.context?.chat) return null;
  const app = chatApp(first), name = first.context.chat;
  if (aliases.windowChat(app, name) || chatKey(aliases.name(app, name)) !== chatKey(name)) return null;
  const ordered = byTime(forwards), times = ordered.map(record => Date.parse(record.t_start));
  const chats = new Map<string, Candidate[]>();
  for (const read of storedCandidates(hub, Math.min(...times) - hour, Math.max(...times) + hour, false).concat(extraReads)) {
    if (isForwardImport(read) || !read.context?.chat || meFlag(read) === null) continue;
    const key = chatKey(aliases.name(chatApp(read), read.context.chat));
    if (key !== chatKey(name)) chats.set(key, [...chats.get(key) ?? [], read]);
  }
  const incoming = ordered.map(messageOf);
  const fits = [...chats.values()].flatMap(records => {
    const reads = byTime(records), pairs = alignChat(incoming, reads.map(messageOf));
    if (pairs.length < linkPairs || coverage(pairs) < linkCoverage) return [];
    return [{ chat: aliases.name(chatApp(reads[0]!), reads[0]!.context!.chat!), pairs: pairs.length }];
  }).sort((a, b) => b.pairs - a.pairs);
  return fits.length && fits[1]?.pairs !== fits[0]!.pairs ? fits[0]!.chat : null;
}

const exportName = (app: string, chat: string) => [app, chatKey(chat)].join("\u0000");

/** Stored exports under these names (`exportName`) move, with their frames, to the chats they were linked to. */
function relabelExports(hub: HubDB, names: ReadonlySet<string>) {
  if (!names.size) return;
  const ids = hub.db.prepare<[], { id: string; source: string; context: string }>(`SELECT r.id,r.source,r.context FROM records r
    WHERE r.source IN (${wechatSources}) AND r.context IS NOT NULL AND json_extract(r.context,'$.extra.import')='forward'`).all()
    .filter(row => {
      const context = JSON.parse(row.context) as StoredRecord["context"];
      return !!context?.chat && names.has(exportName(chatApp({ source: row.source, context }), context.chat));
    }).map(row => row.id);
  new DistillStore(hub).relabelFrames(ids);
}

function linkExport(hub: HubDB, app: string, chat: string, target: string) {
  linkForwardedChat(hub.db, app, chat, target);
  relabelExports(hub, new Set([exportName(app, chat)]));
}

/** Links exports saved before links existed, and moves frames built before a link. Runs once when the Hub opens the database. */
export function learnForwardedChatLinks(hub: HubDB) {
  const exports = new Map<string, Candidate[]>();
  for (const row of hub.db.prepare<[], CandidateRow>(`SELECT r.id,r.source,r.t_start,r.body,r.context FROM records r
    WHERE r.source IN (${wechatSources}) AND r.context IS NOT NULL AND json_extract(r.context,'$.extra.import')='forward'
    ORDER BY r.t_start_ms, r.rowid`).all()) {
    const record = { ...row, context: JSON.parse(row.context) as StoredRecord["context"] };
    if (!record.context?.chat || meFlag(record) === null) continue;
    const key = exportName(chatApp(record), record.context.chat);
    exports.set(key, [...exports.get(key) ?? [], record]);
  }
  for (const records of exports.values()) {
    const found = linkTarget(hub, chatAliases(hub), records, []);
    if (found) linkForwardedChat(hub.db, chatApp(records[0]!), records[0]!.context!.chat!, found);
  }
  const linked = hub.db.prepare<[], { app: string; chat: string }>("SELECT app,chat FROM wechat_chat_links").all();
  relabelExports(hub, new Set(linked.map(row => exportName(row.app, row.chat))));
}

/**
 * Messages in this batch that are already stored through the other path: a forwarded export against window reads,
 * or another device's export of the same chat. The first copy stays. Window reads are never compared with each other,
 * and one source's own exports rely on their stable source_ref, so two equal short replies in one export both stay.
 * Earlier groups in the same batch count as stored.
 */
export function weChatCopies(hub: HubDB, batch: readonly Candidate[]): Set<string> {
  const copies = new Set<string>();
  const usable = batch.filter(record => isWeChatSource(record.source) && record.context?.chat && meFlag(record) !== null &&
    chatBodyKey(record.body) && Number.isFinite(Date.parse(record.t_start)));
  if (!usable.length) return copies;
  // Window reads arrive every few seconds and rarely have a forward nearby; build aliases only when one does.
  let aliases: ReturnType<typeof chatAliases> | undefined;
  const chatOf = (record: Candidate) => chatKey((aliases ??= chatAliases(hub)).name(chatApp(record), record.context!.chat!));
  const groups = new Map<string, Candidate[]>();
  for (const record of usable) {
    const key = [isForwardImport(record) ? "forward" : "window", record.source, chatApp(record), chatKey(record.context!.chat!)].join("\u0000");
    const group = groups.get(key);
    if (group) group.push(record); else groups.set(key, [record]);
  }
  const kept: Candidate[] = [];
  for (const group of groups.values()) {
    const first = group[0]!, forward = isForwardImport(first);
    const ordered = byTime(group), times = ordered.map(record => Date.parse(record.t_start));
    // Another device's export is an exact copy; a window read may be misread or show another name.
    const other = (record: Candidate) => forward ? !(isForwardImport(record) && record.source === first.source) : isForwardImport(record);
    const stored = storedCandidates(hub, Math.min(...times) - hour, Math.max(...times) + hour, !forward);
    if (forward) {
      const found = linkTarget(hub, aliases ??= chatAliases(hub), ordered, kept);
      if (found) { linkExport(hub, chatApp(first), first.context!.chat!, found); aliases = undefined; }
    } else if (stored.length) {
      // Exports saved earlier under a guessed name may turn out to be this chat.
      const exports = new Map<string, Candidate[]>();
      for (const record of stored) {
        const key = [chatApp(record), chatKey(record.context!.chat!)].join("\u0000");
        exports.set(key, [...exports.get(key) ?? [], record]);
      }
      for (const records of exports.values()) {
        const found = linkTarget(hub, aliases ??= chatAliases(hub), records, [...kept, ...ordered]);
        if (found) { linkExport(hub, chatApp(records[0]!), records[0]!.context!.chat!, found); aliases = undefined; }
      }
    }
    const nearby = stored.concat(kept).filter(other);
    let pending = ordered;
    if (nearby.length) {
      const chat = chatOf(first), sameChat = nearby.filter(record => chatOf(record) === chat);
      const against = forward ? [sameChat.filter(isForwardImport), sameChat.filter(record => !isForwardImport(record))] : [sameChat];
      for (const others of against) {
        const paired = new Set(alignChat(pending.map(messageOf), byTime(others).map(messageOf)).map(([i]) => i));
        for (const i of paired) copies.add(pending[i]!.id);
        pending = pending.filter((_, i) => !paired.has(i));
      }
    }
    kept.push(...pending);
  }
  return copies;
}

const maxMessages = 200;

/**
 * Which chat a forwarded export came from, judged by the messages the Hub already holds around the same time. A WeChat
 * export names no chat. Names appear only when the matched messages agree on who sent them.
 */
export function matchWeChatChat(hub: HubDB, body: Record<string, unknown>, includePrivate: boolean) {
  const raw = body.messages;
  if (!Array.isArray(raw) || !raw.length || raw.length > maxMessages) throw new InputError(`messages 必须是 1–${maxMessages} 条消息`);
  const messages = raw.map(item => {
    const { sender, t, body: text } = (item ?? {}) as Record<string, unknown>;
    if (typeof sender !== "string" || !sender.trim() || sender.length > 512 || typeof t !== "number" || !Number.isFinite(t) ||
        typeof text !== "string" || text.length > 20_000) throw new InputError("messages 每条需要 sender、t 和 body");
    return { sender, message: chatMessage(t, null, sender, text) };
  }).filter(entry => entry.message.key);
  if (!messages.length) return { chat: null, speakers: {} };
  const times = messages.map(entry => entry.message.at);
  const aliases = chatAliases(hub);
  const chats = new Map<string, { names: Map<string, number>; records: Candidate[] }>();
  for (const record of storedCandidates(hub, Math.min(...times) - hour, Math.max(...times) + hour, false,
    includePrivate ? "" : `AND ${publicRecord}`)) {
    const name = aliases.name(chatApp(record), record.context?.chat ?? "");
    if (!name || meFlag(record) === null) continue;
    const entry = chats.get(chatKey(name)) ?? { names: new Map<string, number>(), records: [] };
    entry.names.set(name, (entry.names.get(name) ?? 0) + 1);
    entry.records.push(record);
    chats.set(chatKey(name), entry);
  }
  const ranked = [...chats.values()].map(entry => ({ entry, pairs: alignChat(messages.map(m => m.message), entry.records.map(messageOf)) }))
    // A few messages relayed from a busy group cover little of it and do not name the chat.
    .filter(result => result.pairs.length >= Math.min(2, messages.length) && coverage(result.pairs) >= linkCoverage)
    .sort((a, b) => b.pairs.length - a.pairs.length);
  const best = ranked[0];
  if (!best || ranked[1]?.pairs.length === best.pairs.length) return { chat: null, speakers: {} };
  const seen = new Map<string, Set<0 | 1>>();
  for (const [i, j] of best.pairs) {
    const sender = messages[i]!.sender, flag = meFlag(best.entry.records[j]!)!;
    seen.set(sender, (seen.get(sender) ?? new Set<0 | 1>()).add(flag));
  }
  const speakers: Record<string, "me" | "other"> = {};
  for (const [sender, flags] of seen) if (flags.size === 1) speakers[sender] = flags.has(1) ? "me" : "other";
  const chat = [...best.entry.names].sort((a, b) => b[1] - a[1])[0]![0];
  return { chat, speakers };
}
