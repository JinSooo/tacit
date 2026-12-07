import { newestCorrection, privateLineage } from "./record-catalog.ts";
import type { HubDB } from "./db.ts";
import { InputError } from "./input-error.ts";
import { AUDIO_SOURCES, audioDeviceGroup, audioEquivalentDevices, recordDeviceFilter, sourceList } from "./record-sources.ts";
import type { Lang } from "../../packages/i18n/language.ts";
import { speakerDisplayName } from "./i18n/speakers.ts";
import { speechUnits } from "./i18n/units.ts";
import conversationSummary from "./distill/prompts/conversation-summary.json";
import { anyExcludedRoots, distillExclusionPrefix } from "./distill/segment-exclusion.ts";
import type { AudioMatchRoot, AudioMatchScene, AudioMatchSource } from "./audio-match.ts";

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
  const chunks: { text: string; sources: Map<number, PointSource> }[] = [];
  let rows: string[] = [], size = 0, next = 1;
  let sources = new Map<number, PointSource>();
  const flush = () => {
    if (rows.length) chunks.push({ text: rows.join("\n"), sources });
    rows = [];
    sources = new Map();
    size = 0;
  };
  const count = (text: string) => Array.from(text).length;
  // Each fragment consumes at least one character, so this also bounds the longest number prefix.
  const markerRoom = String(turns.reduce((sum, turn) => sum + turn.lines.reduce((n, line) => n + line.text.length, 0), 0)).length + 2;
  for (const turn of turns) {
    const label = Array.from(escapeLineDigits(turn.label)).slice(0, Math.floor(budget / 2)).join("");
    const labelSize = count(label);
    let row = "", rowSize = 0;
    let rowSources: [number, PointSource][] = [];
    const leadingPrefix = (number: number) => number % 10 === 0 ? "" : linePrefix(number);
    const append = () => {
      if (!rowSources.length) return;
      const prefix = leadingPrefix(rowSources[0]![0]);
      if (rows.length && size + rowSize + labelSize + 1 > budget) flush();
      rows.push(label + (rows.length ? "" : prefix) + row);
      size += labelSize + rowSize + (rows.length === 1 ? prefix.length : 1);
      for (const [number, source] of rowSources) sources.set(number, source);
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
        rowSources.push([number, line.source]);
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
  const line = /^\[(\d\d:\d\d:\d\d)\]\s*([^：]+)：(.*)$/.exec(raw);
  return line ? { clock: line[1]!, label: line[2]!.trim(), text: line[3]!.trim() } : null;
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

export interface Turn { at: string; speaker: string; text: string }

function readableLines<T extends Line>(lines: T[], name: (label: string, speakerId?: string | null) => string, keepShortMeaning?: (text: string) => boolean) {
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
    if (isNoise(l.text, { cjkMajority }) && !keepShortMeaning?.(l.text)) continue;
    const n = norm(l.text);
    if (kept.some(k => l.at_ms - k.at_ms <= 10_000 && norm(k.text) === n)) continue;
    kept.push({ ...l, speaker: name(l.label, l.speaker_id) });
  }
  return { kept, cjkMajority };
}

function sameSpeakerTurn(speaker: string, last: number, next: { speaker: string; at_ms: number }) {
  return speaker === next.speaker && next.at_ms - last <= 60_000;
}

/** 去噪、去掉两路录到的同一句（回声），同一个人一分钟内接着说的合成一段。 */
export function readableTurns(lines: Line[], name: (label: string, speakerId?: string | null) => string): Turn[] {
  const { kept, cjkMajority } = readableLines(lines, name);
  const out: (Turn & { last: number })[] = [];
  for (const k of kept) {
    const prev = out.at(-1);
    if (prev && sameSpeakerTurn(prev.speaker, prev.last, k)) {
      prev.text += cjkMajority
        ? (/[。！？!?…,，、；;：:]$/.test(prev.text) ? k.text : `，${k.text}`)
        : (/[.!?…,;:]$/.test(prev.text) ? ` ${k.text}` : `, ${k.text}`);
      prev.last = k.at_ms;
    } else out.push({ at: new Date(k.at_ms).toISOString(), speaker: k.speaker, text: k.text, last: k.at_ms });
  }
  return out.map(({ last: _, ...t }) => t);
}

interface SpeakerRow { id: string; label: string; name: string | null; is_me: number; status: string; merged_into: string | null }

/**
 * 转写时写进正文的是当时的叫法：确认过的名字、"我"、还没确认的编号或"未知说话人"。
 * 编号按现在的状态换：已确认的换成名字，被并走的跟到并入的那个人，其余按出场顺序叫"对方 1""对方 2"。
 */
export function speakerNamer(db: Pick<HubDB, "db">): () => (label: string, speakerId?: string | null) => string {
  const rows = db.db.prepare("SELECT id,label,name,is_me,status,merged_into FROM speakers").all() as SpeakerRow[];
  const byLabel = new Map(rows.map(r => [r.label, r])), byId = new Map(rows.map(r => [r.id, r]));
  const resolve = (r: SpeakerRow): SpeakerRow => {
    for (let i = 0; i < 10 && r.status === "merged" && r.merged_into && byId.has(r.merged_into); i++) r = byId.get(r.merged_into)!;
    return r;
  };
  return () => {
    const others = new Map<string, string>();
    const other = (key: string) => { if (!others.has(key)) others.set(key, `对方 ${others.size + 1}`); return others.get(key)!; };
    return (label: string, speakerId?: string | null) => {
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
  lines: T[], lineIndex: (line: T) => number, temporarySelf: ReadonlySet<string> = new Set()): T[] {
  if (record.source === "android.audio") return lines;
  const overrides = new Map(db.prepare<[string], { at: string; speaker_id: string | null; hidden: number }>(
    "SELECT at,speaker_id,hidden FROM conversation_lines WHERE conversation_ref=?").all(record.source_ref ?? "").map(o => [o.at, o]));
  return lines.flatMap(line => {
    const clock = line.clock;
    if (clock && original) {
      const key = (role: LineRole) => lineRoleKey(record.id, lineIndex(line), clock, role);
      if (overrides.has(key("self"))) return [{ ...line, label: "我" }];
      if (overrides.has(key("other"))) return [{ ...line, label: "对方" }];
      if (temporarySelf.has(`${lineIndex(line)}/${clock}`)) return [{ ...line, label: "我" }];
    }
    const o = clock ? overrides.get(clock) : undefined;
    if (o?.hidden) return [];
    return [o?.speaker_id ? { ...line, speaker_id: o.speaker_id } : line];
  });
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

function groupLines(db: HubDB, g: ConversationGroup, showTemporarySelf = false) {
  const record = db.db.prepare<[string], { id: string; t_start: string; source: string; source_ref: string | null; context: string | null }>(
    "SELECT id,source,source_ref,t_start,context FROM records WHERE id=?");
  return g.record_ids.flatMap(id => {
    const r = record.get(id);
    const version = db.effective(id);
    if (!r || !version) return [];
    const lines = timedTranscriptRows(version.body, r.t_start, r.source)
      .map(({ line_index, ...line }) => ({ ...line, source: { record_id: id, revision_id: version.id, line_index } }));
    const temporary: unknown = showTemporarySelf && r.source === "mac.audio" && r.context
      ? JSON.parse(r.context)?.extra?.temporary_self_lines : null;
    const temporarySelf = new Set(Array.isArray(temporary) ? temporary.filter(item => typeof item === "string") : []);
    return visibleRecordLines(db.db, r, version.id === r.id, lines, line => line.source.line_index, temporarySelf);
  });
}

export function groupTurns(db: HubDB, g: ConversationGroup): Turn[] {
  return readableTurns(groupLines(db, g, true), speakerNamer(db)());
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
    return { ...line, startsTurn: !prev || !sameSpeakerTurn(prev.speaker, prev.at_ms, line) };
  });
}

export interface PointSource { record_id: string; revision_id: string; line_index: number }
export interface Summary { title: string; summary: string; points: string[]; point_sources?: PointSource[][] }
interface SummaryRow { id: string; record_ids: string; title: string; summary: string; points: string; point_sources: string | null }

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
export function storedSummary(db: HubDB, g: ConversationGroup): Summary | null {
  if (g.private || anyExcludedRoots(db, g.record_ids)) return null;
  const row = db.db.prepare<[string], SummaryRow>(`SELECT s.id,s.record_ids,s.title,s.summary,s.points,p.point_sources
    FROM conversation_summaries s LEFT JOIN conversation_point_sources p ON p.summary_id=s.id WHERE s.id=?`).get(g.id);
  if (!row || row.record_ids !== JSON.stringify(g.record_ids)) return null;
  const points = JSON.parse(row.points) as string[];
  const sources = row.point_sources === null ? undefined : currentPointSources(db, g, points.length, JSON.parse(row.point_sources));
  return { title: row.title, summary: row.summary, points, ...(sources === undefined ? {} : { point_sources: sources }) };
}
export function saveSummary(db: HubDB, g: ConversationGroup, s: Summary, at = new Date().toISOString()) {
  return db.db.transaction(() => {
    if (anyExcludedRoots(db, g.record_ids)) return false;
    const sources = currentPointSources(db, g, s.points.length, s.point_sources);
    db.db.prepare(`INSERT INTO conversation_summaries(id,record_ids,title,summary,points,created_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET record_ids=excluded.record_ids,title=excluded.title,summary=excluded.summary,
        points=excluded.points,created_at=excluded.created_at`)
      .run(g.id, JSON.stringify(g.record_ids), s.title, s.summary, JSON.stringify(s.points), at);
    if (sources !== undefined) db.db.prepare("INSERT INTO conversation_point_sources(summary_id,point_sources) VALUES(?,?)")
      .run(g.id, JSON.stringify(sources));
    return true;
  }).immediate();
}
const SELF_SUMMARIZING = "self_summarizing_devices";
/** 自己写对话总结的设备（手机开了“AI 总结”）：中枢不再给它们的对话写，只采用它们传上来的。已移除的设备不算。 */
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

export type SummaryState = "ready" | "waiting" | "short" | "private" | "excluded";
export function summaryState(g: ConversationGroup, turns: { text: string }[], summary: Summary | null, now = Date.now()): SummaryState {
  if (summary) return "ready";
  if (g.private) return "private";
  if (!meetsSummaryMinimum(summaryBody(turns))) return "short";
  return "waiting";
}

/** 查看界面打开一条对话记录时用：它所在的整场对话、整理过的原文和总结。 */
export function conversationDetail(db: HubDB, recordId: string, now = Date.now(), lang: Lang = "zh") {
  const r = db.db.prepare<[string], { t_start_ms: number; device: string }>(
    `SELECT t_start_ms,device FROM records WHERE id=? AND source IN (${sourceList(AUDIO_SOURCES)})`).get(recordId);
  if (!r) throw new InputError("不是对话记录");
  const g = conversationsIn(db, r.t_start_ms, r.t_start_ms, r.device).find(g => g.record_ids.includes(recordId))!;
  const turns = groupTurns(db, g);
  const summary = storedSummary(db, g);
  // 原文：每条记录现在的正文（有修正时用修正），给"查看原文"用。
  const records = g.record_ids.flatMap(id => {
    const row = db.db.prepare("SELECT id,t_start,t_start_ms,t_end,context,sensitivity,body FROM records WHERE id=?").get(id) as RecordRow | undefined;
    const version = row && db.effective(row.id);
    return row && version ? [{ id: row.id, revision_id: version.id, t_start: row.t_start, t_end: row.t_end, body: version.body }] : [];
  });
  const state: SummaryState = !g.private && anyExcludedRoots(db, g.record_ids) ? "excluded" : summaryState(g, turns, summary, now);
  return { id: g.id, record_ids: g.record_ids, start: new Date(g.start_ms).toISOString(), end: new Date(g.end_ms).toISOString(), app: g.app,
    state, title: summary?.title ?? null, summary: summary?.summary ?? null, points: summary?.points ?? [],
    ...(summary?.point_sources === undefined ? {} : { point_sources: summary.point_sources }),
    turns: lang === "zh" ? turns : turns.map(turn => ({ ...turn, speaker: speakerDisplayName(turn.speaker, lang) })), records };
}

/** 列表用：每场对话的组成和标题（有总结时）。 */
export function conversationList(db: HubDB, from: number, to: number, device?: string) {
  return conversationsIn(db, from, to, device, true).map(g => ({ id: g.id, record_ids: g.record_ids, start_ms: g.start_ms, end_ms: g.end_ms, app: g.app, title: storedSummary(db, g)?.title ?? null }));
}
