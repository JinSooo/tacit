import { sessionReadback } from "../record/sessionReadback";
import { searchHitRange } from "../../../packages/record/search-snippet";
import { graphemes, searchSnippet } from "./highlight";
import type { RecordSummary } from "../backendTypes";
import { appendTurn, audioSource, sessionSource, type SpokenTurn } from "./askText";

export type SearchHit = RecordSummary & {
  body?: string;
  search_snippet?: { before: string; match: string; after: string };
  participant_match?: { text: string; revision_id: string; line_index: number };
};
export type SearchRecord = RecordSummary & { snippet?: ReturnType<typeof searchSnippet>; passage?: SearchHit["participant_match"] };

const recordingMarker = /^\s*(?:\[\d\d:\d\d(?::\d\d)?\][ \t]*([^\[\]…：:]{1,24})|(我|对方(?: *\d+)?|其他人|说话人未确认))[：:]/;
const flatten = (text: string) => text.trim().replace(/\s+/gu, " ");
const screenSources = new Set(["mac.screen", "windows.screen"]);
const lineBreak = /[\n\r\u0085\u2028\u2029]/u;

function lineAt(text: string, at: number) {
  let start = at;
  while (start > 0 && !lineBreak.test(text[start - 1])) start--;
  let end = at;
  while (end < text.length && !lineBreak.test(text[end])) end++;
  return text.slice(start, end);
}

function spokenTurns(raw: string, source: string, record: SearchHit) {
  const turns: SpokenTurn[] = [];
  if (sessionSource(source)) {
    const session = sessionReadback({ ...record, body: raw });
    if (session.turns.length) appendTurn(turns, null, flatten(session.lead));
    for (const { role, text } of session.turns) appendTurn(turns, role, flatten(text));
  } else if (audioSource(source)) {
    let marked = false;
    for (const line of raw.split(/\r?\n/u)) {
      const marker = line.match(recordingMarker);
      marked ||= !!marker;
      if (marker) appendTurn(turns, marker[1] ?? marker[2], flatten(line.slice(marker[0].length)));
      else appendTurn(turns, turns.at(-1)?.speaker ?? null, flatten(line));
    }
    if (!marked) return [];
  }
  return turns.map(turn => turn.text);
}

export function withoutSpeakerMarkers(raw: string, source: string, clippedStart = false, clippedEnd = false, startsAtBody = !clippedStart) {
  if (sessionSource(source)) {
    let text = raw.replace(!startsAtBody ? /(?<=\n\n)\[(?:我|AI)\] /g : /(?:^|(?<=\n\n))\[(?:我|AI)\] /g, "");
    if (clippedStart) text = text.replace(/^…(?:AI|I|我)?\][ \t]+/, "…");
    if (clippedEnd) text = text.replace(/(?<!\S)\[(?:A|AI|我)…$/, "…");
    return text;
  }
  if (audioSource(source)) {
    let text = raw.replace(!startsAtBody
      ? /(?<=\n)\[\d\d:\d\d:\d\d\][ \t]*[^\[\]…：:\r\n]+[：:][ \t]*/g
      : /^\[\d\d:\d\d:\d\d\][ \t]*[^\[\]…：:\r\n]+[：:][ \t]*/gm, "");
    if (clippedStart) text = text.replace(/^…\d\d:\d\d\][ \t]*(?:我|对方(?: *\d+)?|其他人|说话人未确认)[：:][ \t]*/, "…");
    if (clippedEnd) text = text.replace(/(?<!\S)\[\d\d:\d\d:\d{0,2}…$/, "…");
    return text;
  }
  return raw;
}

export function browsingSnippet(text: string) {
  const body = flatten(text);
  if (!body) return;
  let count = 0;
  for (const { index } of graphemes(body)) {
    if (++count > 120) return [{ text: body.slice(0, index) + "…", isMatch: false }];
  }
  return [{ text: body, isMatch: false }];
}

export function recordSnippet(record: SearchHit, query: string) {
  if (record.participant_match) {
    const text = record.participant_match.text;
    return searchSnippet(text, query) ?? browsingSnippet(text);
  }
  const extra = record.context?.extra;
  const source = extra?.conversation_line_correction || extra?.conversation_speaker_correction ? "mac.audio" : record.corrects ? "manual.correction" : record.source;
  const remote = record.search_snippet;
  // OCR lines often come from unrelated columns. Select the hit's line before flattening whitespace, as on the Mac.
  if (query && screenSources.has(record.source) && !record.corrects) {
    // A truncated remote excerpt has already lost the line breaks.
    if (record.body === undefined) return searchSnippet(record.title, query) ?? (remote && searchSnippet(remote.match, query));
    const hit = searchHitRange(record.body, query);
    return hit && searchSnippet(lineAt(record.body, hit.start), query);
  }
  const raw = record.body ?? (remote ? remote.before + remote.match + remote.after : "");
  if (!query && record.body !== undefined && sessionSource(source)) {
    // Keep the first prompt recognizable even when it is shorter than the answer.
    const { lead, turns } = sessionReadback({ ...record, body: raw });
    return browsingSnippet(turns.find(turn => turn.role === "我" && turn.text)?.text || lead || turns.find(turn => turn.text)?.text || raw);
  }
  const turns = query && record.body !== undefined ? spokenTurns(raw, source, record) : [];
  if (turns.length) {
    const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const phrase = fold(flatten(query));
    const first = turns.find(turn => fold(turn).includes(phrase));
    if (first) return searchSnippet(first, query, { spoken: true });
    for (const turn of turns) {
      const match = searchSnippet(turn, query, { spoken: true });
      if (match) return match;
    }
    // Keywords can hit different people, or match a speaker's name.
    if (searchSnippet(raw, query)) return browsingSnippet(turns.find(turn => turn.length >= 10) ?? turns[0]);
    return;
  }
  const body = withoutSpeakerMarkers(raw, source, !record.body && remote?.before.startsWith("…"), !record.body && remote?.after.endsWith("…"));
  if (!query) return browsingSnippet(body);
  return searchSnippet(body, query) ?? (record.context?.chat || raw !== body && searchSnippet(raw, query)
    ? browsingSnippet(body) : undefined);
}
