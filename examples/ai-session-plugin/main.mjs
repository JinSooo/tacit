import { randomBytes } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";

const SOURCE = "plugin.ext_ai_session_export";
const MAX_EXPORT_BYTES = 1024 * 1024;
const FIRST_RUN_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

function readCursor(statePath) {
  if (statePath === undefined) return;
  let raw;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const cursor = JSON.parse(raw);
  if (cursor && typeof cursor === "object" && !Array.isArray(cursor) && Object.keys(cursor).length === 0) return;
  if (typeof cursor?.path !== "string" || !Number.isSafeInteger(cursor.lines) || cursor.lines < 0) {
    throw new Error("Invalid AI session export checkpoint");
  }
  return cursor;
}

function parseTime(value) {
  if (typeof value !== "string") return NaN;
  const match = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  if (!match) return NaN;
  const wallTime = Date.parse(match[1] + "Z");
  // Date.parse can roll an invalid date such as February 30 into the next month.
  if (!Number.isFinite(wallTime) || new Date(wallTime).toISOString().slice(0, 19) !== match[1]) return NaN;
  return Date.parse(value);
}

function exportId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function displayName(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 80
    && value.trim() === value && !/[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(value);
}

function parseBatch(line, lineNumber) {
  let batch;
  try {
    batch = JSON.parse(line);
  } catch {
    throw new Error(`Invalid JSON on export line ${lineNumber}`);
  }
  if (!batch || typeof batch !== "object" || Array.isArray(batch)) {
    throw new Error(`Expected a session batch on export line ${lineNumber}`);
  }
  const startMs = parseTime(batch.t_start), endMs = parseTime(batch.t_end);
  if (!exportId(batch.session_id) || !exportId(batch.batch_id) || !displayName(batch.title)
    || typeof batch.cwd !== "string" || !isAbsolute(batch.cwd)
    || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs
    || !Array.isArray(batch.messages) || !batch.messages.length || batch.messages.some(message =>
      !message || (message.role !== "user" && message.role !== "assistant")
      || typeof message.text !== "string" || !message.text.trim())) {
    throw new Error(`Invalid session fields on export line ${lineNumber}`);
  }
  const body = batch.messages.map(({ role, text }) => `[${role === "user" ? "我" : "AI"}] ${text}`).join("\n\n");
  if (body.length > 200_000) throw new Error(`Session batch is too long on export line ${lineNumber}`);
  return { batch, startMs, endMs, body };
}

function ulid() {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let time = Date.now();
  let prefix = "";
  for (let i = 0; i < 10; i++) {
    prefix = alphabet[time % 32] + prefix;
    time = Math.floor(time / 32);
  }
  return prefix + Array.from(randomBytes(16), (byte) => alphabet[byte % 32]).join("");
}

function toRecord({ batch, startMs, endMs, body }, device) {
  return {
    id: ulid(),
    schema: 1,
    device,
    source: SOURCE,
    source_ref: `${batch.session_id}#${batch.batch_id}`,
    kind: "span",
    t_start: new Date(startMs).toISOString(),
    t_end: new Date(endMs).toISOString(),
    title: batch.title,
    body,
    context: { cwd: batch.cwd, extra: { ai_session: 1 } },
    capture: { method: "file" },
    sensitivity: "normal",
  };
}

const { values } = parseArgs({
  options: { device: { type: "string" }, state: { type: "string" }, since: { type: "string" } },
});
const device = values.device;
if (!device || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(device)) throw new Error("Expected a valid --device ID");

const config = JSON.parse(process.env.RA_PLUGIN_CONFIG ?? "{}");
const path = config?.path;
if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Set path to the full path of the export file");

const stat = statSync(path);
if (!stat.isFile() || stat.size > MAX_EXPORT_BYTES) throw new Error("Expected an AI session export file of at most 1 MiB");
const bytes = readFileSync(path);
if (bytes.length > MAX_EXPORT_BYTES) throw new Error("Expected an AI session export file of at most 1 MiB");

// An exporter may still be writing the last line. Leave it for the next run.
const complete = bytes.subarray(0, bytes.lastIndexOf(0x0a) + 1);
const lines = new TextDecoder("utf-8", { fatal: true }).decode(complete).split("\n");
lines.pop();

const cursor = readCursor(values.state);
const previous = cursor?.path === path ? cursor : undefined;
const savedLines = previous?.lines ?? 0;
if (savedLines > lines.length) throw new Error("The export was shortened; use a new path for a replacement export");

let cutoff = previous ? -Infinity : Date.now() - FIRST_RUN_LOOKBACK_MS;
if (values.since !== undefined) {
  cutoff = parseTime(values.since);
  if (!Number.isFinite(cutoff)) throw new Error("Expected an RFC 3339 timestamp for --since");
}
const startLine = values.since === undefined ? savedLines : 0;
let nextLine = lines.length;
const records = [];
for (let index = startLine; index < lines.length; index++) {
  if (!lines[index].trim()) continue;
  const parsed = parseBatch(lines[index], index + 1);
  if (parsed.startMs >= cutoff) {
    records.push(toRecord(parsed, device));
  } else if (previous && index >= savedLines) {
    // A forced replay can exclude an unseen append. Let the next ordinary run read it.
    nextLine = Math.min(nextLine, index);
  }
}

for (const record of records) console.log(JSON.stringify({ type: "record", record }));
console.log(JSON.stringify({ type: "checkpoint", state: { path, lines: nextLine } }));
