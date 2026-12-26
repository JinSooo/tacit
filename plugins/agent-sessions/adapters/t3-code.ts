import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { capturePrefix } from "../../../packages/record/capture-prefix.ts";
import { cleanUserText } from "../../../packages/record/session-text.ts";
import { ignored, unknown, unreadable, type Parsed } from "../session-events.ts";
import { readOnlyMode, sqliteSchemaChanged, withReadOnlySqlite } from "./sqlite.ts";
import type { DatabaseScan, DatabaseSessionAdapter } from "./types.ts";

interface Thread {
  thread_id: string;
  provider: string;
  updated_at: string;
  cwd: string | null;
  excluded: number;
}

interface Message {
  message_id: string;
  role: "user" | "assistant";
  created_at: string;
  updated_at: string;
  text: string | null;
  valid: number;
}

const TEXT_LIMIT = 150_064;

// There is no global updated_at index. Enumerate project IDs from the covering
// index, then range-search the same index by (project_id, updated_at).
export const t3ThreadsQuery = `
  SELECT t.thread_id, t.updated_at,
    coalesce(nullif(t.provider_instance_id, ''), t.default_provider) AS provider,
    CASE WHEN json_valid(t.payload_json) THEN coalesce(
      nullif(json_extract(t.payload_json, '$.worktreePath'), ''),
      nullif(json_extract(t.payload_json, '$.cwd'), ''), p.workspace_root
    ) ELSE p.workspace_root END AS cwd,
    (t.deleted_at IS NOT NULL OR t.thread_id GLOB 'thread:delegated-task*'
      OR coalesce(nullif(t.provider_instance_id, ''), t.default_provider) IN ('claudeAgent', 'codex')
      -- 实例名可以自定义（第二个 Claude 账号等），再按提供方类型判断一次；
      -- provider 是这张表一开始就有的列，driver 是后加的，老版本没有。
      OR EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads pt
        WHERE pt.thread_id = t.thread_id AND pt.provider IN ('claudeAgent', 'codex'))
      OR CASE WHEN json_valid(t.payload_json) THEN
        json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
        OR json_extract(t.payload_json, '$.parentThreadId') IS NOT NULL
        OR json_type(t.payload_json, '$.delegatedFrom') = 'object'
        ELSE 0 END IS 1) AS excluded
  FROM (SELECT DISTINCT project_id FROM orchestration_v2_projection_threads) projects
  CROSS JOIN orchestration_v2_projection_threads t ON t.project_id = projects.project_id
  LEFT JOIN projection_projects p ON p.project_id = t.project_id
  WHERE t.updated_at >= ?
`;

// Use the (thread_id, created_at) range, then use message/run update timestamps
// to pick up a reply that stopped streaming after its original creation time.
export const t3MessagesQuery = `
  SELECT m.message_id, m.role, m.created_at,
    max(m.created_at, m.updated_at, coalesce(r.completed_at, '')) AS updated_at,
    json_valid(m.payload_json) AS valid,
    CASE WHEN json_valid(m.payload_json) THEN
      CASE WHEN json_type(m.payload_json, '$.text') = 'text'
        THEN substr(json_extract(m.payload_json, '$.text'), 1, ${TEXT_LIMIT + 1}) END
    END AS text
  FROM orchestration_v2_projection_messages m
  LEFT JOIN orchestration_v2_projection_runs r ON r.run_id = m.run_id AND m.role = 'assistant'
  WHERE m.thread_id = ? AND m.created_at >= ?
    AND max(m.created_at, m.updated_at, coalesce(r.completed_at, '')) >= ?
    AND m.streaming = 0
    AND (
      (m.role = 'user' AND CASE WHEN json_valid(m.payload_json)
        THEN coalesce(json_extract(m.payload_json, '$.createdBy'), 'user') = 'user' ELSE 1 END)
      OR (m.role = 'assistant' AND r.status = 'completed' AND m.message_id = (
        SELECT a.message_id FROM orchestration_v2_projection_messages a
        WHERE a.run_id = m.run_id AND a.role = 'assistant' AND a.streaming = 0
        ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1
      ))
    )
`;

function parseMessage(row: Message): Parsed {
  const time = Date.parse(row.created_at);
  if (!Number.isFinite(time)) return unknown;
  // A malformed user payload cannot establish whether it was injected by another agent.
  if (!row.valid) return row.role === "assistant" ? unreadable(time) : unknown;
  if (row.text === null) return ignored;
  const prefix = capturePrefix(row.text, TEXT_LIMIT, row.text.length > TEXT_LIMIT);
  const content = prefix.length < row.text.length ? prefix + "…[已截断]" : prefix;
  const text = row.role === "user" ? cleanUserText(content) : content.trim();
  return text ? { recognized: true, message: { role: row.role, time, text } } : ignored;
}

export const t3Code: DatabaseSessionAdapter = {
  id: "t3-code",
  *databases({ t3Dir }) {
    const root = t3Dir ?? process.env.RA_T3_DIR;
    if (process.platform === "darwin" || process.platform === "win32" || root) {
      yield { path: path.join(root ?? path.join(os.homedir(), ".t3", "userdata"), "statev2.sqlite") };
    }
  },
  readDatabase({ path: file }, previous, floor, rescan) {
    try {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) return null;
      const mode = readOnlyMode(file);
      if (!mode) return null;
      return withReadOnlySqlite(file, mode.immutable, db => {
        db.exec("PRAGMA busy_timeout = 0; BEGIN");
        const identity = `${stat.dev}:${stat.ino}`;
        const old = previous?.identity === identity ? previous : undefined;
        const since = Math.max(floor, rescan ? floor : old?.updated ?? floor);
        const threads = db.query<Thread, [string]>(t3ThreadsQuery);
        const messages = db.query<Message, [string, string, string]>(t3MessagesQuery);
        const rows: DatabaseScan["rows"] = [];
        const discardedSessions: string[] = [];
        const known = new Set(old?.updated === since ? old.boundary : []);
        let updated = since;
        const boundary = new Set(known);
        const from = new Date(since).toISOString();
        const createdFloor = new Date(floor).toISOString();
        for (const thread of threads.iterate(from)) {
          if (thread.excluded) {
            discardedSessions.push(thread.thread_id);
            continue;
          }
          const mtime = Date.parse(thread.updated_at);
          for (const row of messages.iterate(thread.thread_id, createdFloor, from)) {
            const time = Date.parse(row.updated_at);
            if (!Number.isFinite(time) || (!rescan && time === since && known.has(row.message_id))) continue;
            if (time > updated) {
              updated = time;
              boundary.clear();
            }
            if (time === updated) boundary.add(row.message_id);
            rows.push({ sessionId: thread.thread_id, cwd: thread.cwd, mtime, provider: thread.provider, result: parseMessage(row) });
          }
        }
        if (mode.immutable && (fs.statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0) > 0) return null;
        const progress = old && old.updated > updated ? old : { identity, updated, boundary: [...boundary] };
        return { progress, rows, discardedSessions };
      });
    } catch (error) {
      return sqliteSchemaChanged(error) ? "format-changed" : null;
    }
  },
};
