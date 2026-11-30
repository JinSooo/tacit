import { AGENT_SESSION_SOURCES } from "../record-sources.ts";
import { parseAndroidTranscript } from "../conversations.ts";

export function sessionDialogue(body: string) {
  const markers = [...body.matchAll(/(?:^|\n\n)\[(我|AI)\] /g)];
  return markers.map((m, i) => ({ role: m[1], text: body.slice(m.index + m[0].length, markers[i + 1]?.index ?? body.length).trim() }));
}

/** 只读取已有发言标记，null 表示没有可用的角色约定。 */
export function knownUserTexts(source: string, body: string): string[] | null {
  if (source === "android.notification") return [];
  if (source === "android.audio") return parseAndroidTranscript(body).filter(turn => turn.label === "我").map(turn => turn.text);
  if (!AGENT_SESSION_SOURCES.has(source)) return null;
  return sessionDialogue(body).filter(t => t.role === "我" && t.text).map(t => t.text);
}

export function withUserStatements<T extends { source: string; excerpt: string }>(record: T) {
  const user = knownUserTexts(record.source, record.excerpt);
  return { ...record, ...(user === null ? {} : { user_statements: user }) };
}

/** 必须逐字出现在所指记录中；有角色约定时还必须局限于一段用户发言。 */
export function groundedQuote(record: { source: string; body: string } | null | undefined, text: string): boolean {
  if (!record || !text.trim()) return false;
  const user = knownUserTexts(record.source, record.body);
  return (user ?? [record.body]).some(turn => turn.includes(text));
}
