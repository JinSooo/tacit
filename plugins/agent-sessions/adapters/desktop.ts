import type { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { capturePrefix } from "../../../packages/record/capture-prefix.ts";
import { cleanUserText } from "../../../packages/record/session-text.ts";
import { type DatabaseProgress, type DatabaseScan } from "./types.ts";
import { readOnlyMode, sqliteSchemaChanged, withReadOnlySqlite } from "./sqlite.ts";

export function macData(override: string | undefined, ...parts: string[]) {
  return override ?? (process.platform === "darwin" ? path.join(os.homedir(), "Library", "Application Support", ...parts) : undefined);
}

export function workspace(dir: string): string | null {
  try {
    const file = path.join(dir, "workspace.json");
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= 64 * 1024) {
      const { folder } = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof folder === "string" && folder.startsWith("file:///")) return fileURLToPath(folder);
    }
  } catch { /* Empty windows and multi-root workspaces have no single local folder. */ }
  return null;
}

export function messageTime(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d{10,13}$/.test(value)
    ? Number(value) : typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : NaN;
  const ms = n < 10_000_000_000 ? n * 1000 : n;
  return Number.isSafeInteger(ms) && ms >= 1_000_000_000_000 && ms < 10_000_000_000_000 ? ms : undefined;
}

export type Rows = DatabaseScan["rows"];
export function appendText(rows: Rows, id: string, cwd: string | null, role: "user" | "assistant",
  at: unknown, body: unknown, floor: number, complete = false) {
  const time = messageTime(at);
  if (!time || time < floor || typeof body !== "string" || !body.trim()) return;
  const raw = role === "user" ? cleanUserText(body) : body.trim();
  if (!raw) return;
  const prefix = capturePrefix(raw, 150_064, raw.length > 150_064);
  const text = prefix.length < raw.length ? prefix + "…[已截断]" : prefix;
  rows.push({ sessionId: id, cwd, mtime: time, result: {
    recognized: true, message: { role, text, time }, ...(complete ? { turnComplete: true } : {}),
  } });
}

// Snapshot stores rewrite old keys (including previous turns). File offsets and highest
// message dates cannot detect those edits. Re-read only changed snapshots, deduplicate
// their messages with the same hashes and receipts as all other readers.
type Content = { rows: Rows; visibility?: DatabaseProgress["visibility"] } | "format-changed" | null;
export function revision(file: string) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false, bigint: true });
  if (!stat) return "";
  if (!stat.isFile()) throw new Error("Expected a regular file");
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

export function snapshot(previous: DatabaseProgress | undefined, rescan: boolean, stamp: () => string,
  read: () => Content): DatabaseScan | "format-changed" | null {
  try {
    const revision = stamp();
    if (!rescan && previous?.revision === revision) return { progress: previous, rows: [] };
    const data = read();
    if (stamp() !== revision || !data) return null;
    if (data === "format-changed") return data;
    const progress = { identity: revision, updated: 0, boundary: [], revision, visibility: data.visibility };
    return { progress, rows: data.rows };
  } catch (error) {
    return sqliteSchemaChanged(error) || error instanceof SyntaxError ? "format-changed" : null;
  }
}

export function sqliteSnapshot(file: string, previous: DatabaseProgress | undefined, rescan: boolean, read: (db: Database) => Content) {
  return snapshot(previous, rescan, () => revision(file) + "/" + revision(file + "-wal"), () => {
    const mode = readOnlyMode(file);
    if (!mode) return null;
    return withReadOnlySqlite(file, mode.immutable, db => {
      db.exec("PRAGMA busy_timeout = 0; BEGIN");
      return read(db);
    });
  });
}
