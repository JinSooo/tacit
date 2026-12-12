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

export const speakerCorrectionKey = "conversation_speaker_correction";
export type SpeakerCorrection = LineCorrection & { original_speaker: string };
/** One sentence edit: its text, or its speaker label. Both check the same revision and original line. */
export type LineEdit = (LineCorrection & { kind: "text" }) | (SpeakerCorrection & { kind: "speaker" });
const speakerLabel = /^(我|对方(?:[ \t\u3000]*[0-9]+)?)$/u;
const canonicalLabel = /^(?:我|对方|对方 [1-9][0-9]*)$/u;

/** Either sentence edit key. A record carrying both is rejected by [lineEditMetadata]. */
export function hasLineCorrection(record: unknown) {
  const extra = object(object(object(record)?.context)?.extra);
  return extra !== null && (Object.hasOwn(extra, correctionKey) || Object.hasOwn(extra, speakerCorrectionKey));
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

export function lineEditMetadata(record: RecordV1): LineEdit | null {
  const extra = record.context?.extra;
  const text = extra && Object.hasOwn(extra, correctionKey), speaker = extra && Object.hasOwn(extra, speakerCorrectionKey);
  if (text === speaker) return null;
  if (text) {
    const meta = parseLineCorrection(extra![correctionKey]);
    return meta && { kind: "text", ...meta };
  }
  const meta = parseSpeakerCorrection(extra![speakerCorrectionKey]);
  return meta && { kind: "speaker", ...meta };
}

export function parseSpeakerCorrection(value: unknown): SpeakerCorrection | null {
  const meta = object(value);
  if (!meta || Object.keys(meta).length !== 4 || typeof meta.original_speaker !== "string" ||
      !speakerLabel.test(meta.original_speaker)) return null;
  const { original_speaker: _, ...line } = meta;
  const parsed = parseLineCorrection(line);
  return parsed && { ...parsed, original_speaker: meta.original_speaker };
}

/** The standard speaker label of a stored line: clock and lead space before it, colon and the rest after it. */
export function speakerParts(line: string) {
  const ending = line.endsWith("\r") ? "\r" : "";
  const raw = ending ? line.slice(0, -1) : line;
  const clock = /^[ \t\u3000]*\[\d{2}:\d{2}:\d{2}\][ \t\u3000]*/.exec(raw)?.[0] ?? "";
  const match = /^([ \t\u3000]*)(我|对方(?:[ \t\u3000]*[0-9]+)?)(?=[：:])/u.exec(raw.slice(clock.length));
  if (!match) return null;
  const head = clock + match[1]!;
  return { head, label: match[2]!, tail: raw.slice(head.length + match[2]!.length) + ending };
}

/** "对方2" and "对方 02" are the same participant as "对方 2". */
export function canonicalSpeaker(label: string) {
  const number = /^对方[ \t\u3000]*([0-9]+)$/u.exec(label)?.[1];
  return number === undefined ? label : `对方 ${number.replace(/^0+(?=[0-9])/, "")}`;
}

export function replaceSpeaker(current: { id: string; body: string } | null, meta: SpeakerCorrection, speaker: string):
    { status: 200; body: string } | { status: 400 } | { status: 409; conflict: LineConflict } {
  const lines = current?.body.split("\n");
  const raw = lines?.[meta.line_index];
  const text = raw === undefined ? null : splitLine(raw).text;
  const conflict = { status: 409 as const, conflict: { current_revision_id: current?.id ?? null, current_text: text } };
  if (!current || current.id !== meta.expected_revision_id || raw === undefined || text !== meta.original_text) return conflict;
  const parts = speakerParts(raw);
  if (!parts) return { status: 400 };
  if (parts.label !== meta.original_speaker) return conflict;
  if (!canonicalLabel.test(speaker) || canonicalSpeaker(parts.label) === speaker) return { status: 400 };
  lines![meta.line_index] = parts.head + speaker + parts.tail;
  return { status: 200, body: lines!.join("\n") };
}

export type SpeakerChoice = { speaker: string; name: string | null };
/** Speakers of this recording plus "我", named where the scene has a name. The current speaker is left out. */
export function speakerChoices(body: string, line_index: number, aliases: Readonly<Record<string, string>>,
                               original: string | null): { candidates: SpeakerChoice[]; restore: SpeakerChoice | null } {
  const lines = body.split("\n");
  const parts = lines[line_index] === undefined ? null : speakerParts(lines[line_index]!);
  if (!parts) return { candidates: [], restore: null };
  const current = canonicalSpeaker(parts.label);
  const seen = new Set(["我"]);
  for (const line of lines) {
    const label = speakerParts(line)?.label;
    if (label) seen.add(canonicalSpeaker(label));
  }
  const rank = (label: string) => label === "我" ? -1 : label === "对方" ? Number.MAX_SAFE_INTEGER : Number(label.slice(3));
  const choice = (speaker: string): SpeakerChoice => ({ speaker, name: aliases[speaker.slice(3)] ?? null });
  const restore = original === null ? null : canonicalSpeaker(original);
  return {
    candidates: [...seen].filter(label => label !== current && canonicalLabel.test(label))
      .sort((a, b) => rank(a) - rank(b)).map(choice),
    restore: restore !== null && restore !== current && canonicalLabel.test(restore) ? choice(restore) : null,
  };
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

/** Only the speaker label of this line changed. Other lines may carry an older mask spelling, as for text edits. */
export function onlySpeakerChanged(current: StoredRecord, meta: SpeakerCorrection, body: string, before = current.body,
                                   equivalentRedactions = false) {
  const original = current.body.split("\n")[meta.line_index];
  if (original === undefined || splitLine(original).text !== meta.original_text ||
      speakerParts(original)?.label !== meta.original_speaker) return false;
  const old = before.split("\n")[meta.line_index];
  const replacement = body.split("\n")[meta.line_index];
  const oldParts = old === undefined ? null : speakerParts(old);
  const speaker = replacement === undefined ? undefined : speakerParts(replacement)?.label;
  if (!oldParts || speaker === undefined) return false;
  const result = replaceSpeaker({ id: current.id, body: before },
    { ...meta, original_text: splitLine(old!).text, original_speaker: oldParts.label }, speaker);
  if (result.status !== 200) return false;
  if (result.body === body) return true;
  if (!equivalentRedactions) return false;
  const expected = result.body.split("\n"), submitted = body.split("\n");
  return expected.length === submitted.length && expected.every((line, i) =>
    line === submitted[i] || i !== meta.line_index && matchesAndroidMasks(line, submitted[i]!));
}

export function lineEditApplies(current: StoredRecord, edit: LineEdit, body: string, before = current.body,
                                equivalentRedactions = false) {
  return edit.kind === "speaker"
    ? onlySpeakerChanged(current, edit, body, before, equivalentRedactions)
    : onlyLineChanged(current, edit, body, before, equivalentRedactions);
}

function matchesAndroidMasks(expected: string, submitted: string) {
  // Android stores the same masks without the secret category.
  const marker = /(\[已脱敏(?::[^\]\r\n]+)?\])/g;
  const before = expected.split(marker), after = submitted.split(marker);
  return before.length === after.length && before.every((part, i) =>
    part === after[i] || i % 2 === 1 && after[i] === "[已脱敏]");
}

/**
 * Walk back over consecutive, verified sentence edits. Text keeps the text before the latest edit of a line;
 * speaker keeps the earliest speaker in the chain, listed only while the current label differs from it.
 */
export function previousLineEdits(db: HubDB, root: string, current: StoredRecord) {
  let version: StoredRecord | null = current;
  const seen = new Set<string>();
  const texts = new Map<number, string>(), speakers = new Map<number, string>();
  while (version?.source === "manual.correction" && !seen.has(version.id)) {
    seen.add(version.id);
    const stored = db.stored(version.id);
    const meta = stored && lineEditMetadata(stored);
    if (!meta || version.corrects !== root) break;
    const previous: StoredRecord | null = db.stored(meta.expected_revision_id);
    // Old hubs could accept this metadata without checking it. Require a real sibling/ancestor
    // and the exact same one-line change before using it to display any previous text.
    if (!previous || db.rootId(previous.id) !== root ||
        (!lineEditApplies(previous, meta, version.body) &&
         !lineEditApplies(previous, meta, version.body, redactString(previous.body).text, version.device.startsWith("android-"))) ||
        (current.sensitivity !== "private" && db.hasPrivateLineage(previous.id))) break;
    if (meta.kind === "speaker") speakers.set(meta.line_index, canonicalSpeaker(meta.original_speaker));
    else if (!texts.has(meta.line_index)) texts.set(meta.line_index, meta.original_text);
    version = previous;
  }
  const lines = current.body.split("\n");
  return {
    /** The walk reached the recording itself: line numbers and clocks still match the transcription. */
    reaches_root: version?.id === root,
    line_corrections: Array.from(texts, ([line_index, original_text]) => ({ line_index, original_text })),
    speaker_corrections: Array.from(speakers, ([line_index, original_speaker]) => ({ line_index, original_speaker }))
      .filter(({ line_index, original_speaker }) => {
        const label = lines[line_index] === undefined ? undefined : speakerParts(lines[line_index]!)?.label;
        return label !== undefined && canonicalSpeaker(label) !== original_speaker;
      }),
  };
}

export function previousLineTexts(db: HubDB, root: string, current: StoredRecord) {
  return previousLineEdits(db, root, current).line_corrections;
}
