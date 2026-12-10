import type { HubDB, StoredRecord } from "./db.ts";
import type { RecordV1 } from "../../packages/record/index.ts";
import { object } from "./devices/envelope.ts";
import { redactString } from "./redact.ts";

export type LineCorrection = { expected_revision_id: string; line_index: number; original_text: string };
export type LineConflict = { current_revision_id: string | null; current_text: string | null };
export const correctionKey = "conversation_line_correction";
const idPattern = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const invalidCharacter = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const edgeSpace = /^[\p{White_Space}]+|[\p{White_Space}]+$/gu;

export function hasLineCorrection(record: unknown) {
  const extra = object(object(object(record)?.context)?.extra);
  return extra !== null && Object.hasOwn(extra, correctionKey);
}

// LF is the coordinate boundary. An existing CR in a CRLF ending is retained.
export function splitLine(line: string) {
  const ending = line.endsWith("\r") ? "\r" : "";
  const raw = ending ? line.slice(0, -1) : line;
  const clock = /^[ \t\u3000]*\[\d{2}:\d{2}:\d{2}\][ \t\u3000]*/.exec(raw)?.[0] ?? "";
  const afterClock = raw.slice(clock.length);
  const speaker = /^[ \t\u3000]*(?:我|对方(?:[ \t\u3000]*[0-9]+)?)[：:]/.exec(afterClock)?.[0] ??
    /^[ \t\u3000]*[^：\r\n]+：/.exec(afterClock)?.[0] ?? "";
  const spacing = /^[ \t\u3000]*/.exec(afterClock.slice(speaker.length))![0];
  const prefix = clock + speaker + spacing;
  return { prefix, text: raw.slice(prefix.length), ending };
}

export function normalizedLineText(text: string): string | null {
  if (invalidCharacter.test(text)) return null;
  const trimmed = text.replace(edgeSpace, "");
  return trimmed && Array.from(trimmed).length <= 1000 ? trimmed : null;
}

export function lineMetadata(record: RecordV1) {
  return parseLineCorrection(record.context?.extra?.[correctionKey]);
}

export function parseLineCorrection(value: unknown): LineCorrection | null {
  const meta = object(value);
  if (!meta || Object.keys(meta).length !== 3 || typeof meta.expected_revision_id !== "string" ||
      !idPattern.test(meta.expected_revision_id) || typeof meta.line_index !== "number" ||
      !Number.isSafeInteger(meta.line_index) || meta.line_index < 0 || typeof meta.original_text !== "string" ||
      !meta.original_text.replace(edgeSpace, "") || /[\n\r]/.test(meta.original_text)) return null;
  return { expected_revision_id: meta.expected_revision_id, line_index: meta.line_index, original_text: meta.original_text };
}

export function replaceLine(current: { id: string; body: string } | null, meta: LineCorrection, input: string):
    { status: 200; body: string } | { status: 400 } | { status: 409; conflict: LineConflict } {
  const lines = current?.body.split("\n");
  const raw = lines?.[meta.line_index];
  const line = raw === undefined ? null : splitLine(raw);
  if (!current || current.id !== meta.expected_revision_id || !line || line.text !== meta.original_text) {
    return { status: 409, conflict: { current_revision_id: current?.id ?? null, current_text: line?.text ?? null } };
  }
  const text = normalizedLineText(input);
  if (text === null || text === line.text.replace(edgeSpace, "")) return { status: 400 };
  const replacement = line.prefix + text + line.ending;
  if (splitLine(replacement).prefix !== line.prefix) return { status: 400 };
  lines![meta.line_index] = replacement;
  return { status: 200, body: lines!.join("\n") };
}

/** Check against the exact replacement prefix. New text may itself contain a colon. */
export function onlyLineChanged(current: StoredRecord, meta: LineCorrection, body: string, before = current.body,
                                equivalentRedactions = false) {
  const original = current.body.split("\n")[meta.line_index];
  if (original === undefined || splitLine(original).text !== meta.original_text) return false;
  const old = before.split("\n")[meta.line_index];
  const replacement = body.split("\n")[meta.line_index];
  if (old === undefined || replacement === undefined) return false;
  const { prefix, ending, text: original_text } = splitLine(old);
  if (!replacement.startsWith(prefix) || !replacement.endsWith(ending)) return false;
  const text = replacement.slice(prefix.length, replacement.length - ending.length);
  const result = replaceLine({ id: current.id, body: before }, { ...meta, original_text }, text);
  if (result.status !== 200) return false;
  if (result.body === body) return true;
  if (!equivalentRedactions) return false;
  const expected = result.body.split("\n"), submitted = body.split("\n");
  return expected.length === submitted.length && expected.every((line, i) =>
    line === submitted[i] || i !== meta.line_index && matchesAndroidMasks(line, submitted[i]!));
}

function matchesAndroidMasks(expected: string, submitted: string) {
  // Android stores the same masks without the secret category.
  const marker = /(\[已脱敏(?::[^\]\r\n]+)?\])/g;
  const before = expected.split(marker), after = submitted.split(marker);
  return before.length === after.length && before.every((part, i) =>
    part === after[i] || i % 2 === 1 && after[i] === "[已脱敏]");
}

export function previousLineTexts(db: HubDB, root: string, current: StoredRecord) {
  let version: StoredRecord | null = current;
  const seen = new Set<string>();
  const byLine = new Map<number, string>();
  while (version?.source === "manual.correction" && !seen.has(version.id)) {
    seen.add(version.id);
    const stored = db.stored(version.id);
    const meta = stored && lineMetadata(stored);
    if (!meta || version.corrects !== root) break;
    const previous: StoredRecord | null = db.stored(meta.expected_revision_id);
    // Old hubs could accept this metadata without checking it. Require a real sibling/ancestor
    // and the exact same one-line change before using it to display any previous text.
    if (!previous || db.rootId(previous.id) !== root ||
        (!onlyLineChanged(previous, meta, version.body) &&
         !onlyLineChanged(previous, meta, version.body, redactString(previous.body).text, version.device.startsWith("android-"))) ||
        (current.sensitivity !== "private" && db.hasPrivateLineage(previous.id))) break;
    if (!byLine.has(meta.line_index)) byLine.set(meta.line_index, meta.original_text);
    version = previous;
  }
  return Array.from(byLine, ([line_index, original_text]) => ({ line_index, original_text }));
}
