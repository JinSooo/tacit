import { chatAliases, linkForwardedChat, type ChatAliases } from "./chat-aliases.ts";
import { chatApp, chatBodyKey, chatKey, isForwardImport } from "./chat.ts";
import type { HubDB, StoredRecord } from "./db.ts";
import { WireError } from "./devices/envelope.ts";
import { InputError } from "./input-error.ts";
import { publicRecord } from "./record-catalog.ts";
import { isWeChatSource, sourceList, WECHAT_SOURCES } from "./record-sources.ts";
import { DistillStore } from "./distill/store.ts";

const hour = 60 * 60 * 1000;
/** Shorter texts only pair when identical: one changed character there is usually another word. */
const nearMinLength = 6;
/** Longer texts are compared exactly; a screen read of a long message rarely has just one or two slips anyway. */
const nearMaxLength = 400;
/** An identical text this long is one message even when the export and the window show different names. */
const anchorLength = 10;
/**
 * Short identical replies in a row also tie two reads together: a casual one-to-one chat rarely has a long message,
 * and its names differ between the export (WeChat name) and the window (the user's remark). Each counts its length,
 * capped at anchorLength, so a few chance "好的" do not add up.
 */
const sequencePairs = 3, sequenceWeight = 12;
/**
 * Messages further apart than this are aligned separately. A stretch also stops after 500 messages or three hours,
 * which bounds each alignment: its stored side covers at most five hours of the chat.
 */
const stretchGap = hour, stretchSize = 500, stretchSpan = 3 * hour;
const wechatSources = sourceList(WECHAT_SOURCES);

/**
 * One message as one path saw it. `key` keeps letters and digits only; `marks` keeps what `key` drops but changes
 * the meaning (see `marksOf`), so "+5000" and "-5000" stay apart. A WeChat export names people by their WeChat
 * name while the window shows the group nickname or the user's remark, so a different `sender` is accepted only with
 * support from other messages; `me` is reliable on both paths. `screen` marks a screenshot read, the only path that
 * misreads characters.
 */
export type ChatMessage = {
  at: number; me: 0 | 1 | null; sender: string | null; key: string; length: number; marks: string; screen: boolean;
};

/**
 * `renamed`: two known, different names. `unsure`: someone else's message with no name on one side, so nothing says
 * it is the same person.
 */
type Link = { strong: boolean; exact: boolean; renamed: boolean; unsure: boolean; length: number; score: number };

const amount = String.raw`[+-]?\s*[$¥€£]?\s*[+-]?\s*(?:\d+(?:[.,:]\d+)*|\.\d+)\s*%?(?:\s*[$¥€£])?`;
const amounts = new RegExp(`${amount}(?:\s*[-+*/×÷]\s*${amount})*`, "gu");

/**
 * Numbers with their sign, currency on either side, decimal point, percentage and arithmetic, each kept apart from
 * the next so "1 23" and "12 3" differ; then whether the message asks or exclaims. Emoji are left out: a window read
 * may show them differently from the export.
 */
function marksOf(body: string): string {
  const text = body.normalize("NFKC").replace(/[−–—]/gu, "-");
  return [...(text.match(amounts) ?? []).map(found => found.replace(/\s+/gu, "")),
    text.includes("?") ? "?" : "", text.includes("!") ? "!" : ""].join(" ");
}

export function chatMessage(at: number, me: 0 | 1 | null, sender: string | null, body: string, screen = false): ChatMessage {
  const key = chatBodyKey(body), name = me === 1 || sender === null ? "" : chatKey(sender);
  return { at, me, sender: name || null, key, length: Array.from(key).length, marks: marksOf(body), screen };
}

/** Misreading a screenshot changes a character or two; a later edit of a message usually changes its length. */
export function sameText(a: ChatMessage, b: ChatMessage): "exact" | "near" | null {
  if (!a.key || !b.key || a.marks !== b.marks) return null;
  if (a.key === b.key) return "exact";
  // An export, an accessibility read and another device's export are all copied text.
  if (!a.screen && !b.screen) return null;
  const shorter = Math.min(a.length, b.length), longer = Math.max(a.length, b.length);
  if (shorter < nearMinLength || longer > nearMaxLength || longer - shorter > 2) return null;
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
  const others = a.me !== 1 && b.me !== 1, named = others && a.sender !== null && b.sender !== null;
  const sameSpeaker = a.me === 1 && b.me === 1 || named && a.sender === b.sender;
  const renamed = named && a.sender !== b.sender, unsure = others && !named;
  const exact = text === "exact", strong = exact && (sameSpeaker || a.length >= anchorLength);
  // The same speaker wins a tie, so a reply goes to its own sender's copy rather than another member's.
  return { strong, exact, renamed, unsure, length: a.length, score: (strong ? 4 : exact ? 3 : 2) * 2 + (sameSpeaker ? 1 : 0) };
}

type Step = { i: number; j: number; link: Link };

/**
 * Pairs two reads of one chat, keeping both in order, so a corrected message sent after the original is not taken
 * for it. A pair is "beside" another when the two are next to each other in both reads, within the hour in each; a run is
 * pairs beside each other, so a message only one side has breaks it. Only pairs that hold up are returned:
 * - a pair under two different names needs neither name to appear as is on the other side and one name for each
 *   person; otherwise it is dropped and breaks the run. It stands on its own with a second identical message under
 *   the same two names, or, for a long message, with an identical pair right before or after it in either read;
 * - an identical pair the rule above does not settle (a short message under two names, or someone else's message
 *   with no name on one side) needs pairs beside it on both sides and, in its run, one that stands on its own;
 * - a misread pair needs, in its run, a pair that stands on its own both before and after it. A correction is sent
 *   after the original, so at the edge of what one path saw, a one-character difference cannot be told from a
 *   correction and both stay. Under two names, those names also need an identical pair of their own;
 * - within one stretch of the chat, pairs count only next to one that does on its own, or in a run of identical
 *   replies.
 * `loose` keeps every pair whose names agree, for guessing which chat an export came from: the user confirms the
 * guess, and a misread at the edge still tells who is who.
 */
export function alignChat(incoming: readonly ChatMessage[], stored: readonly ChatMessage[], loose = false): [number, number][] {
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
  const steps: Step[] = [];
  for (let i = n, j = m; i > 0 && j > 0;) {
    const here = score[i * width + j]!;
    if (here === score[(i - 1) * width + j]) i--;
    else if (here === score[i * width + j - 1]) j--;
    else {
      steps.push({ i: i - 1, j: j - 1, link: link(incoming[i - 1]!, stored[j - 1]!)! });
      i--; j--;
    }
  }
  return supported(incoming, stored, steps.reverse(), loose);
}

function supported(incoming: readonly ChatMessage[], stored: readonly ChatMessage[], steps: readonly Step[], loose: boolean): [number, number][] {
  const names = (messages: readonly ChatMessage[]) => new Set(messages.flatMap(m => m.me !== 1 && m.sender !== null ? [m.sender] : []));
  const incomingNames = names(incoming), storedNames = names(stored);
  const to = new Map<string, Set<string>>(), from = new Map<string, Set<string>>(), uses = new Map<string, number>();
  const speakers = (step: Step) => [incoming[step.i]!.sender!, stored[step.j]!.sender!] as const;
  const pair = (step: Step) => speakers(step).join("\u0000");
  for (const step of steps) {
    if (incoming[step.i]!.me === 1 || stored[step.j]!.me === 1 || step.link.unsure) continue;
    const [a, b] = speakers(step);
    to.set(a, (to.get(a) ?? new Set()).add(b));
    from.set(b, (from.get(b) ?? new Set()).add(a));
    if (step.link.renamed && step.link.exact) uses.set(pair(step), (uses.get(pair(step)) ?? 0) + 1);
  }
  const plain = (step: Step) => !step.link.renamed && !step.link.unsure;
  const named = (step: Step) => {
    if (!step.link.renamed) return true;
    const [a, b] = speakers(step);
    return !storedNames.has(a) && !incomingNames.has(b) && to.get(a)!.size === 1 && from.get(b)!.size === 1 &&
      (step.link.exact || !!uses.get(pair(step)));
  };
  const within = (a: Step, b: Step) => Math.abs(incoming[a.i]!.at - incoming[b.i]!.at) <= hour &&
    Math.abs(stored[a.j]!.at - stored[b.j]!.at) <= hour;
  const beside = (a: Step, b: Step) => b.i - a.i === 1 && b.j - a.j === 1 && within(a, b);
  const solid = (step: Step) => step.link.exact && !step.link.unsure && named(step);
  const nextTo = (k: number) => [steps[k - 1], steps[k + 1]].some(other => !!other && solid(other) && within(other, steps[k]!) &&
    (Math.abs(other.i - steps[k]!.i) === 1 || Math.abs(other.j - steps[k]!.j) === 1));
  const alone = steps.map((step, k) => solid(step) &&
    (plain(step) || (uses.get(pair(step)) ?? 0) >= 2 || step.link.strong && nextTo(k)));
  const members = steps.map((step, k) => ({ step, k })).filter(({ step }) => named(step));
  const keep = new Set<number>();
  if (loose) for (const { k } of members) keep.add(k);
  else {
    for (const run of split(members, (a, b) => !beside(a.step, b.step))) {
      run.forEach(({ step, k }, p) => {
        const before = run.slice(0, p).some(other => alone[other.k]), after = run.slice(p + 1).some(other => alone[other.k]);
        if (alone[k] || (step.link.exact ? p > 0 && p < run.length - 1 && (before || after) : before && after)) keep.add(k);
      });
    }
  }
  const kept = steps.filter((_, k) => keep.has(k));
  const pairs: [number, number][] = [];
  for (const stretch of split(kept, (a, b) => incoming[b.i]!.at - incoming[a.i]!.at > stretchGap ||
    stored[b.j]!.at - stored[a.j]!.at > stretchGap)) {
    let strong = 0, exact = 0, weight = 0;
    for (const { link } of stretch) {
      if (link.strong) strong++;
      if (link.exact) { exact++; weight += Math.min(link.length, anchorLength); }
    }
    if (strong || exact >= sequencePairs && weight >= sequenceWeight) pairs.push(...stretch.map(({ i, j }) => [i, j] as [number, number]));
  }
  return pairs;
}

/** Consecutive runs of `items`, cut wherever `apart` holds between neighbours. */
function split<T>(items: readonly T[], apart: (a: T, b: T) => boolean): T[][] {
  const runs: T[][] = [];
  for (const item of items) {
    const run = runs.at(-1);
    if (run && !apart(run.at(-1)!, item)) run.push(item); else runs.push([item]);
  }
  return runs;
}

type Candidate = Pick<StoredRecord, "id" | "source" | "source_ref" | "t_start" | "body" | "context" | "capture" | "sensitivity">;
type CandidateRow = Omit<Candidate, "context" | "capture"> & { context: string; capture: string; hidden: number };
const candidateColumns = `r.id,r.source,r.source_ref,r.t_start,r.body,r.context,r.capture,r.sensitivity,NOT ${publicRecord} AS hidden`;
/** A stored record counts as private once a later correction made it so, even though its own row still says normal. */
const candidate = (row: CandidateRow): Candidate => ({
  id: row.id, source: row.source, source_ref: row.source_ref, t_start: row.t_start, body: row.body,
  sensitivity: row.hidden ? "private" : row.sensitivity,
  context: JSON.parse(row.context) as StoredRecord["context"], capture: JSON.parse(row.capture) as StoredRecord["capture"],
});

function meFlag(record: Pick<StoredRecord, "context">): 0 | 1 | null {
  const value = record.context?.extra?.from_me;
  return value === 1 ? 1 : value === 0 ? 0 : null;
}

const at = (record: Pick<Candidate, "t_start">) => Date.parse(record.t_start);
const secret = (record: Pick<Candidate, "sensitivity">) => record.sensitivity === "private";

function messageOf(record: Candidate): ChatMessage {
  const sender = record.context?.extra?.sender;
  return chatMessage(at(record), meFlag(record), typeof sender === "string" ? sender : null, record.body,
    record.capture?.method === "ocr");
}

/** Stored messages that can be compared: in a named chat and known to be the user's or not. */
function storedCandidates(hub: HubDB, from: number, to: number, forwardsOnly: boolean, filter = ""): Candidate[] {
  return hub.db.prepare<[number, number], CandidateRow>(`
    SELECT ${candidateColumns} FROM records r
    WHERE r.source IN (${wechatSources}) AND r.t_start_ms BETWEEN ? AND ? AND json_type(r.context,'$.chat')='text'
      AND json_extract(r.context,'$.extra.from_me') IN (0,1)
    ${forwardsOnly ? "AND json_extract(r.context,'$.extra.import')='forward'" : ""} ${filter}
    ORDER BY r.t_start_ms, r.rowid
  `).all(from, to).map(candidate);
}

const byTime = <T extends Pick<Candidate, "t_start">>(records: readonly T[]) => records.map((record, index) => ({ record, index, at: at(record) }))
  .sort((a, b) => a.at - b.at || a.index - b.index).map(entry => entry.record);

/** Time-ordered `records` cut into stretches that are aligned on their own. */
function stretches<T>(records: readonly T[], time: (record: T) => number): T[][] {
  const runs: T[][] = [];
  for (const record of records) {
    const run = runs.at(-1);
    if (run && run.length < stretchSize && time(record) - time(run.at(-1)!) <= stretchGap && time(record) - time(run[0]!) <= stretchSpan) {
      run.push(record);
    } else runs.push([record]);
  }
  return runs;
}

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
 * read of that chat over each matched stretch, that chat is where the export belongs; each window message counts once,
 * however many stretches it matched. A name the window itself showed (stored, in this batch, or only as a copy), or one
 * already linked, is left alone. Private messages take no part, and the target is named from public records only: a
 * link changes the name shown for every message saved under it. `reads` are window reads of this batch not stored yet;
 * `shown` names (`exportName`) every chat a window read in the whole upload showed, including ones stored after this.
 */
function linkTarget(hub: HubDB, aliases: ChatAliases, forwards: readonly Candidate[], reads: readonly Candidate[],
  shown: ReadonlySet<string>): string | null {
  const first = forwards[0];
  if (!first?.context?.chat) return null;
  const app = chatApp(first), name = first.context.chat;
  if (aliases.windowChat(app, name) || chatKey(aliases.name(app, name)) !== chatKey(name)) return null;
  if (shown.has(exportName(app, name))) return null;
  if (hub.db.prepare("SELECT 1 FROM wechat_copies WHERE forward=0 AND app=? AND chat=?").get(app, chatKey(name))) return null;
  const named = chatAliases(hub, "public");
  const rejected = new Set(hub.db.prepare<[string, string], { target: string }>(
    "SELECT target FROM wechat_chat_link_rejects WHERE app=? AND chat=?").all(app, chatKey(name))
    .map(row => chatKey(named.name(app, row.target))));
  const totals = new Map<string, { chat: string; reads: Set<string> }>();
  for (const part of stretches(byTime(forwards.filter(record => !secret(record))), at)) {
    const from = at(part[0]!) - hour, to = at(part.at(-1)!) + hour;
    const chats = new Map<string, Candidate[]>();
    for (const read of storedCandidates(hub, from, to, false, `AND ${publicRecord}`)
      .concat(reads.filter(read => !secret(read) && at(read) >= from && at(read) <= to))) {
      if (isForwardImport(read)) continue;
      const key = chatKey(named.name(chatApp(read), read.context!.chat!));
      if (key !== chatKey(name) && !rejected.has(key)) chats.set(key, [...chats.get(key) ?? [], read]);
    }
    const incoming = part.map(messageOf);
    for (const [key, records] of chats) {
      const ordered = byTime(records), pairs = alignChat(incoming, ordered.map(messageOf));
      if (!pairs.length || coverage(pairs) < linkCoverage) continue;
      const total = totals.get(key) ?? { chat: named.name(chatApp(ordered[0]!), ordered[0]!.context!.chat!), reads: new Set<string>() };
      for (const [, j] of pairs) total.reads.add(ordered[j]!.id);
      totals.set(key, total);
    }
  }
  const fits = [...totals.values()].map(fit => ({ chat: fit.chat, pairs: fit.reads.size }))
    .filter(fit => fit.pairs >= linkPairs).sort((a, b) => b.pairs - a.pairs);
  return fits.length && fits[1]?.pairs !== fits[0]!.pairs ? fits[0]!.chat : null;
}

const exportName = (app: string, chat: string) => [app, chatKey(chat)].join("\u0000");
/** Every chat a WeChat window read in this upload shows, valid or not, so no export is linked to it meanwhile. */
export function windowChatNames(records: readonly unknown[]): Set<string> {
  const names = new Set<string>();
  for (const raw of records) {
    const record = raw as Partial<Candidate> | null;
    if (!record || typeof record !== "object" || typeof record.source !== "string" || !isWeChatSource(record.source)) continue;
    const chat = record.context?.chat;
    if (typeof chat === "string" && chat && !isForwardImport(record as Candidate)) names.add(exportName(chatApp(record as Candidate), chat));
  }
  return names;
}

/**
 * How `wechat_copies` names a copy: its stable key, or, when the source sent none, its id behind a NUL no device
 * writes, so it cannot meet a real source_ref.
 */
const copyRef = (record: Pick<Candidate, "id" | "source_ref">) => record.source_ref ?? `\u0000id:${record.id}`;

/** Refresh the stored exports under these names (`exportName`) after a link changes. */
function relabelExports(hub: HubDB, names: ReadonlySet<string>, unlink = false) {
  if (!names.size) return;
  const ids = hub.db.prepare<[], { id: string; source: string; context: string }>(`SELECT r.id,r.source,r.context FROM records r
    WHERE r.source IN (${wechatSources}) AND r.context IS NOT NULL AND json_extract(r.context,'$.extra.import')='forward'`).all()
    .filter(row => {
      const context = JSON.parse(row.context) as StoredRecord["context"];
      return !!context?.chat && names.has(exportName(chatApp({ source: row.source, context }), context.chat));
    }).map(row => row.id);
  new DistillStore(hub).relabelFrames(ids, { unlink });
}

function linkExport(hub: HubDB, app: string, chat: string, target: string) {
  linkForwardedChat(hub.db, app, chat, target);
  relabelExports(hub, new Set([exportName(app, chat)]));
}

function forwardedName(hub: HubDB, id: string) {
  const record = hub.stored(id);
  return record?.context?.chat && isForwardImport(record) ? { app: chatApp(record), chat: record.context.chat } : null;
}

export function forwardedChatLink(hub: HubDB, id: string) {
  if (hub.frozen) return null;
  const name = forwardedName(hub, id);
  if (!name) return null;
  const link = hub.db.prepare<[string, string], { target: string }>(
    "SELECT target FROM wechat_chat_links WHERE app=? AND chat=?").get(name.app, chatKey(name.chat));
  return link ? { chat: name.chat, target: link.target } : null;
}

export function undoForwardedChatLink(hub: HubDB, id: string, input: unknown) {
  if (hub.frozen) throw new WireError(409, "当前只能查看记录");
  const { target } = (input ?? {}) as { target?: unknown };
  if (typeof target !== "string" || !chatKey(target)) throw new InputError("缺少已确认的聊天名");
  const sql = hub.db;
  return sql.transaction(() => {
    const name = forwardedName(hub, id);
    if (!name) throw new WireError(404, "转发记录不存在");
    const { app } = name, chat = chatKey(name.chat), rejected = chatKey(target);
    const link = sql.prepare<[string, string], { target: string }>(
      "SELECT target FROM wechat_chat_links WHERE app=? AND chat=?").get(app, chat);
    if (!link && sql.prepare("SELECT 1 FROM wechat_chat_link_rejects WHERE app=? AND chat=? AND target=?").get(app, chat, rejected)) {
      return { undone: true };
    }
    if (link?.target !== target) throw new WireError(409, "聊天已更新，请重新确认");
    sql.prepare("INSERT OR IGNORE INTO wechat_chat_link_rejects(app,chat,target,created_at) VALUES(?,?,?,?)")
      .run(app, chat, rejected, new Date().toISOString());
    sql.prepare("DELETE FROM wechat_chat_links WHERE app=? AND chat=?").run(app, chat);
    sql.prepare("UPDATE chat_alias_state SET changed=hex(randomblob(16)) WHERE k=1").run();
    relabelExports(hub, new Set([exportName(app, chat)]), true);
    return { undone: true };
  }).immediate();
}

/** Links exports saved before links existed, and moves frames built before a link. Runs once when the Hub opens the database. */
export function learnForwardedChatLinks(hub: HubDB) {
  const exports = new Map<string, Candidate[]>();
  for (const row of hub.db.prepare<[], CandidateRow>(`SELECT ${candidateColumns}
    FROM records r WHERE r.source IN (${wechatSources}) AND json_type(r.context,'$.chat')='text'
      AND json_extract(r.context,'$.extra.import')='forward' AND json_extract(r.context,'$.extra.from_me') IN (0,1)
    ORDER BY r.t_start_ms, r.rowid`).all()) {
    const record = candidate(row);
    const key = exportName(chatApp(record), record.context!.chat!);
    exports.set(key, [...exports.get(key) ?? [], record]);
  }
  for (const records of exports.values()) {
    const found = linkTarget(hub, chatAliases(hub), records, [], new Set());
    if (found) linkForwardedChat(hub.db, chatApp(records[0]!), records[0]!.context!.chat!, found);
  }
  const linked = hub.db.prepare<[], { app: string; chat: string }>("SELECT app,chat FROM wechat_chat_links").all();
  relabelExports(hub, new Set(linked.map(row => exportName(row.app, row.chat))));
}

/**
 * Messages in this batch that are already stored through the other path: a forwarded export against window reads,
 * or another device's export of the same chat. The first copy stays. Window reads are never compared with each other,
 * and one source's own exports rely on their stable source_ref, so two equal short replies in one export both stay.
 * Earlier groups in the same batch count as stored. Private messages are compared only with private ones.
 *
 * A copy is remembered in `wechat_copies` (its source and source_ref, or its id when it has none; the message it was
 * a copy of; for a window read, its chat name; no text): the same copy sent again is still a copy, even after the user
 * deleted the message it matched; a stored or earlier message stands for at most one copy from each path, so it cannot
 * absorb a later reply that happens to read the same; and a chat name the window showed stays a window chat.
 */
export function weChatCopies(hub: HubDB, batch: readonly Candidate[], shown: ReadonlySet<string> = new Set()): Set<string> {
  const copies = new Set<string>(), known = new Set<string>();
  const registered = hub.db.prepare<[string, string], { n: number }>("SELECT 1 n FROM wechat_copies WHERE source=? AND source_ref=?");
  // A copy sent again keeps its place, blank, so the messages around it do not look adjacent.
  const usable = batch.filter(record => {
    if (!isWeChatSource(record.source)) return false;
    if (registered.get(record.source, copyRef(record))) { copies.add(record.id); known.add(record.id); }
    return !!record.context?.chat && meFlag(record) !== null && !!chatBodyKey(record.body) && Number.isFinite(at(record));
  });
  if (usable.every(record => known.has(record.id))) return copies;
  // Window reads arrive every few seconds and rarely have a forward nearby; build aliases only when one does.
  let aliases: ChatAliases | undefined;
  const chatOf = (record: Candidate) => chatKey((aliases ??= chatAliases(hub)).name(chatApp(record), record.context!.chat!));
  const groups = new Map<string, Candidate[]>();
  for (const record of usable) {
    const key = [isForwardImport(record) ? "forward" : "window", record.source, chatApp(record), chatKey(record.context!.chat!),
      secret(record)].join("\u0000");
    const group = groups.get(key);
    if (group) group.push(record); else groups.set(key, [record]);
  }
  const reads = usable.filter(record => !isForwardImport(record) && !known.has(record.id));
  const claimed = hub.db.prepare<[string, string, number], { n: number }>(
    "SELECT 1 n FROM wechat_copies WHERE record_id=? AND source=? AND forward=?");
  const claim = hub.db.prepare<[string, string, string, number, string | null, string | null, string]>(
    "INSERT OR IGNORE INTO wechat_copies(source,source_ref,record_id,forward,app,chat,created_at) VALUES(?,?,?,?,?,?,?)");
  const now = new Date().toISOString();
  const kept: Candidate[] = [];
  for (const group of groups.values()) {
    const first = group[0]!, forward = isForwardImport(first), path = forward ? 1 : 0;
    // Another device's export is an exact copy; a window read may be misread or show another name.
    const other = (record: Candidate) => secret(record) === secret(first) &&
      (forward ? !(isForwardImport(record) && record.source === first.source) : isForwardImport(record));
    if (forward) {
      const fresh = group.filter(record => !known.has(record.id));
      const found = fresh.length ? linkTarget(hub, aliases ??= chatAliases(hub), fresh, reads, shown) : null;
      if (found) { linkExport(hub, chatApp(first), first.context!.chat!, found); aliases = undefined; }
    }
    for (const part of stretches(byTime(group), at)) {
      const from = at(part[0]!) - hour, to = at(part.at(-1)!) + hour;
      const stored = storedCandidates(hub, from, to, !forward);
      if (!forward && stored.length) {
        // Exports saved earlier under a guessed name may turn out to be this chat.
        const exports = new Map<string, Candidate[]>();
        for (const record of stored) {
          const key = exportName(chatApp(record), record.context!.chat!);
          exports.set(key, [...exports.get(key) ?? [], record]);
        }
        for (const records of exports.values()) {
          const found = linkTarget(hub, aliases ??= chatAliases(hub), records, reads, shown);
          if (found) { linkExport(hub, chatApp(records[0]!), records[0]!.context!.chat!, found); aliases = undefined; }
        }
      }
      const nearby = stored.filter(other).concat(kept.filter(record => other(record) && at(record) >= from && at(record) <= to));
      const paired = new Set<number>();
      if (nearby.length && part.some(record => !known.has(record.id))) {
        const chat = chatOf(first), sameChat = nearby.filter(record => chatOf(record) === chat);
        const against = forward ? [sameChat.filter(isForwardImport), sameChat.filter(record => !isForwardImport(record))] : [sameChat];
        // A message already paired (in the first round, or a stored one another copy from this path took) keeps its
        // place, blank, so its neighbours do not look adjacent.
        const blank = (message: ChatMessage): ChatMessage => ({ ...message, key: "" });
        for (const others of against) {
          const incoming = part.map((record, i) => paired.has(i) || known.has(record.id) ? blank(messageOf(record)) : messageOf(record));
          const ordered = byTime(others);
          const storedMessages = ordered.map(record =>
            claimed.get(record.id, first.source, path) ? blank(messageOf(record)) : messageOf(record));
          for (const [i, j] of alignChat(incoming, storedMessages)) {
            const copy = part[i]!;
            paired.add(i);
            copies.add(copy.id);
            claim.run(copy.source, copyRef(copy), ordered[j]!.id, path,
              forward ? null : chatApp(copy), forward ? null : chatKey(copy.context!.chat!), now);
          }
        }
      }
      kept.push(...part.filter((record, i) => !paired.has(i) && !known.has(record.id)));
    }
  }
  return copies;
}

const maxMessages = 200;

/**
 * Which chat a forwarded export came from, judged by the messages the Hub already holds around the same time. A WeChat
 * export names no chat. Names appear only when the matched messages agree on who sent them. Without `includePrivate`,
 * neither the messages nor the chat names come from private records.
 */
export function matchWeChatChat(hub: HubDB, body: Record<string, unknown>, includePrivate: boolean) {
  const raw = body.messages;
  if (!Array.isArray(raw) || !raw.length || raw.length > maxMessages) throw new InputError(`messages 必须是 1–${maxMessages} 条消息`);
  const messages = raw.map(item => {
    const { sender, t, body: text } = (item ?? {}) as Record<string, unknown>;
    if (typeof sender !== "string" || !sender.trim() || sender.length > 512 || typeof t !== "number" || !Number.isFinite(t) ||
        typeof text !== "string" || text.length > 20_000) throw new InputError("messages 每条需要 sender、t 和 body");
    return { sender, message: chatMessage(t, null, sender, text) };
  }).filter(entry => entry.message.key).sort((a, b) => a.message.at - b.message.at);
  if (!messages.length) return { chat: null, speakers: {} };
  const aliases = chatAliases(hub, includePrivate ? "raw" : "public");
  type Fit = { names: Map<string, number>; records: Set<string>; seen: Map<string, Set<0 | 1>> };
  const fits = new Map<string, Fit>();
  for (const part of stretches(messages, entry => entry.message.at)) {
    const chats = new Map<string, { names: Map<string, number>; records: Candidate[] }>();
    for (const record of storedCandidates(hub, part[0]!.message.at - hour, part.at(-1)!.message.at + hour, false,
      includePrivate ? "" : `AND ${publicRecord}`)) {
      const name = aliases.name(chatApp(record), record.context!.chat!);
      const entry = chats.get(chatKey(name)) ?? { names: new Map<string, number>(), records: [] };
      entry.names.set(name, (entry.names.get(name) ?? 0) + 1);
      entry.records.push(record);
      chats.set(chatKey(name), entry);
    }
    for (const [key, entry] of chats) {
      const pairs = alignChat(part.map(m => m.message), entry.records.map(messageOf), true);
      // A few messages relayed from a busy group cover little of it and do not name the chat.
      if (!pairs.length || coverage(pairs) < linkCoverage) continue;
      const fit = fits.get(key) ?? { names: new Map<string, number>(), records: new Set<string>(), seen: new Map<string, Set<0 | 1>>() };
      for (const [, j] of pairs) fit.records.add(entry.records[j]!.id);
      for (const [name, count] of entry.names) fit.names.set(name, (fit.names.get(name) ?? 0) + count);
      for (const [i, j] of pairs) {
        const sender = part[i]!.sender;
        fit.seen.set(sender, (fit.seen.get(sender) ?? new Set<0 | 1>()).add(meFlag(entry.records[j]!)!));
      }
      fits.set(key, fit);
    }
  }
  const ranked = [...fits.values()].map(fit => ({ ...fit, pairs: fit.records.size }))
    .filter(fit => fit.pairs >= Math.min(2, messages.length)).sort((a, b) => b.pairs - a.pairs);
  const best = ranked[0];
  if (!best || ranked[1]?.pairs === best.pairs) return { chat: null, speakers: {} };
  const speakers: Record<string, "me" | "other"> = {};
  for (const [sender, flags] of best.seen) if (flags.size === 1) speakers[sender] = flags.has(1) ? "me" : "other";
  const chat = [...best.names].sort((a, b) => b[1] - a[1])[0]![0];
  return { chat, speakers };
}
