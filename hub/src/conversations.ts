import { createHash } from "node:crypto";
import { currentNameSpellings, spellReadableTurn, type NameSpelling, type ReadingSpelling, type SpellingLine } from "./conversation-name-spelling.ts";
import { newestCorrection, privateLineage } from "./record-catalog.ts";
import type { HubDB, StoredRecord } from "./db.ts";
import { InputError } from "./input-error.ts";
import { AUDIO_SOURCES, audioDeviceGroup, audioEquivalentDevices, isLocalMacAudio, recordDeviceFilter, sourceList } from "./record-sources.ts";
import type { Lang } from "../../packages/i18n/language.ts";
import { speakerDisplayName } from "./i18n/speakers.ts";
import { matchingAliasRevisions, numberedParticipant, participantAliases, participantAliasRevisions, participantScope } from "./conversation-participant-alias.ts";
import { previousLineEdits } from "./conversation-line-correction.ts";
import { speechUnits } from "./i18n/units.ts";
import conversationSummary from "./distill/prompts/conversation-summary.json";
import { anyExcludedRoots, distillExclusionPrefix } from "./distill/segment-exclusion.ts";
import type { AudioMatchRoot, AudioMatchScene, AudioMatchSource } from "./audio-match.ts";
import { conversationRelistenReading, ownsRelistenAudio, relistenRecordID, relistenRoot } from "./conversation-relisten.ts";
import { WireError } from "./devices/envelope.ts";
import { localDateString } from "./local-date.ts";
import { referencedOwners } from "./distill/evidence-index.ts";

/**
 * 一场对话常被静音切成几条记录，按规则合成一组；
 * 转写原文按人合并、去掉识别噪声；每组另存一段模型写的总结。记录本身不改（docs/rules/audio.md）。
 */

export const conversationSchema = `
CREATE TABLE IF NOT EXISTS conversation_summaries(id TEXT PRIMARY KEY,record_ids TEXT NOT NULL,title TEXT NOT NULL,summary TEXT NOT NULL,points TEXT NOT NULL,created_at TEXT NOT NULL);
PRAGMA user_version=7;
`;
/** 转写里每句是谁、是不是扬声器声音：采集端按新规则重认后另存，记录本身不改（docs/design.md 3.4：归属关系另存一张表）。at 是正文里的 HH:MM:SS。 */
export const lineSchema = `
CREATE TABLE IF NOT EXISTS conversation_lines(conversation_ref TEXT NOT NULL,at TEXT NOT NULL,speaker_id TEXT,hidden INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(conversation_ref,at));
PRAGMA user_version=8;
`;

/** Cut an overlong utterance at a sentence end when one falls in the second half. */
function splitSummaryText(text: string, budget: number): string[] {
  const points = Array.from(text);
  if (points.length <= budget) return [text];
  const parts: string[] = [];
  for (let start = 0; start < points.length;) {
    let end = Math.min(start + budget, points.length);
    if (end < points.length) {
      for (let i = end; i > start + Math.floor(budget / 2); i--) {
        if (/[。！？!?.\n]/u.test(points[i - 1]!)) { end = i; break; }
      }
    }
    parts.push(points.slice(start, end).join(""));
    start = end;
  }
  return parts;
}

type SummaryLine = { text: string; source: PointSource };
type SummaryTurn = { label: string; lines: SummaryLine[] };

const lineDigits = conversationSummary.lineDigits;
const lineNumberToken = new RegExp(`(?:#\\d+)?[${lineDigits}]`, "gu");
// Transcript text must not look like numbering: a spoken "#42" would otherwise become the prefix of the next marker.
// Only a sign followed by digits can read as a prefix, so "C#" and "#release" reach the model unchanged.
const escapeLineDigits = (text: string) => text.replace(new RegExp(`[${lineDigits}]`, "gu"), digit => `(${lineDigits.indexOf(digit)})`)
  .replace(/#(?=[ \u3000]*[0-9])/gu, "＃");
const linePrefix = (number: number) => `#${Math.floor(number / 10)}`;

/** A removed prefix could change the meaning of later digits. Keep references only if the numbering survived redaction. */
export function summaryNumberingIntact(text: string, redacted: string): boolean {
  return JSON.stringify(text.match(lineNumberToken)) === JSON.stringify(redacted.match(lineNumberToken));
}

/** Pack whole turns, numbering their utterances globally before selecting which chunks to send. */
export function summaryChunks(turns: SummaryTurn[], budget = conversationSummary.rules.transcriptChars) {
  const chunks: { text: string; sources: Map<number, PointSource>; spellings: Map<number, SpellingLine> }[] = [];
  let rows: string[] = [], size = 0, next = 1;
  let sources = new Map<number, PointSource>();
  let spellings = new Map<number, SpellingLine>();
  const flush = () => {
    if (rows.length) chunks.push({ text: rows.join("\n"), sources, spellings });
    rows = [];
    sources = new Map();
    spellings = new Map();
    size = 0;
  };
  const count = (text: string) => Array.from(text).length;
  // Each fragment consumes at least one character, so this also bounds the longest number prefix.
  const markerRoom = String(turns.reduce((sum, turn) => sum + turn.lines.reduce((n, line) => n + line.text.length, 0), 0)).length + 2;
  for (const turn of turns) {
    const label = Array.from(escapeLineDigits(turn.label)).slice(0, Math.floor(budget / 2)).join("");
    const labelSize = count(label);
    let row = "", rowSize = 0;
    let rowSources: [number, PointSource, string, string][] = [];
    const leadingPrefix = (number: number) => number % 10 === 0 ? "" : linePrefix(number);
    const append = () => {
      if (!rowSources.length) return;
      const prefix = leadingPrefix(rowSources[0]![0]);
      if (rows.length && size + rowSize + labelSize + 1 > budget) flush();
      rows.push(label + (rows.length ? "" : prefix) + row);
      size += labelSize + rowSize + (rows.length === 1 ? prefix.length : 1);
      for (const [number, source, text, promptText] of rowSources) {
        sources.set(number, source);
        spellings.set(number, { source, text, promptText });
      }
      row = "";
      rowSize = 0;
      rowSources = [];
    };
    for (const line of turn.lines) {
      const clean = escapeLineDigits(line.text);
      for (const part of splitSummaryText(clean, Math.max(1, budget - labelSize - markerRoom))) {
        const number = next++;
        const marked = (number % 10 === 0 ? linePrefix(number) : "") + lineDigits[number % 10]! + part;
        const length = count(marked);
        if (rowSources.length && labelSize + leadingPrefix(rowSources[0]![0]).length + rowSize + length > budget) append();
        row += marked;
        rowSize += length;
        rowSources.push([number, line.source, line.text, part]);
      }
    }
    append();
  }
  flush();
  const total = chunks.length, cap = conversationSummary.rules.maxChunks;
  const indexes = total <= cap ? chunks.map((_, i) => i)
    : Array.from({ length: cap }, (_, i) => Math.floor(i * (total - 1) / (cap - 1)));
  const units = speechUnits(summaryBody(turns.flatMap(turn => turn.lines)));
  const pointLimit = 2 + conversationSummary.rules.pointLimitThresholds.filter(threshold => units >= threshold).length;
  return { chunks: indexes.map(i => ({ index: i + 1, ...chunks[i]! })), total, omitted: total > cap, pointLimit };
}

/** 采集端重认的结果整段替换。同一秒有两段时，以认出了人、不是扬声器声音的为准。 */
export function saveLines(db: HubDB, ref: string, lines: { at: string; speaker_id: string | null; hidden: boolean }[]) {
  db.db.prepare("DELETE FROM conversation_lines WHERE conversation_ref=? AND length(at)=8").run(ref);
  const best = new Map<string, { speaker_id: string | null; hidden: boolean }>();
  for (const l of lines) {
    const prev = best.get(l.at);
    const score = (x: { speaker_id: string | null; hidden: boolean }) => (x.hidden ? 0 : 2) + (x.speaker_id ? 1 : 0);
    if (!prev || score(l) > score(prev)) best.set(l.at, l);
  }
  const insert = db.db.prepare("INSERT INTO conversation_lines VALUES(?,?,?,?)");
  for (const [at, l] of best) insert.run(ref, at, l.speaker_id, Number(l.hidden));
  // 认人变了，这段对话的总结按新的写法重写。
  for (const r of db.db.prepare(`SELECT id FROM records WHERE source IN (${sourceList(AUDIO_SOURCES)}) AND source_ref=?`).all(ref) as { id: string }[]) removeSummariesOf(db, r.id);
  return best.size;
}

export type LineRole = "self" | "other";
type IndexedLineRole = { at: string; line_index: number; role: LineRole };

// Keep the clock-only keys for older clients. Indexed keys are scoped to the original record.
function lineRoleKey(recordId: string, index: number, at: string, role: LineRole) {
  return `${recordId}/${index}/${at}/${role}`;
}

export function saveLineRoles(db: HubDB, ref: string, recordId: string, lines: IndexedLineRole[]) {
  const prefix = recordId + "/";
  db.db.prepare("DELETE FROM conversation_lines WHERE conversation_ref=? AND substr(at,1,?)=?").run(ref, prefix.length, prefix);
  const insert = db.db.prepare("INSERT INTO conversation_lines VALUES(?,?,NULL,0)");
  for (const line of lines) insert.run(ref, lineRoleKey(recordId, line.line_index, line.at, line.role));
  removeSummariesOf(db, recordId);
  return lines.length;
}

/** 相邻两条对话记录间隔不超过它，且同在一个会议软件里（或都不在会议里），算同一场对话。 */
export const CONVERSATION_GAP_MS = conversationSummary.rules.gapMs;
/** 转写整理后不到这么多语音单位的不总结，看原文就够了。 */
export const SUMMARY_MIN_CHARS = conversationSummary.rules.minSpeechUnits;
export const meetsSummaryMinimum = (text: string) => speechUnits(text) >= SUMMARY_MIN_CHARS;
export const SUMMARY_MAX_POINTS = conversationSummary.zh.schema.properties.points.maxItems;

function summaryBody(lines: { text: string }[]): string {
  return lines.map(line => line.text).join("\n");
}

export interface AudioRow { id: string; start_ms: number; end_ms: number; app: string | null; private: boolean; device?: string; source?: string }
export interface ConversationGroup { id: string; record_ids: string[]; start_ms: number; end_ms: number; app: string | null; private: boolean; device?: string }

/** 在同一设备和来源内，按会议软件和间隔连成一场。 */
export function groupConversations(rows: AudioRow[], normalizeDevice?: (device: string | undefined) => string | undefined): ConversationGroup[] {
  const sorted = rows.slice().sort((a, b) => a.start_ms - b.start_ms || a.id.localeCompare(b.id));
  const out: ConversationGroup[] = [];
  const latest = new Map<string, ConversationGroup>();
  for (const r of sorted) {
    const key = JSON.stringify([normalizeDevice ? normalizeDevice(r.device) : r.device, r.source]);
    const g = latest.get(key);
    if (g && g.app === r.app && r.start_ms - g.end_ms <= CONVERSATION_GAP_MS) {
      g.record_ids.push(r.id); g.end_ms = Math.max(g.end_ms, r.end_ms); g.private ||= r.private;
    } else {
      const group: ConversationGroup = { id: r.id, record_ids: [r.id], start_ms: r.start_ms, end_ms: r.end_ms, app: r.app, private: r.private, ...(r.device === undefined ? {} : { device: r.device }) };
      out.push(group);
      latest.set(key, group);
    }
  }
  return out;
}

export interface Line { at_ms: number; label: string; text: string; clock?: string; speaker_id?: string | null }

type TranscriptTurn = Pick<Line, "label" | "text" | "clock">;

function parseTimedTurn(raw: string): TranscriptTurn | null {
  // A stored speaker label may end with either colon; any other name keeps the full-width one it was written with.
  const line = /^\[(\d\d:\d\d:\d\d)\]\s*(?:(我|对方(?:[ \t\u3000]*[0-9]+)?)[ \t\u3000]*[：:]|([^：]+)：)(.*)$/u.exec(raw);
  return line ? { clock: line[1]!, label: (line[2] ?? line[3]!).trim(), text: line[4]!.trim() } : null;
}

type IndexedTranscriptTurn = TranscriptTurn & {
  line_index: number;
  continuations?: { line_index: number; text: string }[];
};

function transcriptRows(body: string, android: boolean): IndexedTranscriptTurn[] {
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

function timedTranscriptRows(body: string, t_start: string, source?: string) {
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

function readableLines<T extends Line & { alias?: string; participant?: string; relistened?: boolean }>(lines: T[], name: (label: string, speakerId?: string | null) => string, keepShortMeaning?: (text: string) => boolean) {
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

function sameSpeakerTurn(speaker: string, last: number, next: { speaker: string; at_ms: number }) {
  return speaker === next.speaker && next.at_ms - last <= 60_000;
}

type ReadingLine = Line & {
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

interface SpeakerRow { id: string; label: string; name: string | null; is_me: number; status: string; merged_into: string | null }

/**
 * 转写时写进正文的是当时的叫法：确认过的名字、"我"、还没确认的编号或"未知说话人"。
 * 编号按现在的状态换：已确认的换成名字，被并走的跟到并入的那个人，其余按出场顺序叫"对方 1""对方 2"。
 */
export function speakerNamer(db: Pick<HubDB, "db">) {
  const rows = db.db.prepare("SELECT id,label,name,is_me,status,merged_into FROM speakers").all() as SpeakerRow[];
  const byLabel = new Map(rows.map(r => [r.label, r])), byId = new Map(rows.map(r => [r.id, r]));
  const resolve = (r: SpeakerRow): SpeakerRow => {
    for (let i = 0; i < 10 && r.status === "merged" && r.merged_into && byId.has(r.merged_into); i++) r = byId.get(r.merged_into)!;
    return r;
  };
  const speakerRow = (label: string, speakerId?: string | null) => {
    const row = speakerId ? byId.get(speakerId) : byLabel.get(label);
    return row ? resolve(row) : undefined;
  };
  return () => {
    const others = new Map<string, string>();
    const other = (key: string) => { if (!others.has(key)) others.set(key, `对方 ${others.size + 1}`); return others.get(key)!; };
    const name = (label: string, speakerId?: string | null) => {
      const byIdRow = speakerId ? byId.get(speakerId) : undefined;
      // 采集端认不出是谁的短句写成不带编号的"对方"，这里也不给它编号（2026-12-06）。
      const unnumbered = label === "对方";
      // 认出"我"以后别人的声音会删掉（AudioStore.forgetOthers），留下的 id 只说明是同一场里的同一个对方。
      if (speakerId && !byIdRow) return unnumbered ? label : other(`id:${speakerId}`);
      if (byIdRow) {
        const r = resolve(byIdRow);
        if (r.is_me) return "我";
        if (r.name && r.status === "confirmed") return r.name;
        return unnumbered ? label : other(r.id);
      }
      if (label === "我") return "我";
      if (label === "未知说话人") return "其他人";
      const row = byLabel.get(label);
      // 说话人已被删掉（例如对话删除时）只剩编号：同样按"对方"编号，确认过的名字原样保留。
      if (!row) return /^说话人 [A-Z]+$/.test(label) ? other(label) : label;
      const r = resolve(row);
      if (r.is_me) return "我";
      if (r.name && r.status === "confirmed") return r.name;
      return other(r.id);
    };
    return Object.assign(name, { participant(label: string, speakerId?: string | null) {
      const row = speakerRow(label, speakerId);
      if (row?.is_me || label === "我") return "self";
      if (row || speakerId) return `speaker:${row?.id ?? speakerId}`;
      if (/^说话人 [A-Z]+$/.test(label)) return `label:${label}`;
      return undefined;
    } });
  };
}

interface RecordRow { id: string; t_start: string; t_start_ms: number; t_end: string | null; context: string | null; sensitivity: string; body: string }
type AudioMetaRow = Omit<RecordRow, "body"> & { source: string; device: string; version_id: string };

function appOf(context: string | null): string | null {
  if (!context) return null;
  try { const app = (JSON.parse(context) as { app?: unknown }).app; return typeof app === "string" && app ? app : null; } catch { return null; }
}
const crossDeviceSources = new Set<string>(["mac.audio", "android.audio"]);
function audioRows(db: HubDB["db"], from: number, to: number, sources: Set<string>, deviceClause: string, deviceArgs: string[]): AudioMetaRow[] {
  return db.prepare<[number, number, ...string[]], AudioMetaRow>(`SELECT r.id,r.source,r.device,r.t_start,r.t_start_ms,r.t_end,r.context,
    COALESCE(c.id,r.id) AS version_id,
    CASE WHEN r.sensitivity='private' OR ${privateLineage('c.id')} THEN 'private' ELSE COALESCE(c.sensitivity,r.sensitivity) END AS sensitivity
    FROM records r
    LEFT JOIN records c ON c.id=${newestCorrection('r.id')}
    WHERE r.source IN (${sourceList(sources)}) AND r.t_start_ms>=? AND r.t_start_ms<=?${deviceClause}
    ORDER BY r.t_start_ms,r.id`).all(from, to, ...deviceArgs);
}
const toAudio = (r: AudioMetaRow): AudioRow => ({ id: r.id, source: r.source, device: r.device, start_ms: r.t_start_ms, end_ms: Math.max(r.t_start_ms, r.t_end ? Date.parse(r.t_end) || r.t_start_ms : r.t_start_ms), app: appOf(r.context), private: r.sensitivity === "private" });

function groupedAudio(db: HubDB["db"], from: number, to: number, sources: Set<string>, deviceClause = "", deviceArgs: string[] = []) {
  const pad = 4 * 3600_000;
  const rows = audioRows(db, from - pad, to + pad, sources, deviceClause, deviceArgs);
  // The shared device identity lookup uses only the SQL handle.
  const deviceGroup = audioDeviceGroup({ db } as HubDB);
  const groups = groupConversations(rows.map(toAudio), deviceGroup)
    .filter(g => g.end_ms >= from && g.start_ms <= to);
  return { rows, groups, deviceGroup };
}

/** 范围内的对话分组。范围两头各多读一段，免得把跨边界的一场切开。 */
export function conversationsIn(db: HubDB, from: number, to: number, device?: string, matchDeviceGroup = false): ConversationGroup[] {
  let deviceClause = "";
  let deviceArgs: string[] = [];
  if (device) {
    if (matchDeviceGroup) {
      deviceClause = ` AND ${recordDeviceFilter(device)}`;
      deviceArgs = [device];
    } else {
      deviceArgs = audioEquivalentDevices(db, device);
      deviceClause = deviceArgs.length === 1 ? " AND r.device=?" : ` AND r.device IN (${deviceArgs.map(() => "?").join(",")})`;
    }
  }
  return groupedAudio(db.db, from, to, AUDIO_SOURCES, deviceClause, deviceArgs).groups;
}

/**
 * Apply what was written after transcription: confirmed per-line roles (original version only),
 * hidden lines and speaker reassignments. Provisional meeting self labels apply only when passed.
 */
function visibleRecordLines<T extends { clock?: string; label: string; speaker_id?: string | null }>(
  db: HubDB["db"], record: { id: string; source: string; source_ref: string | null }, original: boolean,
  lines: T[], lineIndex: (line: T) => number, temporarySelf: ReadonlySet<string> = new Set(),
  relabeled: ReadonlySet<number> = new Set()): T[] {
  if (record.source === "android.audio") return lines;
  const overrides = new Map(db.prepare<[string], { at: string; speaker_id: string | null; hidden: number }>(
    "SELECT at,speaker_id,hidden FROM conversation_lines WHERE conversation_ref=?").all(record.source_ref ?? "").map(o => [o.at, o]));
  // Once the user changed a speaker, this recording's written labels say who is who. A voice id stored for a
  // clock still names "我" or a confirmed person, but no longer renumbers "对方 N" by order of appearance:
  // that order changed with the correction, and the numbers would no longer match the text. Old spellings such
  // as "对方01" read as the person the number names.
  const known = relabeled.size ? knownVoices(db) : undefined;
  const written = (label: string) => known ? label.replace(/^对方[ \t\u3000]*0*([0-9]+)$/u, "对方 $1") : label;
  const roleOf = (line: T, clock: string) => original && (["self", "other"] as const)
    .find(role => overrides.has(lineRoleKey(record.id, lineIndex(line), clock, role)));
  // A line changed to a numbered "对方 N" takes the voice that "我" or a confirmed name was given on that
  // number's visible, unchanged lines, but only when every one of them names the same voice. "我" and a bare
  // "对方" are what the user chose and never borrow a voice; hidden lines are not evidence.
  const numbered = /^对方 [0-9]+$/u;
  const voices = new Map<string, string | null>();
  if (known) for (const line of lines) {
    if (!line.clock || relabeled.has(lineIndex(line)) || roleOf(line, line.clock)) continue;
    const o = overrides.get(line.clock), label = written(line.label);
    if (o?.hidden || !numbered.test(label)) continue;
    const voice = known(o?.speaker_id) ?? null;
    voices.set(label, voices.has(label) && voices.get(label) !== voice ? null : voice);
  }
  return lines.flatMap(line => {
    const clock = line.clock;
    if (relabeled.has(lineIndex(line))) {
      if (clock && overrides.get(clock)?.hidden) return [];
      const label = written(line.label);
      return [{ ...line, label, speaker_id: voices.get(label) ?? undefined }];
    }
    if (clock && original) {
      const role = roleOf(line, clock);
      if (role === "self") return [{ ...line, label: "我" }];
      if (role === "other") return [{ ...line, label: "对方" }];
      if (temporarySelf.has(`${lineIndex(line)}/${clock}`)) return [{ ...line, label: "我" }];
    }
    const o = clock ? overrides.get(clock) : undefined;
    if (o?.hidden) return [];
    if (known) return [{ ...line, label: written(line.label), speaker_id: known(o?.speaker_id) }];
    return [o?.speaker_id ? { ...line, speaker_id: o.speaker_id } : line];
  });
}

/** The voice an id resolves to, following merges, when it is "我" or a person with a confirmed name. */
function knownVoices(db: HubDB["db"]) {
  const rows = new Map(db.prepare<[], { id: string; is_me: number; name: string | null; status: string; merged_into: string | null }>(
    "SELECT id,is_me,name,status,merged_into FROM speakers").all().map(row => [row.id, row]));
  return (id: string | null | undefined) => {
    let row = id ? rows.get(id) : undefined;
    for (let i = 0; i < 10 && row?.status === "merged" && row.merged_into && rows.has(row.merged_into); i++) row = rows.get(row.merged_into);
    return row && (row.is_me === 1 || !!row.name && row.status === "confirmed") ? row.id : undefined;
  };
}

/** Match absolute clocks, including Mac recordings whose UTC offset changed mid-recording. */
function matchingLineTimes(lines: (IndexedTranscriptTurn & { at_ms: number })[], row: AudioMetaRow, endMs: number) {
  const startMs = Math.floor(row.t_start_ms / 1000) * 1000;
  const offset = (at: string | null) => at?.match(/(Z|[+-]\d\d:\d\d)$/)?.[0];
  const startOffset = offset(row.t_start), endOffset = offset(row.t_end);
  const inRoot = (at: number) => at >= startMs && at <= endMs;
  if (row.source === "android.audio" || !startOffset || !endOffset || startOffset === endOffset) {
    if (lines.some(line => line.clock && !inRoot(line.at_ms))) return null;
    return lines.map(line => line.clock ? line.at_ms : null);
  }
  // A Mac's written clock can cross a DST boundary. Resolve only if the root's
  // bounds and original order uniquely fix the UTC time of each line.
  const days = [...new Set([row.t_start.slice(0, 10), row.t_end!.slice(0, 10)])];
  const choices = lines.map(line => days.flatMap(day => [startOffset, endOffset]
    .map(zone => Date.parse(`${day}T${line.clock}${zone}`))).filter(inRoot).sort((a, b) => a - b));
  const earliest: number[] = [];
  for (const times of choices) {
    const next = times.find(at => at >= (earliest.at(-1) ?? startMs));
    if (next === undefined) return null;
    earliest.push(next);
  }
  let latest = endMs;
  for (let i = choices.length - 1; i >= 0; i--) {
    const next = choices[i]!.findLast(at => at <= latest);
    if (next === undefined || next !== earliest[i]) return null;
    latest = next;
  }
  return earliest;
}

/** Read physical scenes and effective utterances without initializing a writable Hub. */
export function readAudioMatchScenes(db: HubDB["db"], from: number, to: number): AudioMatchScene[] {
  const { rows, groups, deviceGroup } = groupedAudio(db, from, to, crossDeviceSources);
  const byId = new Map(rows.map(row => [row.id, row]));
  const material = db.prepare<[string, string, string], { body: string | null; source_ref: string | null; excluded: number }>(`
    SELECT r.source_ref,e.k IS NOT NULL AS excluded,
      CASE WHEN e.k IS NULL THEN v.body END AS body
    FROM records r JOIN records v ON v.id=?
    LEFT JOIN distill_state e ON e.k=? || r.id
    WHERE r.id=?`);
  const makeNamer = speakerNamer({ db });
  return groups.map(group => {
    const namer = makeNamer();
    const roots: AudioMatchRoot[] = group.record_ids.map(id => {
      const row = byId.get(id)!;
      const { start_ms: startMs, end_ms: endMs, private: isPrivate } = toAudio(row);
      const root = { rootId: id, versionId: row.version_id, startMs, endMs, turns: [] };
      if (isPrivate) return { ...root, private: true };
      const version = material.get(row.version_id, distillExclusionPrefix, id);
      if (version?.excluded) return { ...root, excluded: true };
      const body = version?.body;
      if (!body) return { ...root, unsupported: true };
      const parsed = timedTranscriptRows(body, row.t_start, row.source);
      const represented = parsed.reduce((count, line) => count + 1 + (line.continuations?.length ?? 0), 0);
      if (!parsed.length || (row.version_id !== id && represented !== body.split("\n").filter(line => line.trim()).length)) {
        return { ...root, unsupported: true };
      }
      // Timed corrections have one labeled utterance per line. Do not attach a
      // newly added, unlabeled paragraph to a timed utterance.
      if (row.version_id !== id && parsed.some(line => line.clock && line.continuations?.length)) return { ...root, unsupported: true };
      const times = matchingLineTimes(parsed, row, endMs);
      if (!times) return { ...root, unsupported: true };
      const lines = visibleRecordLines(db, { id, source: row.source, source_ref: version.source_ref }, row.version_id === id,
        parsed.map((line, index) => ({ ...line, atMs: times[index]!, speaker_id: undefined as string | undefined })), line => line.line_index);
      const cleaned = readableLines(lines.map(line => ({ ...line, at_ms: line.atMs ?? startMs })), namer, text =>
        /^(?:不|没|沒|无|無|别|別|不要|不能|否|no|not|never|[零〇一二两三四五六七八九十百千万]+|[+-]?\d+(?:[.,]\d+)*)$/iu
          .test(text.normalize("NFKC").trim().replace(/[。！？!?.,，、；;]+$/u, ""))).kept;
      return { ...root, turns: cleaned.map(line => ({
        atMs: line.atMs, speaker: line.speaker, text: line.text, lineIndex: line.line_index,
      })) };
    });
    const row = byId.get(group.id)!;
    return { id: group.id, device: deviceGroup(row.device) ?? row.device, source: row.source as AudioMatchSource, roots };
  });
}

/**
 * Lines of the effective version whose speaker the user corrected away from the transcribed one, and whether
 * per-line roles confirmed on the recording still apply: the version equals the recording, or it is reached from
 * the recording only through checked sentence and speaker edits, which keep line numbers and clocks.
 */
function lineEditState(db: HubDB, root: string, version: StoredRecord): { relabeled: ReadonlySet<number>; rolesApply: boolean } {
  if (version.id === root || version.body === db.stored(root)?.body) return { relabeled: new Set(), rolesApply: true };
  const edits = previousLineEdits(db, root, version);
  return { relabeled: new Set(edits.speaker_corrections.map(edit => edit.line_index)), rolesApply: edits.reaches_root };
}

function groupLines(db: HubDB, g: ConversationGroup, showTemporarySelf = false, applyRelisten = false) {
  const record = db.db.prepare<[string], { id: string; t_start: string; source: string; source_ref: string | null; context: string | null }>(
    "SELECT id,source,source_ref,t_start,context FROM records WHERE id=?");
  return g.record_ids.flatMap(id => {
    const r = record.get(id);
    const version = db.effective(id);
    if (!r || !version) return [];
    const scope = participantScope(db, id);
    const aliases = new Map(participantAliases(db, id, version.body, g.private && showTemporarySelf)
      .map(a => [a.participant, a.name]));
    const raw = version.body.split("\n");
    const relisten = applyRelisten && (r.source === "mac.audio" || r.source === "android.audio")
      ? conversationRelistenReading(db, r.id, version) : undefined;
    const results = relisten && new Map(relisten.lines.map(line => [line.line_index, line]));
    const lines = timedTranscriptRows(version.body, r.t_start, r.source).flatMap(({ line_index, ...line }) => {
      const result = results?.get(line_index);
      if (result && "collapsed" in result) return [];
      const n = numberedParticipant(raw[line_index] ?? "");
      return [{ ...line, ...(result ? { text: result.replacement, relistened: true } : {}),
        source: { record_id: id, revision_id: version.id, line_index },
        ...(n ? { participant: JSON.stringify([scope, n]), alias: aliases.get(n) ?? undefined } : {}) }];
    });
    const temporary: unknown = showTemporarySelf && r.source === "mac.audio" && r.context
      ? JSON.parse(r.context)?.extra?.temporary_self_lines : null;
    const temporarySelf = new Set(Array.isArray(temporary) ? temporary.filter(item => typeof item === "string") : []);
    const { relabeled, rolesApply } = lineEditState(db, id, version);
    return visibleRecordLines(db.db, r, rolesApply || !!relisten, lines, line => line.source.line_index, temporarySelf, relabeled);
  });
}

export function groupTurns(db: HubDB, g: ConversationGroup, applyRelisten = false): Turn[] {
  const name = speakerNamer(db)();
  return readableTurns(groupLines(db, g, true, applyRelisten), name, line => {
    if (line.participant) return line.participant;
    if (line.speaker === "我") return "self";
    if (line.label === "对方" || line.label === "未知说话人" || line.label === "其他人") return undefined;
    return name.participant(line.label, line.speaker_id)
      ?? (/^对方[ 　]*[0-9]+$/.test(line.label) ? `record:${line.source?.record_id}:${line.label}` : undefined);
  });
}

/** Use the same filtering as the display, but keep the individual utterances addressable. */
export function groupSummaryLines(db: HubDB, g: ConversationGroup, namer: ReturnType<ReturnType<typeof speakerNamer>>) {
  const { kept } = readableLines(groupLines(db, g), namer);
  // Keep the old display/filtering behavior for Android paragraphs. Give each surviving
  // continuation its own model number only after the paragraph has passed those filters.
  const utterances = kept.flatMap(({ continuations, ...line }) => continuations
    ? [
      { ...line, text: line.text.split("\n", 1)[0]! },
      ...continuations.map(({ text, line_index }) => ({ ...line, text, source: { ...line.source, line_index } })),
    ].filter(part => part.text)
    : [line]);
  return utterances.map((line, index) => {
    const prev = utterances[index - 1];
    return { ...line, startsTurn: !prev || prev.participant !== line.participant || !sameSpeakerTurn(prev.speaker, prev.at_ms, line) };
  });
}

export interface PointSource { record_id: string; revision_id: string; line_index: number }
export interface Summary { title: string; summary: string; points: string[]; point_sources?: PointSource[][]; name_spellings?: NameSpelling[] }
export type RootRevisions = Record<string, string>;
interface SummaryRow { record_ids: string; title: string; summary: string; points: string; point_sources: string | null; record_revisions: string | null; name_spellings: string | null; created_at: string }

// Keep the released Hub's six-column INSERT valid. The trigger also clears references when
// that Hub overwrites a summary, so old references cannot be attached to its new point text.
// Deleting a summary clears them by trigger too, so cleanup does not depend on foreign-key enforcement being on.
// A new row clears them as well: INSERT OR REPLACE fires neither UPDATE nor DELETE triggers by default, and a
// row left behind without its summary would otherwise block the next save for that conversation.
export const conversationPointSourcesSchema = `
CREATE TABLE IF NOT EXISTS conversation_point_sources(
  summary_id TEXT PRIMARY KEY NOT NULL REFERENCES conversation_summaries(id) ON DELETE CASCADE,
  point_sources TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS conversation_point_sources_clear_on_update
AFTER UPDATE ON conversation_summaries BEGIN
  DELETE FROM conversation_point_sources WHERE summary_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS conversation_point_sources_clear_on_delete
AFTER DELETE ON conversation_summaries BEGIN
  DELETE FROM conversation_point_sources WHERE summary_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS conversation_point_sources_clear_on_insert
AFTER INSERT ON conversation_summaries BEGIN
  DELETE FROM conversation_point_sources WHERE summary_id=NEW.id;
END;
`;

// Keep the six-column summary table compatible with older writers. REPLACE may
// skip the delete trigger, so insertion and update clear previous ranges as well.
export const conversationNameSpellingsSchema = `
CREATE TABLE IF NOT EXISTS conversation_name_spellings(
  summary_id TEXT PRIMARY KEY NOT NULL REFERENCES conversation_summaries(id) ON DELETE CASCADE,
  name_spellings TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS conversation_name_spellings_clear_on_update
AFTER UPDATE ON conversation_summaries BEGIN
  DELETE FROM conversation_name_spellings WHERE summary_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS conversation_name_spellings_clear_on_delete
AFTER DELETE ON conversation_summaries BEGIN
  DELETE FROM conversation_name_spellings WHERE summary_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS conversation_name_spellings_clear_on_insert
AFTER INSERT ON conversation_summaries BEGIN
  DELETE FROM conversation_name_spellings WHERE summary_id=NEW.id;
END;
`;

function summaryNameSpellings(db: HubDB, revisions: RootRevisions, value: unknown): NameSpelling[] {
  if (!Array.isArray(value) || value.length === 0) return [];
  const lines = new Map<string, Map<number, string>>();
  const getSource = db.db.prepare<[string], { source: string }>("SELECT source FROM records WHERE id=?");
  return currentNameSpellings(value, ({ record_id, revision_id, line_index }) => {
    if (!Object.hasOwn(revisions, record_id) || revisions[record_id] !== revision_id) return;
    if (!lines.has(record_id)) {
      const current = db.effective(record_id);
      if (current?.id !== revision_id) return;
      const parsed = transcriptRows(current.body, getSource.get(record_id)?.source === "android.audio");
      lines.set(record_id, new Map(parsed.flatMap(line => [
        [line.line_index, line.text.split("\n", 1)[0]!] as const,
        ...(line.continuations ?? []).map(part => [part.line_index, part.text] as const),
      ])));
    }
    return lines.get(record_id)?.get(line_index);
  });
}

// Existing rows retain an unknown author. Keep the main table compatible with old writers.
export const conversationVersionsSchema = `
CREATE TABLE IF NOT EXISTS conversation_versions(
  summary_id TEXT PRIMARY KEY NOT NULL REFERENCES conversation_summaries(id) ON DELETE CASCADE,
  record_revisions TEXT NOT NULL,
  author TEXT
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS conversation_versions_clear_on_update
AFTER UPDATE ON conversation_summaries BEGIN
  DELETE FROM conversation_versions WHERE summary_id=OLD.id;
END;
CREATE TRIGGER IF NOT EXISTS conversation_versions_clear_on_insert
AFTER INSERT ON conversation_summaries BEGIN
  DELETE FROM conversation_versions WHERE summary_id=NEW.id;
END;
`;

export function summaryInputRevisions(db: HubDB, g: ConversationGroup): RootRevisions | null {
  if (g.private || anyExcludedRoots(db, g.record_ids)) return null;
  const revisions: RootRevisions = {};
  for (const root of g.record_ids) {
    const version = db.effective(root);
    if (!version || version.sensitivity === "private") return null;
    revisions[root] = version.id;
  }
  return revisions;
}

export function matchingSummaryRevisions(current: RootRevisions, expected: unknown): boolean {
  // Old clients omitted the field. They can prove their input only while every root is unchanged.
  if (expected === undefined) return Object.entries(current).every(([root, version]) => root === version);
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) return false;
  const versions = expected as Record<string, unknown>;
  return Object.keys(versions).length === Object.keys(current).length &&
    Object.entries(current).every(([root, version]) => Object.hasOwn(versions, root) && versions[root] === version);
}

export function localSummaryInput(db: HubDB, group: ConversationGroup): RootRevisions | null {
  return db.db.transaction(() => {
    if (!isLocalMacAudio(db, group.record_ids)) return null;
    const current = conversationsIn(db, group.start_ms, group.start_ms, group.device).find(g => g.id === group.id);
    if (!current || current.record_ids.length !== group.record_ids.length ||
        !current.record_ids.every((id, i) => id === group.record_ids[i])) return null;
    return summaryInputRevisions(db, current);
  })();
}

export function saveLocalSummary(db: HubDB, group: ConversationGroup, revisions: RootRevisions, summary: Summary, aliases?: unknown): boolean {
  return db.db.transaction(() => {
    const current = localSummaryInput(db, group);
    return current !== null && matchingSummaryRevisions(current, revisions) &&
      matchingAliasRevisions(participantAliasRevisions(db, group.record_ids), aliases) &&
      writeSummary(db, group, summary, current, "hub");
  }).immediate();
}

/** Keep one list per point. A stale or invalid location must never hide the point text. */
function currentPointSources(db: HubDB, g: ConversationGroup, points: number, sources: unknown): PointSource[][] | undefined {
  if (!Array.isArray(sources) || sources.length !== points) return undefined;
  const versions = new Map<string, { id: string; lines: string[] }>();
  const members = new Set(g.record_ids);
  return sources.map((list: unknown) => {
    if (!Array.isArray(list)) return [];
    const kept: PointSource[] = [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const { record_id, revision_id, line_index } = raw as PointSource;
      if (!members.has(record_id) || !Number.isSafeInteger(line_index) || line_index < 0) continue;
      if (!versions.has(record_id)) {
        const version = db.effective(record_id);
        if (!version) continue;
        versions.set(record_id, { id: version.id, lines: version.body.split("\n") });
      }
      const version = versions.get(record_id)!;
      if (version.id !== revision_id || !version.lines[line_index]?.trim() ||
          kept.some(source => source.record_id === record_id && source.line_index === line_index)) continue;
      kept.push({ record_id, revision_id, line_index });
      if (kept.length === conversationSummary.rules.maxPointSources) break;
    }
    return kept;
  });
}

/** 记录组成和存的时候一样才算数；对话后来又接上了新的一段，总结要重写。 */
export function storedSummarySnapshot(db: HubDB, g: ConversationGroup): { summary: Summary; version: string } | null {
  if (g.private || anyExcludedRoots(db, g.record_ids)) return null;
  // Frozen snapshots bypass schema updates and may predate version metadata.
  const versioned = !db.frozen || !!db.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_versions'").get();
  const hasSpellings = !db.frozen || !!db.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_name_spellings'").get();
  const row = db.db.prepare<[string], SummaryRow>(`SELECT s.record_ids,s.title,s.summary,s.points,s.created_at,p.point_sources,
    ${versioned ? "v.record_revisions" : "NULL AS record_revisions"},
    ${hasSpellings ? "n.name_spellings" : "NULL AS name_spellings"}
    FROM conversation_summaries s LEFT JOIN conversation_point_sources p ON p.summary_id=s.id
    ${hasSpellings ? "LEFT JOIN conversation_name_spellings n ON n.summary_id=s.id" : ""}
    ${versioned ? "LEFT JOIN conversation_versions v ON v.summary_id=s.id" : ""} WHERE s.id=?`).get(g.id);
  if (!row || row.record_ids !== JSON.stringify(g.record_ids)) return null;
  const current = summaryInputRevisions(db, g);
  if (!current || !matchingSummaryRevisions(current, row.record_revisions === null ? undefined : JSON.parse(row.record_revisions))) return null;
  const points = JSON.parse(row.points) as string[];
  const sources = row.point_sources === null ? undefined : currentPointSources(db, g, points.length, JSON.parse(row.point_sources));
  const spellings = row.name_spellings === null ? [] : summaryNameSpellings(db, current, JSON.parse(row.name_spellings));
  const summary = { title: row.title, summary: row.summary, points, ...(sources === undefined ? {} : { point_sources: sources }),
    ...(spellings.length ? { name_spellings: spellings } : {}) };
  const version = createHash("sha256").update(JSON.stringify([row.record_ids, row.record_revisions, row.created_at, summary])).digest("hex");
  return { summary, version };
}

export function storedSummary(db: HubDB, g: ConversationGroup): Summary | null {
  return storedSummarySnapshot(db, g)?.summary ?? null;
}
function writeSummary(db: HubDB, g: ConversationGroup, s: Summary, revisions: RootRevisions, author: string | null, at = new Date().toISOString(), proposedSpellings: unknown = s.name_spellings) {
  const spellings = summaryNameSpellings(db, revisions, proposedSpellings);
  const sources = currentPointSources(db, g, s.points.length, s.point_sources);
  db.db.prepare(`INSERT INTO conversation_summaries(id,record_ids,title,summary,points,created_at) VALUES(?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET record_ids=excluded.record_ids,title=excluded.title,summary=excluded.summary,
      points=excluded.points,created_at=excluded.created_at`)
    .run(g.id, JSON.stringify(g.record_ids), s.title, s.summary, JSON.stringify(s.points), at);
  if (sources !== undefined) db.db.prepare("INSERT INTO conversation_point_sources(summary_id,point_sources) VALUES(?,?)")
    .run(g.id, JSON.stringify(sources));
  if (spellings.length) db.db.prepare("INSERT INTO conversation_name_spellings(summary_id,name_spellings) VALUES(?,?)")
    .run(g.id, JSON.stringify(spellings));
  db.db.prepare("INSERT INTO conversation_versions(summary_id,record_revisions,author) VALUES(?,?,?)")
    .run(g.id, JSON.stringify(revisions), author);
  // A phone may deliver a summary after its day has already been closed.
  db.db.prepare(`UPDATE days SET needs_regen=1 WHERE needs_regen=0 AND
    (date BETWEEN ? AND ? OR date IN (${referencedOwners}))`)
    .run(localDateString(g.start_ms), localDateString(g.end_ms), JSON.stringify(g.record_ids), "day");
  return true;
}

export function saveSummary(db: HubDB, g: ConversationGroup, s: Summary, at?: string,
                            delivery?: { device: string; revisions: unknown; spellings?: unknown; aliases?: unknown }) {
  return db.db.transaction(() => {
    const revisions = summaryInputRevisions(db, g);
    return revisions !== null && (!delivery || matchingSummaryRevisions(revisions, delivery.revisions) &&
      matchingAliasRevisions(participantAliasRevisions(db, g.record_ids), delivery.aliases)) &&
      writeSummary(db, g, s, revisions, delivery?.device ?? null, at, delivery ? delivery.spellings : s.name_spellings);
  }).immediate();
}
const SELF_SUMMARIZING = "self_summarizing_devices";
/** 手机的模型开关用于专名订阅。已移除的设备不算。 */
export function selfSummarizingDevices(db: HubDB): Set<string> {
  const row = db.db.prepare("SELECT v FROM distill_state WHERE k=?").get(SELF_SUMMARIZING) as { v: string } | undefined;
  const ids = row ? JSON.parse(row.v) as string[] : [];
  if (!ids.length) return new Set();
  const live = new Set((db.db.prepare("SELECT id FROM devices").all() as { id: string }[]).map(r => r.id));
  return new Set(ids.filter(id => live.has(id)));
}
export function setSelfSummarizing(db: HubDB, device: string, on: boolean) {
  const row = db.db.prepare("SELECT v FROM distill_state WHERE k=?").get(SELF_SUMMARIZING) as { v: string } | undefined;
  const ids = new Set(row ? JSON.parse(row.v) as string[] : []);
  if (ids.has(device) === on) return;
  if (on) ids.add(device); else ids.delete(device);
  db.db.prepare("INSERT INTO distill_state VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(SELF_SUMMARIZING, JSON.stringify([...ids].sort()));
}
/** 真删记录时连带删掉引用它的总结，下一轮按剩下的记录重写。 */
export function removeSummariesOf(db: HubDB, recordId: string | string[]) {
  const ids = JSON.stringify(Array.isArray(recordId) ? recordId : [recordId]);
  return db.db.prepare<[string], { record_ids: string }>(`DELETE FROM conversation_summaries
    WHERE EXISTS(SELECT 1 FROM json_each(record_ids) WHERE value IN (SELECT value FROM json_each(?))) RETURNING record_ids`).all(ids);
}

export type SummaryState = "ready" | "waiting" | "short" | "private" | "excluded" | "unavailable";
export function summaryState(g: ConversationGroup, turns: { text: string }[], summary: Summary | null, now = Date.now()): SummaryState {
  if (summary) return "ready";
  if (g.private) return "private";
  if (!meetsSummaryMinimum(summaryBody(turns))) return "short";
  return "waiting";
}

function groupForRecord(db: HubDB, recordId: string) {
  const r = db.db.prepare<[string], { t_start_ms: number; device: string }>(
    `SELECT t_start_ms,device FROM records WHERE id=? AND source IN (${sourceList(AUDIO_SOURCES)})`).get(recordId);
  return r && conversationsIn(db, r.t_start_ms, r.t_start_ms, r.device).find(g => g.record_ids.includes(recordId));
}

export function conversationRelistenMembers(db: HubDB, input: unknown, actor: Parameters<typeof relistenRoot>[2]) {
  if (actor.platform !== "mac" && actor.platform !== "android") throw new WireError(403, "当前设备权限不足");
  const id = relistenRecordID(input);
  return db.db.transaction(() => {
    const record = relistenRoot(db, id, actor);
    const group = record && groupForRecord(db, id);
    if (!record || !group) throw new WireError(404, "内容不存在");
    if (group.private && !actor.privateRead) throw new WireError(403, "当前设备权限不足");
    const members = group.record_ids.flatMap(rootID => {
      const root = db.stored(rootID);
      const version = root && db.effective(rootID);
      if (!root || !version || actor.platform === "android" && !ownsRelistenAudio(db, root, actor)) return [];
      const duration = root.context?.extra?.speech_seconds;
      return [{ record_id: rootID, revision_id: version.id, t_start: root.t_start, t_end: root.t_end ?? root.t_start,
        duration_ms: typeof duration === "number" && Number.isFinite(duration) ? Math.max(0, Math.round(duration * 1000)) : null }];
    });
    return {
      id: group.id, members, revision_id: record.version.id,
      eligible: record.version.id === id,
      body: record.version.id === id ? record.version.body : null,
    };
  })();
}

/** 查看界面打开一条对话记录时用：它所在的整场对话、整理过的原文和总结。 */
export function conversationDetail(db: HubDB, recordId: string, now = Date.now(), lang: Lang = "zh") {
  const g = groupForRecord(db, recordId);
  if (!g) throw new InputError("不是对话记录");
  const turns = groupTurns(db, g, true);
  const summary = storedSummary(db, g);
  // 原文：每条记录现在的正文（有修正时用修正），给"查看原文"用。
  const registered = db.frozen ? undefined : db.db.prepare("SELECT 1 FROM cut_roots WHERE root=?");
  const records = g.record_ids.flatMap(id => {
    const row = db.db.prepare("SELECT id,t_start,t_start_ms,t_end,context,sensitivity,body FROM records WHERE id=?").get(id) as RecordRow | undefined;
    const version = row && db.effective(row.id);
    if (!row || !version) return [];
    const { line_corrections: edits, speaker_corrections: speakers } = previousLineEdits(db, row.id, version);
    // Keep the name of a changed line's original speaker for "Restore", even once no line of theirs is left.
    const aliases = participantAliases(db, row.id, version.body, g.private,
      new Set(speakers.flatMap(s => s.original_speaker.startsWith("对方 ") ? [s.original_speaker.slice(3)] : [])));
    return [{ id: row.id, revision_id: version.id, t_start: row.t_start, t_end: row.t_end, body: version.body,
      ...(registered?.get(row.id) ? { segment_cut: true } : {}),
      ...(edits.length ? { line_corrections: edits } : {}), ...(speakers.length ? { speaker_corrections: speakers } : {}),
      ...(aliases.length ? { participant_aliases: aliases } : {}) }];
  });
  let state: SummaryState = !g.private && anyExcludedRoots(db, g.record_ids) ? "excluded"
    : summaryState(g, summary || g.private ? turns : groupTurns(db, g), summary, now);
  if (state === "waiting" && !isLocalMacAudio(db, g.record_ids)) state = "unavailable";
  return { id: g.id, record_ids: g.record_ids, start: new Date(g.start_ms).toISOString(), end: new Date(g.end_ms).toISOString(), app: g.app,
    state, title: summary?.title ?? null, summary: summary?.summary ?? null, points: summary?.points ?? [],
    ...(summary?.point_sources === undefined ? {} : { point_sources: summary.point_sources }),
    turns: turns.map(raw => {
      const turn = spellReadableTurn(raw, summary?.name_spellings ?? []);
      return lang === "zh" || turn.named_participant ? turn : { ...turn, speaker: speakerDisplayName(turn.speaker, lang) };
    }), records };
}

/** 列表用：每场对话的组成和标题（有总结时）。 */
export function conversationList(db: HubDB, from: number, to: number, device?: string) {
  return conversationsIn(db, from, to, device, true).map(g => ({ id: g.id, record_ids: g.record_ids, start_ms: g.start_ms, end_ms: g.end_ms, app: g.app, title: storedSummary(db, g)?.title ?? null }));
}
