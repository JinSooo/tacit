import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { capturePrefix } from "../../../packages/record/capture-prefix.ts";
import { cleanUserText } from "../../../packages/record/session-text.ts";
import { ignored, unknown, unreadable, type Json, type Parsed } from "../session-events.ts";
import { readOnlyMode, withReadOnlySqlite } from "./sqlite.ts";
import type { DatabaseScan, DatabaseSessionAdapter } from "./types.ts";

interface MessageRow {
  id: string;
  session_id: string;
  directory: string;
  session_updated: number;
  created: number;
  updated: number;
  data: string;
}

interface PartRow { type: string | null; text: string | null; synthetic: number | null; ignored: number | null }

const ignoredParts = new Set([
  "reasoning", "tool", "file", "compaction", "subtask", "agent", "step-start",
  "step-finish", "snapshot", "patch", "retry",
]);
const TEXT_LIMIT = 150_064;

function parse(row: Pick<MessageRow, "created" | "data">, parts: () => Iterable<PartRow>): Parsed | null {
  let data: Json | null;
  try { data = JSON.parse(row.data); } catch { return unknown; }
  const role = data?.role;
  if (role !== "user" && role !== "assistant") return unknown;
  if (data!.summary === true || data!.agent === "compaction" || data!.mode === "compaction") return ignored;
  if (role === "assistant") {
    if (data!.error || data!.finish === "tool-calls" || data!.finish === "tool_calls") return ignored;
    if (!Number.isFinite(data!.time?.completed)) return null;
  }
  // time_created 是上游逐条写入的 Unix 毫秒，与 data.time.created 一致。
  if (!Number.isFinite(row.created)) return unknown;
  const texts: string[] = [];
  let recognized = true, brokenText = false;
  let hasParts = false;
  for (const part of parts()) {
    hasParts = true;
    if (role === "user" && part.type === "compaction") return ignored;
    if (ignoredParts.has(part.type ?? "") || part.synthetic === 1 || part.ignored === 1) continue;
    if (part.type !== "text") { recognized = false; continue; }
    if (typeof part.text !== "string") { recognized = false; brokenText = true; continue; }
    const prefix = capturePrefix(part.text, TEXT_LIMIT, part.text.length > TEXT_LIMIT);
    const content = prefix.length < part.text.length ? prefix + "…[已截断]" : prefix;
    const text = role === "user" ? cleanUserText(content) : content.trim();
    if (text) texts.push(text);
  }
  if (role === "user" && !hasParts) return null;
  if (!texts.length && brokenText) return unreadable(row.created);
  return { recognized, message: texts.length ? { role, time: row.created, text: texts.join("\n") } : undefined };
}

export const opencode: DatabaseSessionAdapter = {
  id: "opencode",
  *databases({ opencodeDir }) {
    const override = opencodeDir ?? process.env.RA_OPENCODE_DIR;
    const dataHome = process.env.XDG_DATA_HOME || path.join(process.env.OPENCODE_TEST_HOME || os.homedir(), ".local", "share");
    const root = override ?? process.env.OPENCODE_DATA_DIR ?? path.join(dataHome, "opencode");
    const filename = (override === undefined && process.env.OPENCODE_DB) || "opencode.db";
    if (filename !== ":memory:") yield { path: path.isAbsolute(filename) ? filename : path.resolve(root, filename) };
  },
  readDatabase({ path: file }, previous, floor, rescan, observeHistory) {
    try {
      const stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile()) return null;
      const mode = readOnlyMode(file);
      if (!mode) return null;
      return withReadOnlySqlite(file, mode.immutable, db => {
        db.exec("BEGIN");
        const identity = `${stat.dev}:${stat.ino}`;
        const old = previous?.identity === identity ? previous : undefined;
        const since = Math.max(floor, rescan ? floor : old?.updated ?? floor);
        let updated = since;
        let blocked = false;
        const boundary = new Set(old?.updated === updated ? old.boundary : []);
        const rows: DatabaseScan["rows"] = [];
        const changedSessions = new Map<string, number>(), parsed = new Map<string, Parsed>();
        const messages = db.query<MessageRow, [number, number, number]>(`
          WITH changed AS (
            SELECT id FROM message WHERE time_updated >= ?
            UNION
            SELECT message_id FROM part WHERE time_updated >= ?
          )
          SELECT m.id, m.session_id, m.time_created AS created, m.data,
            s.directory, s.time_updated AS session_updated,
            max(m.time_updated, coalesce((SELECT max(p.time_updated) FROM part p WHERE p.message_id = m.id), 0)) AS updated
          FROM changed c JOIN message m ON m.id = c.id JOIN session s ON s.id = m.session_id
          WHERE s.parent_id IS NULL AND m.time_created >= ?
          ORDER BY updated, m.id
        `);
        const parts = db.query<PartRow, [string]>(`
          SELECT
            json_extract(data, '$.type') AS type,
            CASE WHEN json_extract(data, '$.type') = 'text' THEN substr(json_extract(data, '$.text'), 1, ${TEXT_LIMIT + 1}) END AS text,
            json_type(data, '$.synthetic') = 'true' AS synthetic,
            json_type(data, '$.ignored') = 'true' AS ignored
          FROM (SELECT id, CASE WHEN json_valid(data) THEN data END AS data FROM part WHERE message_id = ?)
          ORDER BY id
        `);
        for (const row of messages.iterate(since, since, floor)) {
          if (!rescan && row.updated === updated && boundary.has(row.id)) continue;
          const result = parse(row, () => parts.iterate(row.id));
          if (!result) {
            blocked = true;
            continue;
          }
          // 仍处理后续已完成消息，但留在未完成消息之前，下轮靠消息哈希去重。
          if (!blocked && row.updated > updated) {
            updated = row.updated;
            boundary.clear();
          }
          if (row.updated === updated) boundary.add(row.id);
          if (observeHistory) {
            parsed.set(row.id, result);
            if (result.message) changedSessions.set(row.session_id, Math.max(row.created, changedSessions.get(row.session_id) ?? 0));
          }
          rows.push({ sessionId: row.session_id, cwd: row.directory, mtime: Math.max(row.session_updated, row.updated), result });
        }
        // QwenWork identifies a repeated turn by its position in the original
        // conversation. Updates can arrive out of order or after the read cursor.
        if (observeHistory && changedSessions.size) {
          const history = db.query<Pick<MessageRow, "id" | "created" | "data">, [string, number]>(
            "SELECT id,time_created AS created,data FROM message WHERE session_id=? AND time_created<=? ORDER BY time_created,id");
          for (const [id, through] of changedSessions) for (const row of history.iterate(id, through)) {
            const result = parsed.get(row.id) ?? parse(row, () => parts.iterate(row.id));
            if (result?.message) observeHistory(id, result);
          }
        }
        if (mode.immutable && (fs.statSync(file + "-wal", { throwIfNoEntry: false })?.size ?? 0) > 0) return null;
        // 重扫（--since）时游标从更早处开始，任何情况下都不让增量游标倒退。
        const progress = old && old.updated > updated
          ? old : { identity, updated, boundary: [...boundary] };
        return { progress, rows };
      });
    } catch {
      // 锁住、正在恢复或无法打开的库留给下一轮，原游标保持不动。
      return null;
    }
  },
};
