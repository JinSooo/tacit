import os from "node:os";
import path from "node:path";
import { cleanLegacyUserText } from "../../../packages/record/session-text.ts";
import { ignored, parseMessage, unknown, type Json, type Parsed } from "../session-events.ts";
import { walkJsonl, type SessionAdapter } from "./types.ts";

const claudeMetadata = new Set(["system", "summary", "file-history-snapshot", "progress", "queue-operation", "attribution-snapshot", "custom-title", "agent-name", "last-prompt", "pr-link", "tag", "permission-mode"]);

const validId = (id: unknown): id is string => typeof id === "string" && !!id.trim() && id.length <= 512;
function messageId(event: Json, uuid: unknown) {
  if (!validId(uuid) || !validId(event.sessionId) || !validId(event.uuid)) return;
  const { role, id, stop_reason } = event.message ?? {};
  if (role !== event.type || id != null && !validId(id) || event.requestId != null && !validId(event.requestId) ||
    stop_reason != null && !validId(stop_reason)) return;
  return JSON.stringify([uuid, event.type, event.requestId, id, stop_reason]);
}

function parseClaudeEvent(event: Json | null, hasSession: boolean): Parsed {
  if (!event) return unknown;
  if (event.isSidechain === true || claudeMetadata.has(event.type)) return ignored;
  if (event.type !== "user" && event.type !== "assistant") return unknown;
  if (event.isSidechain || event.isMeta || event.isCompactSummary) return ignored;
  if (event.type === "user" && (event.promptSource === "system" || ["task_notification", "hook"].includes(event.turnOrigin) || /task-notification|hook/.test(event.origin?.kind ?? ""))) return ignored;
  // Claude Code 2.x writes the stop reason on every JSONL block of the API message, text blocks included.
  // A block written without it is kept: the rule only drops explicitly marked process talk.
  if (event.type === "assistant" && event.message?.stop_reason === "tool_use") return ignored;
  const result = parseMessage(event, event.message ?? {}, hasSession, cleanLegacyUserText);
  if (result.message?.role === "assistant" && event.message?.stop_reason === "end_turn") result.turnComplete = true;
  const parent = event.forkedFrom;
  if (result.message && result.recognized && validId(parent?.sessionId) && parent.sessionId !== event.sessionId) {
    const id = messageId(event, parent.messageUuid);
    if (id) result.inherited = { sessionId: parent.sessionId, messageId: id };
  }
  return result;
}

export const claudeCode: SessionAdapter = {
  id: "claude-code",
  checkpointKey: "claude",
  additionalRootFields: new Set(["uuid", "requestId", "forkedFrom"]),
  additionalMessageFields: new Set(["stop_reason"]),
  messageId: event => messageId(event, event.uuid),
  *files({ claudeDir }) {
    const root = path.join(claudeDir ?? process.env.RA_CLAUDE_DIR ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")), "projects");
    if (!root.split(path.sep).includes("subagents")) yield* walkJsonl(root, "subagents");
  },
  sessionId(event, file) { return event ? event.sessionId ?? path.basename(file.path, ".jsonl") : null; },
  cwd(event) { return event.cwd; },
  parse: parseClaudeEvent,
};
