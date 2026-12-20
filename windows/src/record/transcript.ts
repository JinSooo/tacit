import { sameSource } from "../../../packages/record/conversation-reading";
import { speakerParts, splitLine, type SpeakerChoice } from "../../../packages/record/conversation-line";
import { displayParticipantLine, numberedParticipant } from "../../../packages/record/conversation-participant";
import { timedTranscriptRows, type PointSource, type ReadingSource, type Turn } from "../../../packages/record/conversation-transcript";
import { speakerDisplayName } from "../audioWords";
import type { ConversationDetail, ConversationRaw } from "../backendTypes";
import type { Lang } from "../i18n";

/** One line of a stored transcript. */
export interface TranscriptRow {
  source: PointSource;
  record: ConversationRaw;
  raw: string;
  clock?: number;
  /** What was said, without clock and speaker. */ text: string;
  /** The number of "对方 N" in this line. */ participant?: string;
  /** The name the user gave them. */ alias?: string;
  /** Where the line lies in the record's text. */ start: number;
  end: number;
}

export function originalRows(records: ConversationRaw[]) {
  return records.flatMap(record => {
    const timed = new Map(timedTranscriptRows(record.body, record.t_start, "android.audio").map(turn => [turn.line_index, turn]));
    let start = 0;
    return record.body.split("\n").map((raw, line_index): TranscriptRow => {
      const timing = timed.get(line_index), participant = numberedParticipant(raw);
      const row = {
        source: { record_id: record.id, revision_id: record.revision_id ?? record.id, line_index },
        record, raw, text: splitLine(raw).text, participant,
        alias: record.participant_aliases?.find(item => item.participant === participant)?.name ?? undefined,
        clock: timing?.clock && Number.isFinite(timing.at_ms) ? timing.at_ms : undefined,
        start, end: start + raw.length,
      };
      start = row.end + 1;
      return row;
    });
  });
}

export function rawCopy(detail: ConversationDetail) {
  return detail.records.map(record => record.body.split("\n").map(line => {
    const participant = numberedParticipant(line);
    const name = record.participant_aliases?.find(alias => alias.participant === participant)?.name;
    return name ? displayParticipantLine(line, name) : line;
  }).join("\n")).join("\n");
}

export function originalDisplay(row: TranscriptRow, lang: Lang) {
  const parts = speakerParts(row.raw);
  if (parts) return parts.head + (row.alias ?? speakerDisplayName(parts.label, lang)) + parts.tail;
  return lang === "en" ? row.raw.replace(/^(\[\d\d:\d\d:\d\d\]\s*)?其他人(?=[：:])/u, "$1Others") : row.raw;
}

export function speakerTitles(choices: SpeakerChoice[], lang: Lang) {
  const people = new Map<string, Set<string>>();
  for (const { speaker, name } of choices) {
    if (!name) continue;
    const speakers = people.get(name) ?? new Set<string>();
    speakers.add(speaker);
    people.set(name, speakers);
  }
  return choices.map(({ speaker, name }) => {
    const label = speakerDisplayName(speaker, lang);
    return !name ? label : people.get(name)!.size > 1 ? name + " · " + label : name;
  });
}

export const sourceKey = (source: PointSource) => JSON.stringify([source.record_id, source.revision_id, source.line_index]);

export const sourceRow = (rows: TranscriptRow[], source: PointSource) => rows.find(row => row.raw.trim() && sameSource(row.source, source));

/** Corrected names count only while they still fit their place exactly. */
export function spellings(turn: Turn) {
  let end = 0;
  return [...turn.spellings ?? []].sort((a, b) => a.start - b.start).filter(mark => {
    if (mark.start < end || mark.end <= mark.start || mark.end > turn.text.length || mark.end - mark.start !== mark.original.length) return false;
    end = mark.end;
    return true;
  });
}

function spokenText(turn: Turn) {
  return spellings(turn).reduceRight((text, mark) => text.slice(0, mark.start) + mark.original + text.slice(mark.end), turn.text);
}

export function clockText(ms: number) {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(ms);
}

export type AudioRange = { id: string; revision: string; from: number; to: number };
/** The longest stretch `conversation_audio_range` returns at once. */
const longest = 900_000;

/** A paragraph of the readable version, and what is known about where it came from. */
export interface Paragraph {
  /** The original lines behind it. */ rows: TranscriptRow[];
  /** Its sound, up to the next paragraph. Empty when the start of either is uncertain. */ audio: AudioRange[];
  /** When each of its sentences starts, if that is certain for all of them. */ cues: { at: number; source: ReadingSource }[];
}

export function paragraphs({ turns, records }: Pick<ConversationDetail, "turns" | "records">, rows: TranscriptRow[]): Paragraph[] {
  const read = turns.map(turn => {
    const text = spokenText(turn), at = Date.parse(turn.at);
    const lines = (turn.sources ?? []).flatMap(source => {
      const row = sourceRow(rows, source);
      return row ? [{ source, row, exact: text.slice(source.start, source.end) === row.text.trim() }] : [];
    });
    const complete = lines.length > 0 && lines.length === turn.sources?.length;
    return { at, lines, complete, anchored: complete && lines[0]!.row.clock === at && lines[0]!.source.start === 0 && lines[0]!.exact };
  });
  const spans = records.map(record => ({ record, from: Date.parse(record.t_start), to: Date.parse(record.t_end ?? "") })).sort((a, b) => a.from - b.from);
  const end = Math.max(...spans.map(span => span.to));

  return read.map(({ at, lines, complete, anchored }, index): Paragraph => {
    const next = read[index + 1], to = next ? next.at : end;
    const known = anchored && (!index || read[index - 1]!.at < at) && (!next || next.anchored) && lines.every(line => line.row.clock !== undefined);
    const audio: AudioRange[] = [];
    let reached = -Infinity;
    for (const span of known ? spans : []) {
      let from = Math.max(span.from, at);
      const until = Math.min(span.to, to);
      if (from >= until) continue;
      // Two recordings of the same moment: what was heard in it would be a guess.
      if (from < reached) { audio.length = 0; break; }
      reached = until;
      for (; from < until; from += longest) {
        audio.push({ id: span.record.id, revision: span.record.revision_id ?? span.record.id, from, to: Math.min(from + longest, until) });
      }
    }
    const ordered = complete && lines.length > 1 && lines.every((line, i) => line.exact && line.row.clock !== undefined && line.row.clock < to
      && (i ? line.row.clock > lines[i - 1]!.row.clock! && line.source.start >= lines[i - 1]!.source.end : line.row.clock === at));
    return { rows: lines.map(line => line.row), audio, cues: ordered ? lines.map(line => ({ at: line.row.clock!, source: line.source })) : [] };
  });
}
