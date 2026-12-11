import fs from "node:fs";
import path from "node:path";
import { capturePrefix } from "../../../packages/record/capture-prefix.ts";
import { ignored, unknown, type Parsed } from "../session-events.ts";
import { readOnlyMode, sqliteSchemaChanged, withReadOnlySqlite } from "./sqlite.ts";
import { directoryEntries, type DatabaseSessionAdapter, type DatabaseScan, type SessionAdapter } from "./types.ts";

const SUMMARIES = "conversation_summaries.db";
const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const DONE = 3;
const USER_EXPLICIT = 4;
const FUNCTION_CALL = 10;
const TEXT_LIMIT = 150_064;

export function conversationDatabases(root: string): string[] {
  const directory = path.join(root, "conversations");
  return directoryEntries(directory)
    .filter(entry => entry.isFile() && entry.name !== SUMMARIES && entry.name.endsWith(".db"))
    .map(entry => path.join(directory, entry.name));
}

interface Step {
  step_type: number;
  status: number;
  metadata: Uint8Array | null;
  step_payload: Uint8Array | null;
  step_format: number;
}

// gemini_coder.Step uses protobuf's varint, length-delimited, and fixed-width
// fields. Keep views of embedded messages; never decode ignored tool/media data.
type WireValue = number | Uint8Array;
type Fields = Map<number, WireValue[]>;

function fields(bytes: Uint8Array | undefined): Fields {
  const result: Fields = new Map();
  if (!bytes) return result;
  let offset = 0;
  const varint = () => {
    let value = 0;
    for (let shift = 0; shift <= 63 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++]!;
      if (shift === 63 && byte > 1) break;
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error("Invalid protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    const id = Math.floor(tag / 8);
    if (id < 1 || id > 0x1fffffff) throw new Error("Invalid protobuf tag");
    const wire = tag % 8;
    let value: WireValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 2) {
      const length = varint();
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
      if (offset > bytes.length) throw new Error("Truncated protobuf field");
      continue;
    } else {
      throw new Error("Invalid protobuf wire type");
    }
    let values = result.get(id);
    if (!values) result.set(id, values = []);
    values.push(value);
  }
  return result;
}

function bytesOf(value: WireValue | undefined) {
  return value instanceof Uint8Array ? value : undefined;
}

const nested = (record: Fields, id: number) => fields(bytesOf(record.get(id)?.at(-1)));
const number = (record: Fields, id: number) => {
  const value = record.get(id)?.at(-1);
  return typeof value === "number" ? value : undefined;
};
const decoder = new TextDecoder("utf-8", { fatal: true });
function text(record: Fields, id: number): string {
  const bytes = bytesOf(record.get(id)?.at(-1));
  if (!bytes) return "";
  // Four bytes per retained character suffices even for astral characters.
  let end = Math.min(bytes.length, (TEXT_LIMIT + 1) * 4);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return decoder.decode(bytes.subarray(0, end));
}

function visibleText(parts: WireValue[]): string {
  return parts.map(part => text(nested(fields(bytesOf(part)), 10), 3)).filter(Boolean).join("\n");
}

// Newer planner payloads can also carry genai.Step blocks. Take visible model
// text from ContentStep or ModelOutputStep, and never take ThoughtStep text.
function plannerText(payload: Fields): string | null {
  if (payload.has(7) || number(payload, 12) === FUNCTION_CALL) return null;
  const blocks: string[] = [];
  for (const raw of payload.get(21) ?? []) {
    const step = fields(bytesOf(raw));
    if (step.has(4)) return null;
    const content = nested(step, 12);
    const role = text(content, 1);
    const parts = content.get(2) ?? [];
    if (parts.some(part => fields(bytesOf(part)).has(24))) return null;
    if (role === "model" || role === "assistant") blocks.push(visibleText(parts));
    if (step.has(2)) blocks.push(visibleText(nested(step, 2).get(1) ?? []));
    if (step.has(6)) blocks.push(text(nested(step, 6), 1));
  }
  return text(payload, 1) || blocks.filter(Boolean).join("\n");
}

function parseStep(step: Step, parse: SessionAdapter["parse"]): Parsed {
  if (step.status !== DONE) return ignored;
  if (step.step_format !== 0 || !step.step_payload) return unknown;
  try {
    const envelope = fields(step.step_payload);
    if (number(envelope, 1) !== step.step_type || number(envelope, 4) !== step.status) return unknown;
    const metadata = step.metadata?.length ? fields(step.metadata) : nested(envelope, 5);
    const user = step.step_type === USER_INPUT;
    if (user && number(metadata, 3) !== USER_EXPLICIT) return ignored;
    const timestamp = nested(metadata, 1);
    const seconds = number(timestamp, 1);
    const millis = (seconds ?? NaN) * 1_000 + Math.floor((number(timestamp, 2) ?? 0) / 1_000_000);
    const created = new Date(millis);
    if (!Number.isFinite(created.getTime())) return unknown;
    const payload = nested(envelope, user ? 19 : 20);
    if (!payload.size) return envelope.has(user ? 19 : 20) ? ignored : unknown;
    const content = user ? text(payload, 2) || text(payload, 1) : plannerText(payload);
    if (!content) return ignored;
    const prefix = capturePrefix(content, TEXT_LIMIT, content.length > TEXT_LIMIT);
    return parse({
      type: user ? "USER_INPUT" : "PLANNER_RESPONSE", source: user ? "USER_EXPLICIT" : "MODEL",
      created_at: created.toISOString(), content: prefix.length < content.length ? prefix + "…[已截断]" : prefix,
    }, true);
  } catch {
    return unknown;
  }
}

function snapshot(file: string) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return null;
  const wal = fs.statSync(file + "-wal", { throwIfNoEntry: false });
  const revision = [stat, wal].map(s => s && [s.dev, s.ino, s.size, s.mtimeMs, s.ctimeMs].join(":")).join("/");
  return {
    identity: `${stat.dev}:${stat.ino}`, revision,
    mtime: Math.max(stat.mtimeMs, wal?.mtimeMs ?? 0),
  };
}

export function cliReader(parse: SessionAdapter["parse"]): DatabaseSessionAdapter["readDatabase"] {
  return ({ path: file, session }, previous, floor, rescan) => {
    if (!session) return null;
    try {
      const before = snapshot(file);
      if (!before) return null;
      if (before.mtime < floor) return { progress: previous ?? {
        identity: before.identity, updated: before.mtime, boundary: [],
      }, rows: [] };
      if (!rescan && previous?.revision === before.revision) return { progress: previous, rows: [] };
      const mode = readOnlyMode(file);
      if (!mode) return null;
      return withReadOnlySqlite(file, mode.immutable, db => {
        db.exec("PRAGMA busy_timeout = 0; BEGIN");
        const rows: DatabaseScan["rows"] = [];
        const add = (result: Parsed) => {
          if (result.message && result.message.time < floor) return;
          rows.push({ sessionId: session.id, cwd: session.cwd ?? null, mtime: before.mtime, result });
        };
        let finalReply: Parsed | undefined;
        const steps = db.query<Step, []>(`
          SELECT step_type, status, metadata, step_payload, step_format
          FROM steps WHERE step_type IN (${USER_INPUT}, ${PLANNER_RESPONSE}) ORDER BY idx
        `);
        for (const step of steps.iterate()) {
          const result = parseStep(step, parse);
          if (!result.recognized) add(result);
          if (step.step_type === PLANNER_RESPONSE) {
            finalReply = result.message ? result : undefined;
          } else if (result.message) {
            if (finalReply) add(finalReply);
            finalReply = undefined;
            add(result);
          }
        }
        if (finalReply) add(finalReply);
        if (mode.immutable && snapshot(file)?.revision !== before.revision) return null;
        return {
          progress: { identity: before.identity, revision: before.revision, updated: before.mtime, boundary: [] },
          rows,
        };
      });
    } catch (error) {
      return sqliteSchemaChanged(error) ? "format-changed" : null;
    }
  };
}
