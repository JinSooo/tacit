import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { claudeCode } from "./claude-code.ts";
import { opencode } from "./opencode.ts";
import { appendText, desktopData, messageTime, sqliteSnapshot, type Rows } from "./desktop.ts";
import { directoriesIn, type DatabaseSessionAdapter, type SessionAdapter } from "./types.ts";
import { ignored, type Json, type Parsed } from "../session-events.ts";

function root(dir?: string) {
  return dir ?? process.env.RA_QWENWORK_DIR ?? ((process.platform === "darwin" || process.platform === "win32")
    ? process.env.QWENWORK_HOME || path.join(os.homedir(), ".qwenworkcn") : undefined);
}

function desktopStore(dir?: string) {
  const desktop = desktopData(dir ?? process.env.RA_QWENWORK_DIR, "QwenWorkCN");
  if (!desktop) return;
  const file = path.join(desktop, "data", "agents.db");
  if (fs.existsSync(file)) return file;
}

function visibleText(message: Json) {
  const meta = message.metadata ?? {};
  if (meta.channelId || meta.sender || meta.source === "channel" || meta.isSystem || meta.isHidden
    || meta.forkFeedbackSourceMessageId || meta.forkSourceDivider || !Array.isArray(message.parts)) return;
  const answer = message.role === "assistant";
  if (answer && (meta.turnTerminal === false || (meta.status && meta.status !== "completed"))) return;
  const text: string[] = [];
  for (const part of message.parts) {
    if (answer && typeof part?.type === "string" && part.type.startsWith("tool-")) text.length = 0;
    else if (part?.type === "text" && !part.attachmentRef && !part.synthetic && typeof part.text === "string") text.push(part.text);
  }
  return text.join("\n");
}

const readDesktop: DatabaseSessionAdapter["readDatabase"] = ({ path: file }, previous, floor, rescan, observeHistory) =>
  sqliteSnapshot(file, previous, rescan, db => {
    const rows: Rows = [];
    const chats = db.query<{ id: string; session_id: string | null; cwd: string | null; messages: string }, []>(`
      SELECT s.id, s.session_id, coalesce(nullif(c.worktree_path,''), p.path) AS cwd, s.messages
      FROM sub_chats s JOIN chats c ON s.chat_id = c.id LEFT JOIN projects p ON p.id = c.project_id
      WHERE c.deleted_at IS NULL ORDER BY s.id`);
    // searchable_text also contains tool input, output and attachment paths.
    const messages = db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get()
      ? db.query<{ role: string; parts: string; metadata: string; created_at: number }, [string]>(
        "SELECT role, parts, metadata, created_at FROM messages WHERE sub_chat_id = ? ORDER BY sequence") : null;
    let hasChats = false, readable = false;
    for (const chat of chats.iterate()) {
      const id = chat.session_id || chat.id;
      if (!id) continue;
      hasChats = true;
      let found = false, direct = false;
      const add = (message: Json) => {
        if (message.role !== "user" && message.role !== "assistant") return;
        const text = visibleText(message), time = messageTime(message.createdAt);
        if (message.role === "user") direct = !!text?.trim() && !!time;
        if (!direct || !time || !text) return;
        readable = true;
        const index = rows.length;
        appendText(rows, id, chat.cwd, message.role, time, text, 0, message.role === "assistant");
        const row = rows[index];
        if (!row) return;
        observeHistory?.(id, row.result);
        if (time < floor) rows.pop();
      };
      if (messages) for (const m of messages.iterate(chat.id)) {
        found = true;
        add({ role: m.role, parts: JSON.parse(m.parts), metadata: JSON.parse(m.metadata || "{}"), createdAt: m.created_at });
      }
      if (!found && chat.messages) {
        const legacy = JSON.parse(chat.messages);
        if (!Array.isArray(legacy)) return "format-changed";
        for (const m of legacy) if (m) add(m);
      }
    }
    return { rows, visibility: readable ? undefined : hasChats ? "no_transcript" : "empty" };
  });

function withoutContext(result: Parsed): Parsed {
  if (result.message?.role !== "user") return result;
  // QwenWork injects the workspace, runtime and lazy-loaded tools before the prompt.
  // Never strip tags quoted in the middle of a user's question.
  let text = result.message.text.trimStart();
  const prefix = /^<(workspace_context|runtime_environment|system-reminder|system_reminder|skills_directory|host_context_checkpoint)\b[^>]*>[\s\S]*?<\/\1>\s*/;
  while (prefix.test(text)) text = text.replace(prefix, "");
  if (/^<unattended_task\b/.test(text)) return ignored;
  text = text.replace(/^Available MCP servers:\r?\n[\s\S]*?\r?\n\r?\nAvailable tools:\r?\n[^\r\n]*\s*/, "");
  return text ? { ...result, message: { ...result.message, text } } : ignored;
}

// Prefer the desktop's visible conversations. Engine traces can have different
// times, injected context or deleted chats, so never merge the two copies.
export const qwenWork: SessionAdapter & DatabaseSessionAdapter = {
  id: "qwenwork",
  additionalMessageFields: claudeCode.additionalMessageFields,
  sessionId: claudeCode.sessionId,
  cwd: claudeCode.cwd,
  *files({ qwenworkDir }) {
    if (desktopStore(qwenworkDir)) return;
    const dir = root(qwenworkDir);
    if (dir) yield* claudeCode.files({ claudeDir: dir });
  },
  parse(event, hasSession) { return withoutContext(claudeCode.parse(event, hasSession)); },
  *databases({ qwenworkDir }) {
    const desktop = desktopStore(qwenworkDir);
    if (desktop) { yield { path: desktop }; return; }
    const dir = root(qwenworkDir);
    if (!dir) return;
    for (const runtime of directoriesIn(path.join(dir, ".harness"))) {
      yield { path: path.join(runtime, "qwenwork", "qwenwork.db") };
    }
  },
  readDatabase(file, previous, floor, rescan, observeHistory) {
    if (path.basename(file.path) === "agents.db") return readDesktop(file, previous, floor, rescan, observeHistory);
    const scan = opencode.readDatabase(file, previous, floor, rescan,
      observeHistory && ((id, result) => observeHistory(id, withoutContext(result))));
    if (scan && scan !== "format-changed") {
      for (const row of scan.rows) row.result = withoutContext(row.result);
    }
    return scan;
  },
};
