import { chatBodyKey, chatKey } from "./chat.ts";
import { ANDROID_WECHAT_SOURCE, MAC_WECHAT_SOURCE, WECHAT_ANDROID_APP, WECHAT_DESKTOP_APP, WINDOWS_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import type { HubDB } from "./db.ts";
import { WECHAT_SOURCES, sourceList } from "./record-sources.ts";
import { eligibleDistillRoot } from "./distill/segment-exclusion.ts";

/**
 * 微信对话靠截图识字读聊天名，同一个聊天常被读错一两个字（“童小禾”读成“重小禾”），旧记录里就有好几种写法。
 * 同一条消息（是不是自己发的、规整后的内容、上方的时间分隔都相同）在两个只差一两个字的名字下都出现过，
 * 就认定是同一个聊天，优先用选中行核对过的写法，其次用记录最多的写法。规则和采集端 ChatNameResolver 一致；记录本身不改。
 * Mac 直接从微信读到的名字是准的：两个都直接读到过就是两个聊天，合并时也优先用它。
 */
export class ChatAliases {
  constructor(private readonly canonical: ReadonlyMap<string, string>, private readonly groups: readonly string[][]) {}

  /** 这个聊天名该显示、分组时用的写法；没有别的写法时原样返回。 */
  name(app: string, chat: string): string {
    return this.canonical.get(node(app, chat)) ?? chat;
  }

  /** 搜索词落在某个聊天名里时，换成同一聊天其他写法里对应的那几个字。 */
  variants(term: string): string[] {
    const found = new Set<string>();
    for (const spellings of this.groups) {
      for (const spelling of spellings) {
        const at = spelling.indexOf(term);
        if (at < 0) continue;
        const chars = Array.from(spelling), start = Array.from(spelling.slice(0, at)).length, size = Array.from(term).length;
        for (const other of spellings) {
          if (other === spelling) continue;
          const otherChars = Array.from(other);
          if (otherChars.length === chars.length) found.add(otherChars.slice(start, start + size).join(""));
          else if (term === spelling) found.add(other);
        }
      }
    }
    found.delete(term);
    return [...found].filter(Boolean).slice(0, 12);
  }
}

const aliasApp = (app: string) => app === WECHAT_ANDROID_APP ? WECHAT_DESKTOP_APP : app;
const node = (app: string, chat: string) => `${aliasApp(app)}\u0000${chatKey(chat)}`;

/** 两个名字（已去空白）只差一个字；6 个字以上允许差两个。单字名、只差数字的（“项目1群”“项目2群”）不算。 */
export function nearChatNames(a: string, b: string): boolean {
  const x = Array.from(a), y = Array.from(b);
  if (a === b) return true;
  if (Math.min(x.length, y.length) < 2 || a.replace(/\p{N}/gu, "") === b.replace(/\p{N}/gu, "")) return false;
  const limit = Math.max(x.length, y.length) >= 6 ? 2 : 1;
  if (Math.abs(x.length - y.length) > limit) return false;
  let prev = Array.from({ length: y.length + 1 }, (_, j) => j);
  for (let i = 1; i <= x.length; i++) {
    const cur = [i];
    for (let j = 1; j <= y.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (x[i - 1] === y[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[y.length]! <= limit;
}

type Row = { app: string | null; chat: string; me: number | null; shown: string | null; selected?: number; exact?: number; body: string };

/** 记录按新增逐条加进来；聚类每次从内存里的计数重算，不再读库。 */
class AliasIndex {
  private readonly spellings = new Map<string, Map<string, number>>();
  private readonly selectedCounts = new Map<string, number>();
  private readonly exact = new Set<string>();
  private readonly messages = new Map<string, Set<string>>();

  add(row: Row) {
    const app = aliasApp(row.app ?? MAC_WECHAT_SOURCE), id = node(app, row.chat);
    const counts = this.spellings.get(id) ?? new Map<string, number>();
    counts.set(row.chat, (counts.get(row.chat) ?? 0) + 1);
    this.spellings.set(id, counts);
    if (row.selected) this.selectedCounts.set(id, (this.selectedCounts.get(id) ?? 0) + 1);
    if (row.exact) this.exact.add(id);
    // 没有时间分隔的消息不能当作“同一条”的证据：不同聊天里的同一句话太容易撞上。
    const text = chatBodyKey(row.body);
    if (!text || !row.shown) return;
    const content = [app, row.me ?? "", text, row.shown ?? ""].join("\u0000");
    const owners = this.messages.get(content) ?? new Set<string>();
    owners.add(id);
    this.messages.set(content, owners);
  }

  aliases(): ChatAliases {
    const { spellings, messages } = this;
    const shared = new Map<string, { count: number; strong: boolean }>();
    for (const [content, owners] of messages) {
      if (owners.size < 2 || owners.size > 6) continue;
      const strong = Array.from(content.split("\u0000")[2]!).length >= 4, ids = [...owners].sort();
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        const pair = `${ids[i]}\u0001${ids[j]}`, seen = shared.get(pair) ?? { count: 0, strong: false };
        shared.set(pair, { count: seen.count + 1, strong: seen.strong || strong });
      }
    }
    const parent = new Map<string, string>(), exact = new Set(this.exact);
    const find = (id: string): string => {
      let root = id;
      while (parent.has(root)) root = parent.get(root)!;
      return root;
    };
    // 共有的消息多的先合并，结果不随记录先后变。
    for (const [pair, { count, strong }] of [...shared].sort((a, b) => b[1].count - a[1].count || (a[0] < b[0] ? -1 : 1))) {
      const [a, b] = pair.split("\u0001") as [string, string];
      const [appA, keyA] = a.split("\u0000") as [string, string], [appB, keyB] = b.split("\u0000") as [string, string];
      if (appA !== appB || !(strong || count >= 2) || !nearChatNames(keyA, keyB)) continue;
      const ra = find(a), rb = find(b);
      if (ra === rb || exact.has(ra) && exact.has(rb)) continue;
      parent.set(rb, ra);
      if (exact.has(rb)) exact.add(ra);
    }
    const clusters = new Map<string, string[]>();
    for (const id of spellings.keys()) {
      const root = find(id);
      clusters.set(root, [...clusters.get(root) ?? [], id]);
    }
    const total = (id: string) => [...spellings.get(id)!.values()].reduce((n, v) => n + v, 0);
    const display = (id: string) => [...spellings.get(id)!.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
    const canonical = new Map<string, string>(), groups: string[][] = [];
    for (const ids of clusters.values()) {
      if (ids.length < 2) continue;
      const main = display(ids.find(id => this.exact.has(id)) ?? [...ids].sort((a, b) => (this.selectedCounts.get(b) ?? 0) - (this.selectedCounts.get(a) ?? 0) || total(b) - total(a) || a.localeCompare(b))[0]!);
      for (const id of ids) canonical.set(id, main);
      groups.push(ids.flatMap(id => [...spellings.get(id)!.keys()]));
    }
    return new ChatAliases(canonical, groups);
  }
}

export function buildChatAliases(rows: Iterable<Row>): ChatAliases {
  const index = new AliasIndex();
  for (const row of rows) index.add(row);
  return index.aliases();
}

const chatRecord = (prefix = "", sources: Iterable<string> = WECHAT_SOURCES) =>
  `${prefix}source IN (${sourceList(sources)}) AND json_type(${prefix}context,'$.chat')='text'`;
type AliasStamp = { changed: string; reset: string };
type IndexedChat = Row & { rowid: number; id: string };
type CachedAliases = AliasStamp & { last: number; id: string; index: AliasIndex; aliases: ChatAliases };
const caches = { raw: new WeakMap<HubDB, CachedAliases>(), distill: new WeakMap<HubDB, CachedAliases>() };

export function ensureChatAliasState(sql: HubDB["db"]) {
  const trigger = sql.prepare<[], { sql: string }>(
    "SELECT sql FROM sqlite_master WHERE type='trigger' AND name='chat_alias_insert'",
  ).get();
  // The old definitions never invalidate the cache for changes to imported chats.
  if (trigger && !trigger.sql.includes(`'${ANDROID_WECHAT_SOURCE}'`)) {
    sql.exec("DROP TRIGGER chat_alias_insert; DROP TRIGGER IF EXISTS chat_alias_delete; DROP TRIGGER IF EXISTS chat_alias_update");
  }
  sql.exec(`
    CREATE TABLE IF NOT EXISTS chat_alias_state(k INTEGER PRIMARY KEY, changed TEXT NOT NULL, reset TEXT NOT NULL);
    INSERT OR IGNORE INTO chat_alias_state VALUES(1,'','');
    CREATE INDEX IF NOT EXISTS records_chat_alias_source ON records(source) WHERE ${chatRecord("", [MAC_WECHAT_SOURCE, WINDOWS_WECHAT_SOURCE])};
    CREATE TRIGGER IF NOT EXISTS chat_alias_insert AFTER INSERT ON records WHEN ${chatRecord("new.")} BEGIN
      UPDATE chat_alias_state SET changed=hex(randomblob(16)) WHERE k=1;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_alias_delete AFTER DELETE ON records WHEN ${chatRecord("old.")} BEGIN
      UPDATE chat_alias_state SET reset=hex(randomblob(16)) WHERE k=1;
    END;
    CREATE TRIGGER IF NOT EXISTS chat_alias_update AFTER UPDATE OF id,source,context,body ON records
      WHEN (${chatRecord("old.")}) OR (${chatRecord("new.")}) BEGIN
      UPDATE chat_alias_state SET reset=hex(randomblob(16)) WHERE k=1;
    END;
  `);
}

/** An unchanged stamp avoids counting historical chats. A delete invalidates aliases even when SQLite reuses the rowid. */
export function chatAliases(hub: HubDB, scope: "raw" | "distill" = "raw"): ChatAliases {
  const sql = hub.db;
  const cache = caches[scope];
  const hasState = !!sql.prepare("SELECT 1 FROM sqlite_master WHERE name='chat_alias_state' AND type='table'").get();
  const marker = hasState && sql.prepare<[], AliasStamp>("SELECT changed,reset FROM chat_alias_state WHERE k=1");
  const stamp = marker ? marker.get() : undefined;
  const cached = cache.get(hub);
  if (stamp && cached && cached.changed === stamp.changed && cached.reset === stamp.reset) return cached.aliases;
  const incremental = stamp && cached && stamp.reset === cached.reset &&
    (!cached.id || sql.prepare("SELECT 1 FROM records WHERE id=? AND rowid=?").get(cached.id, cached.last));
  const index = incremental ? cached!.index : new AliasIndex();
  let last = incremental ? cached!.last : 0, id = incremental ? cached!.id : "";
  cache.delete(hub);
  const rows = sql.prepare<[number], IndexedChat>(`SELECT rowid,id,json_extract(context,'$.app') app,
    json_extract(context,'$.chat') chat,json_extract(context,'$.extra.from_me') me,json_extract(context,'$.extra.shown_time') shown,
    json_extract(context,'$.extra.chat_name_source')='selected_row' selected,json_extract(capture,'$.method')='ax' exact,body
    FROM records r WHERE ${chatRecord()} AND rowid>?${scope === "distill" ? ` AND ${eligibleDistillRoot}` : ""}`).iterate(last);
  for (const row of rows) {
    index.add(row);
    if (row.rowid > last) { last = row.rowid; id = row.id; }
  }
  const aliases = index.aliases();
  // Can also run inside a live SQLite iterator, where beginning a nested transaction is disallowed.
  const after = marker ? marker.get() : undefined;
  if (stamp && after?.changed === stamp.changed && after.reset === stamp.reset) {
    cache.set(hub, { ...stamp, last, id, index, aliases });
  }
  return aliases;
}
