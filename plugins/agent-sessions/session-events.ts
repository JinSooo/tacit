import { cleanUserText } from "../../packages/record/session-text.ts";
import type { Message } from "./message-buffer.ts";

export type Json = { [key: string]: any };
export type Parsed = { recognized: boolean; message?: Message; turnComplete?: true;
  /** A message failed after the adapter excluded process/tool events. Null means the date itself was invalid. */
  unreadableAt?: number | null;
  inherited?: { sessionId: string; messageId: string } };
export const ignored: Parsed = { recognized: true };
export const unknown: Parsed = { recognized: false };
export const unreadable = (time: number): Parsed => ({ recognized: false, unreadableAt: Number.isFinite(time) ? time : null });
const ignoredRoles = new Set(["system", "developer", "tool"]);
const ignoredBlocks = new Set(["image", "input_image", "document", "tool_use", "tool_result", "thinking", "redacted_thinking", "reasoning", "server_tool_use", "web_search_tool_result", "refusal"]);
const textBlocks = new Set(["text", "input_text", "output_text"]);

export function parseMessage(event: Json, message: Json, hasSession: boolean, clean = cleanUserText): Parsed {
  const role = message.role ?? event.type;
  if (ignoredRoles.has(role)) return ignored;
  if (role !== "user" && role !== "assistant") return unknown;
  const time = typeof event.timestamp === "string" ? Date.parse(event.timestamp) : NaN;
  if (!hasSession) return unknown;
  const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
  if (!Array.isArray(content)) {
    // A turn can have no assistant text when a tool is running.
    const final = role === "user" || message.phase === "final_answer" || message.stop_reason === "end_turn";
    return final && Number.isFinite(time) ? unreadable(time) : unknown;
  }
  if (!Number.isFinite(time)) return content.some(block => textBlocks.has(block?.type)) ? unreadable(time) : unknown;
  let recognized = true, brokenText = false;
  const parts: string[] = [];
  for (const block of content) {
    if (ignoredBlocks.has(block?.type)) continue;
    if (!textBlocks.has(block?.type)) { recognized = false; continue; }
    if (typeof block.text !== "string") { recognized = false; brokenText = true; continue; }
    const text = role === "user" ? clean(block.text) : block.text.trim();
    if (text) parts.push(text);
  }
  if (!parts.length && brokenText) return unreadable(time);
  return { recognized, message: parts.length ? { time, role, text: parts.join("\n") } : undefined };
}
