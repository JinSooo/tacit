import type { HubDB, StoredRecord } from "./db.ts";
import type { RecordV1 } from "../../packages/record/index.ts";
import { object } from "./devices/envelope.ts";
import { redactString } from "./redact.ts";

import { canonicalSpeaker, correctionKey, parseLineCorrection, parseSpeakerCorrection, replaceLine, replaceSpeaker,
  speakerCorrectionKey, speakerParts, splitLine, type LineCorrection, type LineEdit, type SpeakerCorrection } from "../../packages/record/conversation-line.ts";
export * from "../../packages/record/conversation-line.ts";

/** Either sentence edit key. A record carrying both is rejected by [lineEditMetadata]. */
export function hasLineCorrection(record: unknown) {
  const extra = object(object(object(record)?.context)?.extra);
  return extra !== null && (Object.hasOwn(extra, correctionKey) || Object.hasOwn(extra, speakerCorrectionKey));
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
