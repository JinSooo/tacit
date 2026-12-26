import os from "node:os";
import path from "node:path";
import { cleanLegacyUserText } from "../../../packages/record/session-text.ts";
import { ignored, parseMessage, unknown, type Json, type Parsed } from "../session-events.ts";
import { walkJsonl, type SessionAdapter } from "./types.ts";

const codexMetadata = new Set(["event_msg", "turn_context", "compacted"]);
const codexItems = new Set(["reasoning", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output", "local_shell_call", "web_search_call", "image_generation_call", "compaction", "compaction_trigger", "item_completed", "ghost_snapshot", "encrypted_content"]);

function parseCodexEvent(event: Json | null, hasSession: boolean): Parsed {
  if (!event) return unknown;
  if (event.type === "session_meta") return typeof event.payload?.id === "string" && event.payload.id ? ignored : unknown;
  if (codexMetadata.has(event.type)) return ignored;
  if (event.type !== "response_item") return unknown;
  if (codexItems.has(event.payload?.type)) return ignored;
  if (event.payload?.type !== "message") return unknown;
  const message = event.payload;
  if (message.role === "assistant" && (message.phase === "commentary" || message.channel === "analysis"
    || (message.recipient && message.recipient !== "all"))) return ignored;
  const result = parseMessage(event, message, hasSession, cleanLegacyUserText);
  if (result.message?.role === "assistant" && message.phase === "final_answer") result.turnComplete = true;
  return result;
}

export const codex: SessionAdapter = {
  id: "codex",
  additionalMessageFields: new Set(["phase", "thread_source"]),
  skipFileHeader(event) {
    const source = event.payload?.thread_source;
    return event.type === "session_meta" && (source === "subagent" || source === "guardian_review");
  },
  *files({ codexDir }) {
    const root = codexDir ?? process.env.RA_CODEX_DIR ?? (process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
    yield* walkJsonl(path.join(root, "sessions"));
    for (const file of walkJsonl(path.join(root, "archived_sessions"))) yield { ...file, archived: true };
  },
  sessionId(event) { return event?.type === "session_meta" ? event.payload?.id : null; },
  cwd(event) { return event.type === "session_meta" ? event.payload?.cwd : null; },
  parse: parseCodexEvent,
};
