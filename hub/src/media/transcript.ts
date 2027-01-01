import type { MediaCue, MediaKind } from "./types.ts";

// Both RecordV1 and the get cursor count Unicode code points. Don't split a user
// note, a surrogate pair or a timestamp to make the generated suffix fit.
const bodyLimit = 200_000;

function prefix(kind: MediaKind, cue: MediaCue) {
  const s = Math.floor(cue.at_ms / 1000);
  const time = [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, "0")).join(":");
  return (kind === "image" ? "" : "[" + time + "] ") + (cue.kind === "ocr" ? "OCR " : "ASR ");
}

export function mediaBody(note: string, kind: MediaKind, cues: MediaCue[]) {
  const parts = [note];
  let space = bodyLimit - Array.from(note).length;
  for (const cue of cues) {
    const line = (parts.length > 1 ? "\n" : note ? "\n\n" : "") + prefix(kind, cue) + cue.text;
    space -= Array.from(line).length;
    if (space < 0) return { body: parts.join(""), partial: true };
    parts.push(line);
  }
  return { body: parts.join(""), partial: false };
}

/** Return cue metadata only for lines included in this exact page of the original.
 * Don't manufacture a timing for user text, an edited record or unindexed overflow. */
export function cuePages(kind: MediaKind, cues: MediaCue[], noteLength: number, body: string[]) {
  let start = noteLength ? noteLength + 2 : 0;
  const spans: { start: number; end: number; text: number; cue: MediaCue }[] = [];
  for (const cue of cues) {
    const label = prefix(kind, cue);
    const end = start + label.length + Array.from(cue.text).length;
    if (end > body.length || body.slice(start, end).join("") !== label + cue.text) break;
    spans.push({ start, end, text: start + label.length, cue });
    start = end + 1;
  }
  return (from: number, to: number) => {
    const rows: MediaCue[] = [];
    for (const span of spans) {
      if (span.end <= from) continue;
      if (span.start >= to) break;
      const a = Math.max(from, span.text), b = Math.min(to, span.end);
      if (b > a) rows.push({ ...span.cue, text: body.slice(a, Math.min(b, a + 160)).join("") + (b > a + 160 ? "…" : "") });
    }
    return rows;
  };
}
