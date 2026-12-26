import type { RecordContext } from "../../../packages/record/index.ts";
import { splitSession } from "../../../packages/record/session-dialogue.ts";
import { isAgentSessionRecord } from "../record-sources.ts";
import { parseAndroidTranscript } from "../conversations.ts";
import { approvalReview } from "./session-purpose.ts";

export function sessionDialogue(body: string, context?: RecordContext) {
  return approvalReview(body) ? [] : splitSession(body, context?.extra?.session_turn_ms).turns;
}

/** 只读取已有发言标记，null 表示没有可用的角色约定。 */
export function knownUserTexts(source: string, body: string, context?: RecordContext): string[] | null {
  if (source === "android.notification") return [];
  if (source === "android.audio") return parseAndroidTranscript(body).filter(turn => turn.label === "我").map(turn => turn.text);
  if (!isAgentSessionRecord(source, context)) return null;
  return sessionDialogue(body, context).filter(t => t.role === "我" && t.text).map(t => t.text);
}

export function withUserStatements<T extends { source: string; excerpt: string; context?: RecordContext }>({ context, ...record }: T) {
  const user = knownUserTexts(record.source, record.excerpt, context);
  return { ...record, ...(user === null ? {} : { user_statements: user }) };
}

/** 必须逐字出现在所指记录中；有角色约定时还必须局限于一段用户发言。 */
export function groundedQuote(record: { source: string; body: string; context?: RecordContext } | null | undefined, text: string): boolean {
  if (!record || !text.trim()) return false;
  const user = knownUserTexts(record.source, record.body, record.context);
  return (user ?? [record.body]).some(turn => turn.includes(text));
}
