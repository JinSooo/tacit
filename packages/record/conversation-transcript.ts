export interface ReadingSpelling { start: number; end: number; original: string }
export interface PointSource { record_id: string; revision_id: string; line_index: number }

export interface Line { at_ms: number; label: string; text: string; clock?: string; speaker_id?: string | null }

type TranscriptTurn = Pick<Line, "label" | "text" | "clock">;

function parseTimedTurn(raw: string): TranscriptTurn | null {
  // A stored speaker label may end with either colon; any other name keeps the full-width one it was written with.
  const line = /^\[(\d\d:\d\d:\d\d)\]\s*(?:(我|对方(?:[ \t\u3000]*[0-9]+)?)[ \t\u3000]*[：:]|([^：]+)：)(.*)$/u.exec(raw);
  return line ? { clock: line[1]!, label: (line[2] ?? line[3]!).trim(), text: line[4]!.trim() } : null;
}

export type IndexedTranscriptTurn = TranscriptTurn & {
  line_index: number;
  continuations?: { line_index: number; text: string }[];
};

export function transcriptRows(body: string, android: boolean): IndexedTranscriptTurn[] {
  const turns: IndexedTranscriptTurn[] = [];
  for (const [line_index, raw] of body.split("\n").entries()) {
    const text = raw.trim();
    const timed = parseTimedTurn(text);
    if (timed) { turns.push({ ...timed, line_index }); continue; }
    if (!android) continue;
    const line = /^(我|对方(?:\s*\d+)?)[：:](.*)$/u.exec(text);
    if (line) turns.push({ label: line[1]!, text: line[2]!.trim(), line_index });
    else if (text && turns.length) {
      const turn = turns.at(-1)!;
      (turn.continuations ??= []).push({ line_index, text });
      turn.text += `\n${text}`;
    }
  }
  return turns;
}

export function parseAndroidTranscript(body: string): TranscriptTurn[] {
  return transcriptRows(body, true).map(({ line_index: _, continuations: _continuations, ...turn }) => turn);
}

export function timedTranscriptRows(body: string, t_start: string, source?: string) {
  const start = Date.parse(t_start);
  const m = /^(\d{4}-\d\d-\d\d)T(\d\d:\d\d:\d\d)(?:\.\d+)?(Z|[+-]\d\d:\d\d)$/.exec(t_start);
  return transcriptRows(body, source === "android.audio").map(turn => {
    // 旧 Android 话轮没有逐句时间，仍引用片段起点。
    let at = m && turn.clock ? Date.parse(`${m[1]}T${turn.clock}${m[3]}`) : start;
    if (Number.isFinite(start) && at < start - 60_000) at += 86_400_000;
    return { ...turn, at_ms: Number.isFinite(at) ? at : start };
  });
}

/** 采集端写的正文每行是"[HH:MM:SS] 说话人：内容"，时间是本地钟点；跨过午夜的行算到第二天。 */
export function parseTranscript(body: string, t_start: string, source?: string): Line[] {
  return timedTranscriptRows(body, t_start, source).map(({ line_index: _, continuations: _continuations, ...turn }) => turn);
}

const FILLER = /^(嗯|啊|哦|噢|呃|额|唉|哎|诶|欸|嘿|喂|哈|呀|yeah|yes|yep|oh|ok|okay|hello|hi|hey|wei|uh|um|hmm|mm|bye)+$/i;
const EN_HESITATION = /^(?:uh+|um+|hmm+|mm+)$/i;
// A reply can reverse the preceding speaker's proposal. Preserve it in both the
// readable conversation and the evidence fed to the summary.
const shortReply = /^(?:[不没沒无無别別否行好对是能要错]|可以|同意|反对|拒绝|确认|确定|取消|暂停|等等|明天|今天|现在|[不没沒別别未无無]\p{Script=Han}|[零〇一二两三四五六七八九十百千万]+|[+-]?\d+(?:[.,]\d+)?%?|yes|no|not|ok|okay)$/iu;
function isShortReply(line: Line, previous?: Line) {
  const reply = line.text.trim().replace(/[。！？!?.,，、；;]+$/u, "");
  if (shortReply.test(reply) || /^[A-Z]{2,5}$/.test(reply)) return true;
  // An answer such as “周六” or “六箱” has meaning only in the preceding question.
  return previous !== undefined && line.at_ms - previous.at_ms <= 60_000 &&
    (previous.label !== line.label || previous.speaker_id !== line.speaker_id) &&
    /[?？]\s*$/u.test(previous.text) && /^\p{Script=Han}{1,2}$/u.test(reply) && !FILLER.test(reply);
}
/** 识别噪声：语气词、一两个字的碎片、夹在中文里的假名（背景声被认成日语）。 */
export function isNoise(text: string, { cjkMajority = true }: { cjkMajority?: boolean } = {}): boolean {
  const t = text.replace(/[\s\p{P}\p{S}]/gu, "");
  if (!cjkMajority) {
    const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
    return !words.length || words.every(word => EN_HESITATION.test(word));
  }
  if (t.length <= 2) return true;
  if (FILLER.test(t)) return true;
  // 中文对话里单独冒出的一个短英文词（"The."），多半是背景声被认成了英文。
  if (/^[A-Za-z]{1,5}$/.test(text.trim().replace(/[\p{P}\p{S}]+$/gu, ""))) return true;
  return /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(t) && t.replace(/[\p{Script=Hiragana}\p{Script=Katakana}ー]/gu, "").length <= 3;
}

export interface ReadingSource extends PointSource { start: number; end: number }
export interface Turn { at: string; speaker: string; text: string; sources?: ReadingSource[]; spellings?: ReadingSpelling[]; named_participant?: true }

export function readableLines<T extends Line & { alias?: string; participant?: string; relistened?: boolean }>(lines: T[], name: (label: string, speakerId?: string | null) => string, keepShortMeaning?: (text: string) => boolean) {
  const kept: (T & { speaker: string })[] = [];
  const norm = (s: string) => s.replace(/[\s\p{P}\p{S}]/gu, "");
  let cjk = 0, letters = 0;
  for (const { text } of lines) {
    for (const letter of text.match(/\p{L}/gu) ?? []) {
      letters++;
      if (/[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/u.test(letter)) cjk++;
    }
  }
  const cjkMajority = cjk > letters / 2;
  for (const l of lines.slice().sort((a, b) => a.at_ms - b.at_ms)) {
    // Cross-device matching has its own short-line policy and echo tolerance.
    const reply = !keepShortMeaning && isShortReply(l, kept.at(-1));
    if (!l.relistened && !reply && isNoise(l.text, { cjkMajority }) && !keepShortMeaning?.(l.text)) continue;
    const n = norm(l.text);
    const speaker = reply ? l.alias ?? name(l.label, l.speaker_id) : undefined;
    // Two people can both say "no". Even one person can answer two different
    // questions within ten seconds. Only suppress an immediate duplicate reply.
    let duplicate = false;
    for (let i = kept.length - 1; i >= 0; --i) {
      const k = kept[i]!;
      if (l.at_ms - k.at_ms > 10_000) break;
      if (reply && (k.speaker !== speaker || k.at_ms !== l.at_ms)) break;
      if (norm(k.text) === n && (!l.participant || !k.participant || l.participant === k.participant)) {
        duplicate = true;
        break;
      }
      if (reply) break;
    }
    if (!duplicate) kept.push({ ...l, speaker: speaker ?? l.alias ?? name(l.label, l.speaker_id) });
  }
  return { kept, cjkMajority };
}

export function sameSpeakerTurn(speaker: string, last: number, next: { speaker: string; at_ms: number }) {
  return speaker === next.speaker && next.at_ms - last <= 60_000;
}

export type ReadingLine = Line & {
  source?: PointSource;
  alias?: string;
  participant?: string;
  continuations?: IndexedTranscriptTurn["continuations"];
  relistened?: boolean;
};

function readingSources(line: ReadingLine, start: number): ReadingSource[] {
  if (!line.source) return [];
  const first = line.text.split("\n", 1)[0]!;
  const sources = first ? [{ ...line.source, start, end: start + first.length }] : [];
  let offset = start + first.length;
  for (const part of line.continuations ?? []) {
    offset += 1; // The continuation follows an LF retained in the readable text.
    sources.push({ ...line.source, line_index: part.line_index, start: offset, end: offset + part.text.length });
    offset += part.text.length;
  }
  return sources;
}

/** 去噪、去掉两路录到的同一句（回声），同一个人一分钟内接着说的合成一段。 */
export function readableTurns(
  lines: ReadingLine[], name: (label: string, speakerId?: string | null) => string,
  participant?: (line: ReadingLine & { speaker: string }) => string | undefined,
): Turn[] {
  const { kept, cjkMajority } = readableLines(lines, name);
  const out: (Turn & { last: number; participant: string | undefined; count: number })[] = [];
  for (const k of kept) {
    const key = participant ? participant(k) : k.speaker;
    const prev = out.at(-1);
    // Limit the reading unit, never truncate or split an utterance. Its source and
    // audio clock must still refer to the beginning of a real line.
    const separator = !prev ? "" : cjkMajority
      ? (/[。！？!?…,，、；;：:]$/.test(prev.text) ? "" : "，")
      : (/[.!?…,;:]$/.test(prev.text) ? " " : ", ");
    if (prev && key !== undefined && prev.participant === key && sameSpeakerTurn(prev.speaker, prev.last, k)
        && prev.count < 6 && prev.text.length + separator.length + k.text.length <= 120) {
      prev.sources?.push(...readingSources(k, prev.text.length + separator.length));
      prev.text += separator + k.text;
      prev.last = k.at_ms;
      prev.count++;
    } else {
      const sources = k.source ? readingSources(k, 0) : undefined;
      out.push({ at: new Date(k.at_ms).toISOString(), speaker: k.speaker, text: k.text,
        ...(sources === undefined ? {} : { sources }), ...(k.alias ? { named_participant: true } : {}),
        last: k.at_ms, participant: key, count: 1 });
    }
  }
  return out.map(({ last: _, participant: _key, count: _count, ...t }) => t);
}

