import { chatBodyKey, chatKey } from "./chat.ts";
import { ANDROID_WECHAT_SOURCE, MAC_WECHAT_SOURCE, WECHAT_ANDROID_APP, WECHAT_DESKTOP_APP, WINDOWS_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import type { HubDB } from "./db.ts";
import { WECHAT_SOURCES, sourceList } from "./record-sources.ts";
import { eligibleDistillRoot } from "./distill/segment-exclusion.ts";
import { publicRecord } from "./record-catalog.ts";

/**
 * 微信对话靠截图识字读聊天名，同一个聊天常被读错一两个字（“童小禾”读成“重小禾”），旧记录里就有好几种写法。
 * 同一条消息（是不是自己发的、规整后的内容、上方的时间分隔都相同）在两个只差一两个字的名字下都出现过，
 * 就认定是同一个聊天，优先用选中行核对过的写法，其次用记录最多的写法。规则和采集端 ChatNameResolver 一致；记录本身不改。
 * Mac 直接从微信读到的名字是准的：两个都直接读到过就是两个聊天，合并时也优先用它。
 */
export class ChatAliases {
  constructor(private readonly canonical: ReadonlyMap<string, string>, private readonly groups: readonly string[][],
    private readonly windowed: ReadonlySet<string> = new Set()) {}

  /** 这个聊天名该显示、分组时用的写法；没有别的写法时原样返回。 */
  name(app: string, chat: string): string {
    return this.canonical.get(node(app, chat)) ?? chat;
  }

  /** 微信窗口里出现过这个名字；只在转发导入里出现的名字是导入时猜的。 */
  windowChat(app: string, chat: string): boolean {
    return this.windowed.has(node(app, chat));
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

type Row = { app: string | null; chat: string; me: number | null; shown: string | null; selected?: number; exact?: number; forward?: number | null; public_name?: number; body: string };

/** 记录按新增逐条加进来；聚类每次从内存里的计数重算，不再读库。 */
class AliasIndex {
  private readonly spellings = new Map<string, Map<string, number>>();
  private readonly publicSpellings = new Map<string, Set<string>>();
  private readonly selectedCounts = new Map<string, number>();
  private readonly exact = new Set<string>();
  private readonly windowed = new Set<string>();
  private readonly messages = new Map<string, Set<string>>();

  add(row: Row) {
    const app = aliasApp(row.app ?? MAC_WECHAT_SOURCE), id = node(app, row.chat);
    const counts = this.spellings.get(id) ?? new Map<string, number>();
    counts.set(row.chat, (counts.get(row.chat) ?? 0) + 1);
    this.spellings.set(id, counts);
    if (row.public_name) {
      const spellings = this.publicSpellings.get(id) ?? new Set<string>();
      spellings.add(row.chat);
      this.publicSpellings.set(id, spellings);
    }
    if (row.selected) this.selectedCounts.set(id, (this.selectedCounts.get(id) ?? 0) + 1);
    if (row.exact) this.exact.add(id);
    if (!row.forward) this.windowed.add(id);
    // 没有时间分隔的消息不能当作“同一条”的证据：不同聊天里的同一句话太容易撞上。
    const text = chatBodyKey(row.body);
    if (!text || !row.shown) return;
    const content = [app, row.me ?? "", text, row.shown ?? ""].join("\u0000");
    const owners = this.messages.get(content) ?? new Set<string>();
    owners.add(id);
    this.messages.set(content, owners);
  }

  aliases(links: readonly { from: string; to: string; target: string }[] = [], publicNamesPreferred = false): ChatAliases {
    // Links may name a chat whose window reads are still arriving in the same batch; copies keep the index unchanged.
    const spellings = new Map(this.spellings), windowed = new Set(this.windowed), { messages } = this;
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
    // 转发导入的名字是猜的，内容对上了窗口里的某个聊天就并进去（hub/src/wechat-match.ts 记下的对应）。
    const publicLinkTargets = new Map<string, string>();
    for (const { from, to, target } of links) {
      // Either side may have no stored record yet: the first export under a name, or a window read in the same batch.
      // The export name stays searchable, and the target is a window chat even when all its reads were copies.
      if (!spellings.has(from)) spellings.set(from, new Map([[from.slice(from.indexOf("\u0000") + 1), 0]]));
      if (!spellings.has(to)) spellings.set(to, new Map([[target, 0]]));
      publicLinkTargets.set(to, target);
      windowed.add(to);
      const ra = find(to), rb = find(from);
      if (ra !== rb) parent.set(rb, ra);
    }
    const clusters = new Map<string, string[]>();
    for (const id of spellings.keys()) {
      const root = find(id);
      clusters.set(root, [...clusters.get(root) ?? [], id]);
    }
    const total = (id: string) => [...spellings.get(id)!.values()].reduce((n, v) => n + v, 0);
    const canonical = new Map<string, string>(), groups: string[][] = [];
    for (const ids of clusters.values()) {
      if (ids.length < 2) continue;
      const publicIDs = publicNamesPreferred ? ids.filter(id => this.publicSpellings.has(id) || publicLinkTargets.has(id)) : [];
      const choices = publicIDs.length ? publicIDs : [...ids];
      const winner = choices.find(id => this.exact.has(id)) ?? choices.sort((a, b) =>
        Number(windowed.has(b)) - Number(windowed.has(a)) ||
        (this.selectedCounts.get(b) ?? 0) - (this.selectedCounts.get(a) ?? 0) || total(b) - total(a) || a.localeCompare(b))[0]!;
      const main = [...spellings.get(winner)!.entries()].filter(([name]) => !publicIDs.length ||
        this.publicSpellings.get(winner)?.has(name) || publicLinkTargets.get(winner) === name)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? publicLinkTargets.get(winner)!;
      for (const id of ids) canonical.set(id, main);
      groups.push(ids.flatMap(id => [...spellings.get(id)!.keys()]));
    }
    return new ChatAliases(canonical, groups, windowed);
  }
}

export function buildChatAliases(rows: Iterable<Row>): ChatAliases {
  const index = new AliasIndex();
  for (const row of rows) index.add(row);
  return index.aliases();
}

const chatRecord = (prefix = "", sources: Iterable<string> = WECHAT_SOURCES) =>
  `${prefix}source IN (${sourceList(sources)}) AND json_type(${prefix}context,'$.chat')='text'`;
/**
 * Everything the alias scan reads from a chat message. Building the aliases after a restart reads these from one
 * index instead of every record page: about 1 s down to 0.1 s on a year of synthetic history with 110k messages.
 */
const aliasRowFields = [
  "json_extract(context,'$.app')", "json_extract(context,'$.chat')", "json_extract(context,'$.extra.from_me')",
  "json_extract(context,'$.extra.shown_time')", "json_extract(context,'$.extra.chat_name_source')",
  "json_extract(capture,'$.method')", "json_extract(context,'$.extra.import')", "body", "id", "sensitivity",
];
export const chatAliasRowIndex = "records_chat_alias_rows";
/**
 * `publicRecord` for a chat message, which is never a correction itself. Without corrections its root is itself and
 * no newer version exists, so its own flag decides and the record page is not read; otherwise the full check runs.
 */
export const publicChatRecord = `CASE WHEN NOT EXISTS (SELECT 1 FROM records c INDEXED BY records_corrects WHERE c.corrects=r.id)
  THEN r.sensitivity<>'private' ELSE ${publicRecord} END`;
type AliasStamp = { changed: string; reset: string; privacy?: string };
type IndexedChat = Row & { rowid: number; id: string };
type CachedAliases = AliasStamp & { last: number; id: string; index: AliasIndex; aliases: ChatAliases; hidden: Set<string> | null; hiddenLast: number };
type AliasScope = "raw" | "distill" | "public";
const caches: Record<AliasScope, WeakMap<HubDB, CachedAliases>> = { raw: new WeakMap(), distill: new WeakMap(), public: new WeakMap() };
const scopeFilter: Record<AliasScope, string> = { raw: "", distill: ` AND ${eligibleDistillRoot}`, public: ` AND ${publicChatRecord}` };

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
    CREATE TABLE IF NOT EXISTS wechat_chat_links(app TEXT NOT NULL, chat TEXT NOT NULL, target TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY(app,chat));
    CREATE TABLE IF NOT EXISTS wechat_chat_link_rejects(app TEXT NOT NULL, chat TEXT NOT NULL, target TEXT NOT NULL,
      created_at TEXT NOT NULL, PRIMARY KEY(app,chat,target));
    CREATE TABLE IF NOT EXISTS wechat_chat_link_runs(name TEXT PRIMARY KEY, at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS wechat_copies(source TEXT NOT NULL, source_ref TEXT NOT NULL, record_id TEXT NOT NULL,
      forward INTEGER NOT NULL, app TEXT, chat TEXT, created_at TEXT NOT NULL, PRIMARY KEY(source,source_ref));
    CREATE INDEX IF NOT EXISTS records_chat_alias_source ON records(source) WHERE ${chatRecord("", [MAC_WECHAT_SOURCE, WINDOWS_WECHAT_SOURCE])};
    CREATE INDEX IF NOT EXISTS ${chatAliasRowIndex} ON records(source,${aliasRowFields.join(",")}) WHERE ${chatRecord()};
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
    -- A replacement correction can reuse the deleted one's rowid, which the privacy stamp would not notice.
    CREATE TRIGGER IF NOT EXISTS chat_alias_correction_delete AFTER DELETE ON records
      WHEN OLD.source='manual.correction' BEGIN
      UPDATE chat_alias_state SET reset=hex(randomblob(16)) WHERE k=1;
    END;
  `);
  // Copies saved before the window's chat name was kept.
  const columns = new Set(sql.prepare<[], { name: string }>("PRAGMA table_info(wechat_copies)").all().map(column => column.name));
  for (const column of ["app", "chat"]) if (!columns.has(column)) sql.exec(`ALTER TABLE wechat_copies ADD COLUMN ${column} TEXT`);
  sql.exec(`
    CREATE INDEX IF NOT EXISTS wechat_copies_record ON wechat_copies(record_id,source,forward);
    CREATE INDEX IF NOT EXISTS wechat_copies_window ON wechat_copies(app,chat) WHERE forward=0;
  `);
}

/**
 * An unchanged stamp avoids counting historical chats. A delete invalidates aliases even when SQLite reuses the rowid.
 * The public scope leaves out private records. The public and distill scopes leave out links from or into a chat that
 * has any, so a private chat's name does not show up as another chat's spelling.
 */
export function chatAliases(hub: HubDB, scope: AliasScope = "raw"): ChatAliases {
  const sql = hub.db;
  const cache = caches[scope];
  const hasState = !!sql.prepare("SELECT 1 FROM sqlite_master WHERE name='chat_alias_state' AND type='table'").get();
  const marker = hasState && sql.prepare<[], AliasStamp>("SELECT changed,reset FROM chat_alias_state WHERE k=1");
  // A correction can make a record private without touching its row, so these scopes also watch corrections.
  const guarded = scope !== "raw";
  const privacy = () => guarded ? sql.prepare<[], { v: string }>(
    "SELECT COUNT(*)||':'||IFNULL(MAX(rowid),0) v FROM records WHERE source='manual.correction'").get()!.v : undefined;
  const stamp = marker ? marker.get() : undefined;
  if (stamp) stamp.privacy = privacy();
  const cached = cache.get(hub);
  if (stamp && cached && cached.changed === stamp.changed && cached.reset === stamp.reset && cached.privacy === stamp.privacy) {
    return cached.aliases;
  }
  const incremental = stamp && cached && stamp.reset === cached.reset && stamp.privacy === cached.privacy &&
    (!cached.id || sql.prepare("SELECT 1 FROM records WHERE id=? AND rowid=?").get(cached.id, cached.last));
  const index = incremental ? cached!.index : new AliasIndex();
  let last = incremental ? cached!.last : 0, id = incremental ? cached!.id : "";
  cache.delete(hub);
  // SQLite would otherwise pick the (source, source_ref) index, which still reads each message's record page.
  const indexed = sql.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(chatAliasRowIndex)
    ? `INDEXED BY ${chatAliasRowIndex}` : "";
  const rows = sql.prepare<[number], IndexedChat>(`SELECT rowid,id,json_extract(context,'$.app') app,
    json_extract(context,'$.chat') chat,json_extract(context,'$.extra.from_me') me,json_extract(context,'$.extra.shown_time') shown,
    json_extract(context,'$.extra.chat_name_source')='selected_row' selected,json_extract(capture,'$.method')='ax' exact,
    json_extract(context,'$.extra.import')='forward' forward,body${scope === "distill" ? `, ${publicChatRecord} public_name` : ""}
    FROM records r ${indexed} WHERE ${chatRecord()} AND rowid>?${scopeFilter[scope]}`).iterate(last);
  for (const row of rows) {
    index.add(row);
    if (row.rowid > last) { last = row.rowid; id = row.id; }
  }
  const linked = !!sql.prepare("SELECT 1 FROM sqlite_master WHERE name='wechat_chat_links' AND type='table'").get();
  const allLinks = linked ? sql.prepare<[], { app: string; chat: string; target: string }>("SELECT app,chat,target FROM wechat_chat_links")
    .all().map(link => ({ from: node(link.app, link.chat), to: node(link.app, link.target), target: link.target })) : [];
  // Chats with a private record, needed only once there are links. Between resets only new chat rows can add one, and
  // they land above the newest chat row seen: deleting a chat row resets, deleting any other row cannot lower it.
  let hidden: Set<string> | null = null, hiddenLast = 0;
  if (guarded && allLinks.length) {
    const reuse = incremental && cached!.hidden ? cached! : null, after = reuse?.hiddenLast ?? 0;
    // Use the same covering index for the two privacy checks. MAX(rowid)
    // otherwise reads encrypted pages for every chat, including unrelated apps.
    hiddenLast = sql.prepare<[number], { v: number | null }>(`SELECT MAX(rowid) v FROM records r ${indexed} WHERE rowid>? AND ${chatRecord()}`)
      .get(after)!.v ?? after;
    hidden = new Set(reuse?.hidden);
    for (const row of sql.prepare<[number, number], { app: string | null; chat: string }>(`SELECT DISTINCT
      json_extract(context,'$.app') app,json_extract(context,'$.chat') chat FROM records r ${indexed}
      WHERE rowid>? AND rowid<=? AND ${chatRecord()} AND NOT ${publicChatRecord}`).all(after, hiddenLast)) {
      hidden.add(node(row.app ?? MAC_WECHAT_SOURCE, row.chat));
    }
  }
  const links = allLinks.filter(link => !hidden?.has(link.from) && !hidden?.has(link.to));
  const aliases = index.aliases(links, scope === "distill");
  // Can also run inside a live SQLite iterator, where beginning a nested transaction is disallowed.
  const after = marker ? marker.get() : undefined;
  if (stamp && after?.changed === stamp.changed && after.reset === stamp.reset && privacy() === stamp.privacy) {
    cache.set(hub, { ...stamp, last, id, index, aliases, hidden, hiddenLast });
  }
  return aliases;
}

/** Remembers that a name a forwarded export was saved under is the window chat its messages matched. */
export function linkForwardedChat(sql: HubDB["db"], app: string, chat: string, target: string) {
  sql.prepare("INSERT OR REPLACE INTO wechat_chat_links(app,chat,target,created_at) VALUES(?,?,?,?)")
    .run(aliasApp(app), chatKey(chat), target, new Date().toISOString());
  sql.prepare("UPDATE chat_alias_state SET changed=hex(randomblob(16)) WHERE k=1").run();
}
