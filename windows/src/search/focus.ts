import { searchHitRange, type SearchHitRange } from "../../../packages/record/search-snippet";
import { graphemes } from "../../../packages/tacit-ui/search/highlight";


export interface PassageFocus {
  text: string;
  version: string;
  line?: number;
  mediaAtMs?: number;
  kind: "query" | "citation";
}

export function citationRange(quote: string, body: string): SearchHitRange | undefined {
  const pieces = quote.replace(/^…|…$/g, "").split(" ").filter(Boolean);
  if (!pieces.length) return;
  const pattern = pieces.map(piece => piece.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const regex = new RegExp(pattern, "gu");
  const match = regex.exec(body);
  if (!match) return;
  const segments = graphemes(body);
  const first = segments.containing(match.index)!;
  regex.lastIndex = first.index + first.segment.length;
  if (regex.test(body)) return;
  const last = segments.containing(match.index + match[0].length - 1)!;
  return { start: first.index, end: last.index + last.segment.length };
}

export function passageRange(focus: PassageFocus, body: string): SearchHitRange | undefined {
  // An imported speech cue has its own clock. A first text occurrence can be a different utterance.
  if (focus.mediaAtMs !== undefined) return;
  if (focus.kind === "citation") return citationRange(focus.text, body);
  if (focus.line === undefined) return searchHitRange(body, focus.text);
  const lines = [...body.matchAll(/[^\n\r]*(?:\r\n|[\n\r]|$)/g)];
  const line = lines[focus.line];
  if (!line?.[0].trim()) return;
  const hit = searchHitRange(line[0], focus.text);
  return hit ? { start: line.index + hit.start, end: line.index + hit.end }
    : { start: line.index, end: line.index + line[0].trimEnd().length };
}
