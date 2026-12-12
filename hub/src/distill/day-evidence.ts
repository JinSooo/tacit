import { toLocalIso, type RecordV1 } from "../../../packages/record/index.ts";
import { parseTranscript } from "../conversations.ts";
import { recordChat } from "../chat.ts";
import { isAgentSessionRecord, AUDIO_SOURCES } from "../record-sources.ts";
import { redactString } from "../redact.ts";
import { materialBody } from "./material.ts";
import { excerpt } from "./prompts.ts";

export type DayRole = "user" | "assistant" | "other";
export interface DayEvidenceInput {
  key: string; role: DayRole; source: string; at: string; text: string;
  chat?: string; speaker?: string; secondary?: true;
}
export interface DayReference { id: string; at: string; source: string; title: string }
export interface DayEvidence extends DayEvidenceInput {
  reference: DayReference;
  position?: "first" | "last" | "within_batch";
  isSession?: true;
  audioTimed?: true;
}
export type UnnumberedEvidence = Omit<DayEvidence, "key">;
type Spoken = Pick<UnnumberedEvidence, "at" | "role" | "text" | "position" | "chat" | "speaker" | "audioTimed">;
type DayRecord = Pick<RecordV1, "source" | "title" | "t_start" | "t_end" | "context">;

/** 不把过长的标签截成另一个名字。正文和引用预算沿用原来的规则。 */
export function dayDisplayName(value: unknown, maxChars = 80): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = redactString(value).text.trim();
  return name && !/[\r\n\u2028\u2029]/u.test(name) && Array.from(name).length <= maxChars ? name : undefined;
}

// T3 等客户端把引用的事项、文件、图片写成带内部编号的标记，展示和给模型的依据只留名字。标记可能被长度上限截在半路。
const REFERENCE = /\[(Thread|File|Image): ((?:(?!\[(?:Thread|File|Image): )[^\n])*?)(; ?ref=(?:thread|file|image)_[^\]\n]*\]|; ?(?:r|re|ref|ref=[^\]\n]*)?$)([ \t]*)/g;
const CUT_REFERENCE = /\[(Thread|File|Image): ([^\]\n]*?)…?$/;
// 同一条消息末尾还附着引用清单和附件路径，只有编号和路径。
const ATTACHED = /\s(?:<t3_context version="[^"\n]*">\s*(?:<[\s\S]*?(?:<\/t3_context>|$)|$)|\[Attached (?:image|file) "[^\n]*)/g;
const referenceName = (kind: string, name: string, cut: boolean) => kind === "Image" ? "" : name + (cut ? "…" : "");
export function showReferences(text: string): string {
  return text.replace(ATTACHED, "").replace(REFERENCE, (_all, kind: string, name: string, tail: string, space: string) =>
    referenceName(kind, name, !tail.endsWith("]")) + (kind === "Image" ? "" : space)).trim();
}
/** 记录标题有长度上限，标记可能连分号之前就断了。 */
export function showTitleReferences(title: string): string {
  return showReferences(title).replace(CUT_REFERENCE, (_all, kind: string, name: string) => referenceName(kind, name, true)).trim();
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const sessionMessages = (body: string) => [...body.matchAll(/(?:^|\n\n)\[(我|AI)\] ([\s\S]*?)(?=\n\n\[(?:我|AI)\] |$)/g)];
/** 一条会话消息清掉包装后还剩的内容；整条是工具自动发的就为空。 */
function messageText(record: Pick<RecordV1, "source" | "body" | "context">, role: string, value: string) {
  const prefix = `[${role}] `, text = materialBody({ ...record, body: prefix + value });
  return text.startsWith(prefix) ? showReferences(text.slice(prefix.length)) : "";
}

/**
 * AI 会话记录标题是“工具 · 项目 · 首条输入”，最后一截是采集时从原文开头截的。对照原文返回草稿该用的那一截：
 * 存量记录的首条可能是工具自动发的话，换成后面第一条亲自输入；开头带引用标记等包装时从原文重取；
 * 只是截短了就补“…”。原标题可以照用，或和原文对不上时返回空。
 */
export function sessionOpening(record: Pick<RecordV1, "source" | "title" | "body" | "context">): string | undefined {
  const parts = record.title.split(" · ");
  if (parts.length < 3) return;
  const topic = collapse(parts.slice(2).join(" · ")).replace(/…$/, "");
  for (const [i, message] of sessionMessages(record.body).filter(message => message[1] === "我").entries()) {
    const shown = collapse(messageText(record, "我", message[2]!));
    if (!shown) continue;
    if (!i && !collapse(message[2]!).startsWith(topic)) return;
    if (i || !shown.startsWith(topic)) return shown;
    return shown.length > topic.length ? `${topic}…` : undefined;
  }
}

function spoken(record: Pick<RecordV1, "source" | "body" | "context">, original: DayRecord, end: number): Spoken[] | null {
  const at = original.t_start;
  if (isAgentSessionRecord(record.source, record.context)) {
    const finish = original.t_end ?? at;
    const messages = sessionMessages(record.body);

    if (Date.parse(finish) >= end) return [];
    return messages.map((message, i) => {
      // 清理包装前记下首末位置。被清理掉的消息不能把批次时间借给下一条。
      const text = messageText(record, message[1]!, message[2]!);
      const position = messages.length === 1 && at !== finish ? "within_batch"
        : i === 0 ? "first" : i === messages.length - 1 ? "last" : "within_batch";
      return { role: message[1] === "我" ? "user" : "assistant", text,
        at: position === "last" ? finish : at, position };
    });
  }
  const body = materialBody(record);
  const context = original.context;
  const chat = dayDisplayName(recordChat(original));
  if (record.source === "manual.correction") return [{ role: "user", text: body, at, chat }];
  // 补写常常只有一句标题，标题和正文都是用户自己写的。
  if (original.source === "manual.note") return [redactString(original.title).text, body].map(text => ({ role: "user" as const, text, at }));
  if (AUDIO_SOURCES.has(original.source)) return parseTranscript(body, at, original.source).map(line => ({
    role: line.label === "我" ? "user" : "other", text: line.text, at: toLocalIso(line.at_ms),
    ...(line.clock ? { audioTimed: true as const } : {}),
    speaker: (original.source === "android.audio" ? line.label === "我"
      : /^(?:我|对方\s*\d*|说话人\s*[A-Z0-9]+|未知说话人|其他人)$/iu.test(line.label))
      ? undefined : dayDisplayName(line.label),
  }));
  const fromMe = context?.extra?.from_me;
  if (context?.chat && (fromMe === 0 || fromMe === 1)) return [{
    role: fromMe === 1 ? "user" : "other", text: body, at, chat,
    speaker: fromMe === 0 ? dayDisplayName(context.extra?.sender) : undefined,
  }];
  return [];
}

/** 时间骨架即使有补写修正，也不提供正文。 */
export function readDayEvidence({ id, at, source, title }: DayReference, original: DayRecord, body: string | null,
  corrected: boolean, start: number, end: number): UnnumberedEvidence[] | null {
  if (body === null) return [];
  const reference = { id, at, source, title };
  const entries = spoken({ source: corrected ? "manual.correction" : original.source, body, context: original.context }, original, end);
  const isSession = isAgentSessionRecord(original.source, original.context);
  return entries?.flatMap(entry => {
    const at = Date.parse(entry.at), text = entry.text.trim();
    return at >= start && at < end && text
      ? [{ ...entry, source: original.source, text: excerpt(text, entry.role === "user" ? 600 : 350), reference, ...(isSession ? { isSession: true as const } : {}) }]
      : [];
  }) ?? null;
}

export function sampleDayEvidence(entries: UnnumberedEvidence[], limit: number): DayEvidence[] {
  const buckets = new Map<string, UnnumberedEvidence[]>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.role, entry.source]);
    const bucket = buckets.get(key) ?? [];
    bucket.push(entry);
    buckets.set(key, bucket);
  }
  // 每段先给不同角色各留一个来源，再把预算分给其他来源。
  const groups = [...buckets.values()], firstRole = new Map<DayRole, UnnumberedEvidence[]>();
  for (const group of groups) if (!firstRole.has(group[0]!.role)) firstRole.set(group[0]!.role, group);
  const preferred = [...firstRole.values()];
  const selected = [...preferred, ...groups.filter(group => !preferred.includes(group))].slice(0, limit);
  const counts = selected.map(() => 0);
  let remaining = Math.min(limit, selected.reduce((sum, group) => sum + group.length, 0));
  while (remaining > 0) for (const [i, group] of selected.entries()) {
    if (!remaining || counts[i]! >= group.length) continue;
    counts[i] = counts[i]! + 1;
    remaining--;
  }
  const sample = selected.flatMap((group, index) => {
    const ordered = [...group].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const count = counts[index]!;
    if (ordered.length <= count) return ordered;
    if (count === 1) return [ordered[Math.floor((ordered.length - 1) / 2)]!];
    return Array.from({ length: count }, (_, i) => ordered[Math.round(i * (ordered.length - 1) / (count - 1))]!);
  });
  return sample.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).map((entry, i) => ({ ...entry, key: `r${i + 1}` }));
}
