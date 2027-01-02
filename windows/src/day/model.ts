import { usableAppName } from "../../../packages/record/recorded-app-name";
import { isWeChatSource } from "../../../packages/record/desktop-sources";
import type { ExtensionSource, HistoryGroups, HistorySegment, RecordSearchFocus, RecordSummary, SourceApp } from "../backendTypes";
import { speakerDisplayName } from "../audioWords";
import { formatTime, type Lang } from "../i18n";
import { recordDisplayTitle, recordSourceApp, searchSourceName, sourceLabel } from "../sources";
import { audioSource } from "../search/askText";
import { unionRanges, type TimeRange } from "../timeRanges";

export type Conversation = HistoryGroups["conversations"][number];
type AppUsage = SourceApp & { records: number; seconds: number };

export interface Block {
  id: string;
  title: string;
  conversationTitle?: string;
  start: number;
  end: number;
  seconds: number;
  thread?: HistorySegment["thread"];
  records: RecordSummary[];
  apps: AppUsage[];
  privateCount: number;
}

export type ListItem = { id: string; blocks: Block[]; folded: boolean };
export type Selection = { kind: "segment"; id: string } | { kind: "record"; id: string; search?: RecordSearchFocus };

export const audio = (record: RecordSummary) => audioSource(record.source);
export const chatName = (record: RecordSummary) => isWeChatSource(record.source) ? record.context?.chat ?? undefined : undefined;
/** Who wrote a chat message, as the chat window names them. */
export function chatSpeaker({ context }: RecordSummary, lang: Lang): { name?: string; me: boolean } {
  if (String(context?.extra?.from_me) === "1") return { name: speakerDisplayName("我", lang), me: true };
  return { name: context?.extra?.sender ? String(context.extra.sender) : undefined, me: false };
}
export const isChat = (block: Block) => block.records.length > 1 && block.records.every(record => chatName(record) !== undefined);
export const clock = (ms: number, lang: Lang) => formatTime(new Date(ms).toISOString(), lang);
export function timeRange(start: number, end: number, lang: Lang) {
  const from = clock(start, lang), to = clock(end, lang);
  return from === to ? from : from + "–" + to;
}

export function recordRange(record: RecordSummary): TimeRange {
  const start = Date.parse(record.t_start), end = Date.parse(record.t_end ?? "");
  return [start, Number.isFinite(end) ? Math.max(start, end) : start];
}

export function activeSeconds(records: RecordSummary[]) {
  return unionRanges(records.map(recordRange), [-Infinity, Infinity]).reduce((total, [start, end]) => total + end - start, 0) / 1000;
}

export function chartSource(source: string, lang: Lang, extensions?: ExtensionSource[]) {
  switch (source) {
    case "manual.media": return lang === "zh" ? "导入资料" : "Imported media";
    case "mac.audio":
    case "windows.audio": return lang === "zh" ? "对话" : "Conversation";
    case "mac.screen":
    case "windows.screen": return lang === "zh" ? "屏幕" : "Screen";
    case "mac.app": return lang === "zh" ? "应用" : "App";
    case "mac.calendar": return lang === "zh" ? "日历" : "Calendar";
    case "mac.clipboard": return lang === "zh" ? "剪贴板" : "Clipboard";
    case "mac.file": return lang === "zh" ? "文件" : "File";
    case "mac.git": return "Git";
    default: return searchSourceName(source, lang, undefined, extensions);
  }
}

export const isSession = (source: string) => source.endsWith(".session") || source === "claude.desktop";

function sessionFolder({ context }: Pick<RecordSummary, "context">) {
  return (context?.repo ?? context?.cwd)?.split(/[\\/]/).filter(Boolean).at(-1);
}

/** An AI session told by its tool and folder: beside its words, the title would only repeat the first question. */
export function sessionOrigin(record: Pick<RecordSummary, "source" | "context">, lang: Lang) {
  if (!isSession(record.source)) return;
  return [sourceLabel(record, lang), sessionFolder(record)].filter(Boolean).join(lang === "zh" ? "，" : ", ");
}

/** A repeated first line gives way to the folder. The metadata already identifies the tool. */
export function sessionHeading(record: Pick<RecordSummary, "source" | "context">, lang: Lang, title: string, text?: string | null) {
  if (!title || !text || !isSession(record.source)) return;
  const [firstLine] = text.split(/[\r\n]/, 1);
  if (firstLine !== "[我] " + title && firstLine !== "[AI] " + title) return;
  return sessionFolder(record) || sourceLabel(record, lang);
}

export const isDesktopWindow = (source: string) => ["mac.screen", "windows.screen", "mac.app"].includes(source);

/** Stored in Chinese for a session without a project or without words of its user. */
const storedWords = new Map([["未知项目", "Unknown project"], ["AI 回复", "AI reply"]]);

/** A title the way people write it: no middle dots, and without the app where its name stands beside it. */
export function recordTitle(record: RecordSummary, lang: Lang, appShown = false) {
  const app = sourceLabel(recordSourceApp(record), lang);
  const raw = recordDisplayTitle(record, lang);
  if (audio(record)) return chartSource(record.source, lang);
  if (["android.notification", "android.usage"].includes(record.source)) return raw || app;
  const session = isSession(record.source);
  const [head, ...parts] = raw.split(" · ").map(part => part.trim()).filter(Boolean)
    .map(part => lang === "en" && session ? storedWords.get(part) ?? part : part);
  if (!parts.length) return head || app;
  const comma = lang === "zh" ? "，" : ", ", colon = lang === "zh" ? "：" : ": ";
  if (isDesktopWindow(record.source)) {
    const window = parts.filter(part => ![head, "无标题", "（无标题）"].includes(part)).join(comma);
    return window ? (appShown ? window : head + colon + window) : head;
  }
  if (isWeChatSource(record.source)) {
    if (parts.length === 1) return appShown ? parts[0] : app + colon + parts[0];
    const speaker = parts.slice(1).join(comma);
    return speaker === parts[0] ? speaker : parts[0] + colon + speaker;
  }
  if (appShown && parts.length > 1 && session) {
    return parts.slice(1).join(" · ");
  }
  return head + colon + parts.join(comma);
}

const listSeparator = (lang: Lang) => lang === "zh" ? "、" : ", ";
const andOthers = (lang: Lang) => lang === "zh" ? " 等" : " and others";
const topic = (record: RecordSummary, lang: Lang) => chatName(record)
  ?? (["manual.note", "manual.agent", "manual.media"].includes(record.source) ? recordTitle(record, lang, true) : undefined);

export function windowsIn(block: Block, lang: Lang, limit = 3) {
  const names = block.records.filter(record => !audio(record) && topic(record, lang) === undefined && record.title.trim())
    .map(record => recordTitle(record, lang, true));
  return [...new Set(names.filter(name => ![block.title, "无标题", "（无标题）"].includes(name)))].slice(0, limit).join(listSeparator(lang));
}

function appKey(app: SourceApp) {
  const id = usableAppName(app.app)?.toLowerCase();
  return id ?? JSON.stringify([app.source, usableAppName(app.name)?.toLowerCase()]);
}

function appUsage(records: RecordSummary[]): AppUsage[] {
  const groups = new Map<string, RecordSummary[]>();
  for (const record of records) {
    const key = appKey(recordSourceApp(record));
    const members = groups.get(key);
    if (members) members.push(record);
    else groups.set(key, [record]);
  }
  return [...groups.values()].map(members => ({
    ...recordSourceApp(members[0]), records: members.length, seconds: activeSeconds(members),
  })).sort((a, b) => b.seconds - a.seconds || b.records - a.records ||
    (a.app ?? a.source).localeCompare(b.app ?? b.source) || (a.name ?? "").localeCompare(b.name ?? ""));
}

export const newestFirst = (a: RecordSummary, b: RecordSummary) =>
  Date.parse(b.t_start) - Date.parse(a.t_start) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

export function conversationOwners(conversations: Conversation[]) {
  const owners = new Map<string, { index: number; conversation: Conversation }>();
  conversations.forEach((conversation, index) => {
    for (const id of conversation.record_ids) if (!owners.has(id)) owners.set(id, { index, conversation });
  });
  return owners;
}

/** Conversations describe the records in a segment. Membership and order come from the history segments. */
export function makeBlocks(records: RecordSummary[], groups: HistoryGroups, lang: Lang, visible?: Set<string>): Block[] {
  const index = new Map(records.map(record => [record.id, record]));
  const blocks: Block[] = [], covered = new Set<string>();
  const titled = conversationOwners(groups.conversations.filter(conversation => conversation.title != null));
  function add(id: string, members: RecordSummary[], group?: HistorySegment) {
    if (!members.length) return;
    members.sort(newestFirst);
    const projected = visible !== undefined && group?.record_ids.length !== members.length;
    const calculated = appUsage(members);
    const usage = new Map(calculated.map(app => [appKey(app), app]));
    const apps = !projected && group?.apps.length ? group.apps.map(app => {
      const match = usage.get(appKey(app)) ?? calculated.find(used => used.source === app.source && used.app === app.app);
      return { ...app, name: app.name || match?.name, records: app.records ?? match?.records ?? 0, seconds: app.seconds ?? match?.seconds ?? 0 };
    }) : calculated;
    const topics = [...new Set(members.flatMap(record => topic(record, lang) ?? []))];
    const title = group?.thread?.title || (topics.length
      ? topics.slice(0, 3).join(listSeparator(lang)) + (topics.length > 3 ? andOthers(lang) : "")
      : sourceLabel(apps[0], lang));
    const start = !projected && group?.start_ms != null ? group.start_ms : recordRange(members.at(-1)!)[0];
    const end = !projected && group?.end_ms != null ? group.end_ms : members.reduce((latest, record) => Math.max(latest, recordRange(record)[1]), start);
    const block: Block = { id, title, start, end, thread: group?.thread, apps, records: members,
      seconds: (!projected ? group?.active_seconds : undefined) ?? activeSeconds(members),
      privateCount: (!projected ? group?.private : undefined) ?? members.filter(record => record.sensitivity === "private").length };
    let first: ReturnType<typeof titled.get>;
    for (const record of members) {
      const owner = audio(record) ? titled.get(record.id) : undefined;
      if (owner && (!first || owner.index < first.index)) first = owner;
    }
    block.conversationTitle = first?.conversation.title ?? undefined;
    blocks.push(block);
  }
  const keep = (id: string) => visible?.has(id) ?? true;
  for (const segment of groups.segments) {
    const members = segment.record_ids.flatMap(id => {
      covered.add(id);
      const record = index.get(id);
      return record && keep(id) ? [record] : [];
    });
    add(segment.id, members, segment);
  }
  for (const record of records) if (!covered.has(record.id) && keep(record.id)) add("r:" + record.id, [record]);
  return blocks.sort((a, b) => b.start - a.start || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

export function foldBlocks(blocks: Block[]): ListItem[] {
  const items: ListItem[] = [];
  let run: Block[] = [];
  function flush() {
    if (run.length >= 3) items.push({ id: "minor:" + run[0].id, blocks: run, folded: true });
    else for (const block of run) items.push({ id: block.id, blocks: [block], folded: false });
    run = [];
  }
  for (const block of blocks) {
    if (!block.thread && block.records.length <= 2 && block.seconds < 120) run.push(block);
    else {
      flush();
      items.push({ id: block.id, blocks: [block], folded: false });
    }
  }
  flush();
  return items;
}

export function foldedApps(blocks: Block[], lang: Lang) {
  const apps = [...new Map(blocks.flatMap(block => block.apps).map(app => [appKey(app), app])).values()];
  return { icons: apps.slice(0, 3),
    label: apps.slice(0, 4).map(app => sourceLabel(app, lang)).join(listSeparator(lang)) + (apps.length > 4 ? andOthers(lang) : "") };
}

export interface RecordRun { records: RecordSummary[]; conversation?: Conversation }

export function foldRecords(records: RecordSummary[], owners: ReturnType<typeof conversationOwners>): RecordRun[] {
  const runs: RecordRun[] = [], placed = new Map<Conversation, RecordRun>();
  for (const record of records) {
    const conversation = audio(record) ? owners.get(record.id)?.conversation : undefined;
    if (conversation) {
      const existing = placed.get(conversation);
      if (existing) existing.records.push(record);
      else {
        const run = { records: [record], conversation };
        placed.set(conversation, run);
        runs.push(run);
      }
      continue;
    }
    const last = runs.at(-1), newer = last?.records.at(-1);
    if (last && !last.conversation && newer?.source === record.source && newer.title === record.title &&
        recordRange(newer)[0] - recordRange(record)[1] <= 300_000) last.records.push(record);
    else runs.push({ records: [record] });
  }
  return runs;
}
