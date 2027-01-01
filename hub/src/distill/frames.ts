import { chatApp, chatKey, recordChat } from "../chat.ts";
import type { ChatAliases } from "../chat-aliases.ts";
import type { RecordV1 } from "../../../packages/record/index.ts";
import { isAgentSessionRecord, AUDIO_SOURCES, SCREEN_SOURCES } from "../record-sources.ts";

export interface Frame { id: string; t_start_ms: number; t_end_ms: number; key: string; record_ids: string[]; chars: number; private: number; status: "new" | "assigned" | "ignored" | "candidate" | "candidate_expired" }

export const FRAME_GAP_MS = 10 * 60_000;
const maxDuration = 2 * 60 * 60_000;
/** aliases：同一微信聊天被识字读成的几种名字按一种分组。 */
export function frameKey(record: RecordV1, aliases?: ChatAliases): string {
  if (AUDIO_SOURCES.has(record.source)) return `audio:${record.source_ref ?? record.id}`;
  const c = record.context;
  // 仓库只是项目线索；并行会话即使工作目录相同，也不是同一件事。
  if (isAgentSessionRecord(record.source, record.context)) {
    const session = record.source_ref?.split("#")[0];
    return session ? `session:${record.source}:${session}` : `record:${record.id}`;
  }
  const chat = recordChat(record);
  if (chat) return `chat:${chatApp(record)}:${chatKey(aliases?.name(chatApp(record), chat) ?? chat)}`;
  if (c?.url) { try {
    const url = new URL(c.url);
    // Electron 内部 app://-/index.html 不是网页身份；同域网站的不同页面也必须分开。
    if (url.protocol === "https:" || url.protocol === "http:") return `url:${url.href}`;
  } catch { /* 无效 URL 按窗口分组。 */ } }
  if (SCREEN_SOURCES.has(record.source)) {
    const window = c?.window?.trim();
    if (window && !/^(?:wait|chatgpt|claude|codex|new chat|新对话|新建对话|无标题)$/i.test(window)) return `window:${c?.app ?? record.source}:${window}`;
    // 无法辨认会话的泛标题不强行合并；归属阶段仍能根据正文找回相关事项。
    if (c?.url || window) return `record:${record.id}`;
  }
  if (c?.repo) return `repo:${c.repo}`;
  return `app:${c?.app ?? record.source}`;
}

interface Group { key: string; records: RecordV1[]; start: number; end: number; last: number }
/** 不生成随机 ID，纯函数输出可直接用于边界测试。 */
export function sliceFrames(records: RecordV1[], cursor_ms: number, now = Date.now(), aliases?: ChatAliases): { frames: Omit<Frame,"id">[]; cursor_ms: number } {
  const sorted = records.filter(r => r.source !== "manual.correction" && r.source !== "manual.media").sort((a,b) => Date.parse(a.t_start)-Date.parse(b.t_start) || a.id.localeCompare(b.id));
  const groups: Group[] = [], current = new Map<string,Group>();
  const add = (r: RecordV1, key: string) => {
    const start = Date.parse(r.t_start), end = Math.max(start,Date.parse(r.t_end ?? r.t_start));
    let g = current.get(key);
    if (!g || start < g.start || start - g.last > FRAME_GAP_MS || end - g.start > maxDuration) {
      g = { key, records: [], start, end: Math.min(end,start+maxDuration), last: end };
      groups.push(g); current.set(key,g);
    }
    g.records.push(r); g.end = Math.min(Math.max(g.end,end),g.start+maxDuration); g.last = end;
  };
  for (const r of sorted) add(r,frameKey(r, aliases));
  const open = groups.filter(g => now - g.last < FRAME_GAP_MS);
  const next = Math.max(cursor_ms, open.length ? open.reduce((first, g) => Math.min(first, g.start), Infinity) - 1
    : sorted.length ? Date.parse(sorted[sorted.length - 1]!.t_start) : cursor_ms);
  return {
    frames: groups.filter(g => !open.includes(g)).sort((a,b) => a.start-b.start || a.key.localeCompare(b.key)).map(g => ({
      t_start_ms: g.start, t_end_ms: g.end, key: g.key,
      record_ids: g.records.sort((a,b) => Date.parse(a.t_start)-Date.parse(b.t_start) || a.id.localeCompare(b.id)).map(r => r.id),
      chars: g.records.reduce((n,r) => n+r.body.length,0), private: Number(g.records.some(r => r.sensitivity === "private")), status: "new",
    })), cursor_ms: next,
  };
}
