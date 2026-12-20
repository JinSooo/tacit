const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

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

