import { toLocalIso, type RecordV1 } from "../../../packages/record/index.ts";
import { parseTranscript } from "../conversations.ts";
import { recordChat } from "../chat.ts";
import { isAgentSessionRecord, AUDIO_SOURCES } from "../record-sources.ts";
import { redactString } from "../redact.ts";
import { sessionMaterial } from "../../../packages/record/session-dialogue.ts";
import { materialBody } from "./material.ts";
import { excerpt } from "./prompts.ts";

export type DayRole = "user" | "assistant" | "other";
export interface DayEvidenceInput {
  key: string; role: DayRole; source: string; at: string; text: string;
  chat?: string; speaker?: string; secondary?: true;
}
export interface DayReference { id: string; at: string; source: string; title: string }
export interface DayEvidence extends DayEvidenceInput {
  reference: DayReference;
  position?: "first" | "last" | "within_batch";
  isSession?: true;
  audioTimed?: true;
}
export type UnnumberedEvidence = Omit<DayEvidence, "key">;
type Spoken = Pick<UnnumberedEvidence, "at" | "role" | "text" | "position" | "chat" | "speaker" | "audioTimed">;
type DayRecord = Pick<RecordV1, "source" | "title" | "t_start" | "t_end" | "context">;

/** 不把过长的标签截成另一个名字。正文和引用预算沿用原来的规则。 */
export function dayDisplayName(value: unknown, maxChars = 80): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = redactString(value).text.trim();
  return name && !/[\r\n\u2028\u2029]/u.test(name) && Array.from(name).length <= maxChars ? name : undefined;
}

// T3 等客户端把引用的事项、文件、图片写成带内部编号的标记，展示和给模型的依据只留名字。标记可能被长度上限截在半路。
const REFERENCE = /\[(Thread|File|Image): ((?:(?!\[(?:Thread|File|Image): )[^\n])*?)(; ?ref=(?:thread|file|image)_[^\]\n]*\]|; ?(?:r|re|ref|ref=[^\]\n]*)?$)([ \t]*)/g;
const CUT_REFERENCE = /\[(Thread|File|Image): ([^\]\n]*?)…?$/;
// 同一条消息末尾还附着引用清单和附件路径，只有编号和路径。
const ATTACHED = /\s(?:<t3_context version="[^"\n]*">\s*(?:<[\s\S]*?(?:<\/t3_context>|$)|$)|\[Attached (?:image|file) "[^\n]*)/g;
const referenceName = (kind: string, name: string, cut: boolean) => kind === "Image" ? "" : name + (cut ? "…" : "");
export function showReferences(text: string): string {
  return text.replace(ATTACHED, "").replace(REFERENCE, (_all, kind: string, name: string, tail: string, space: string) =>
    referenceName(kind, name, !tail.endsWith("]")) + (kind === "Image" ? "" : space)).trim();
}
/** 记录标题有长度上限，标记可能连分号之前就断了。 */
export function showTitleReferences(title: string): string {
  return showReferences(title).replace(CUT_REFERENCE, (_all, kind: string, name: string) => referenceName(kind, name, true)).trim();
}

const collapse = (text: string) => text.replace(/\s+/g, " ").trim();
const sessionMessages = ({ body, context }: Pick<RecordV1, "body" | "context">) =>
  [...sessionMaterial(body, context?.extra?.session_turn_ms).matchAll(/(?:^|\n\n)\[(我|AI)\] ([\s\S]*?)(?=\n\n\[(?:我|AI)\] |$)/g)];
/** 一条会话消息清掉包装后还剩的内容；整条是工具自动发的就为空。 */
function messageText(record: Pick<RecordV1, "source" | "body" | "context">, role: string, value: string) {
  // Only remove the assistant's complete machine appendix. A pasted example,
  // an incomplete tag or anything the person wrote is still source material.
  if (role === "AI") {
    const start = value.lastIndexOf("<oai-mem-citation>");
    if (start >= 0 && /^<oai-mem-citation>\s*<citation_entries>[\s\S]*?<\/citation_entries>\s*<rollout_ids>[\s\S]*?<\/rollout_ids>\s*<\/oai-mem-citation>\s*$/u.test(value.slice(start)))
      value = value.slice(0, start).trimEnd();
  }
  const prefix = `[${role}] `, text = materialBody({ ...record,
    context: record.context?.extra?.session_turn_ms === undefined ? record.context : undefined, body: prefix + value });
  return text.startsWith(prefix) ? showReferences(text.slice(prefix.length)) : "";
}

/**
 * AI 会话记录标题是“工具 · 项目 · 首条输入”，最后一截是采集时从原文开头截的。对照原文返回草稿该用的那一截：
 * 存量记录的首条可能是工具自动发的话，换成后面第一条亲自输入；开头带引用标记等包装时从原文重取；
 * 只是截短了就补“…”。原标题可以照用，或和原文对不上时返回空。
 */
export function sessionOpening(record: Pick<RecordV1, "source" | "title" | "body" | "context">): string | undefined {
  const parts = record.title.split(" · ");
  if (parts.length < 3) return;
  const topic = collapse(parts.slice(2).join(" · ")).replace(/…$/, "");
  for (const [i, message] of sessionMessages(record).filter(message => message[1] === "我").entries()) {
    const shown = collapse(messageText(record, "我", message[2]!));
    if (!shown) continue;
    if (!i && !collapse(message[2]!).startsWith(topic)) return;
    if (i || !shown.startsWith(topic)) return shown;
    return shown.length > topic.length ? `${topic}…` : undefined;
  }
}

function spoken(record: Pick<RecordV1, "source" | "body" | "context">, original: DayRecord, end: number): Spoken[] | null {
  const at = original.t_start;
  if (isAgentSessionRecord(record.source, record.context)) {
    const finish = original.t_end ?? at;
    const messages = sessionMessages(record);

    if (Date.parse(finish) >= end) return [];
    return messages.map((message, i) => {
      // 清理包装前记下首末位置。被清理掉的消息不能把批次时间借给下一条。
      const text = messageText(record, message[1]!, message[2]!);
      const position = messages.length === 1 && at !== finish ? "within_batch"
        : i === 0 ? "first" : i === messages.length - 1 ? "last" : "within_batch";
      return { role: message[1] === "我" ? "user" : "assistant", text,
        at: position === "last" ? finish : at, position };
    });
  }
  const body = materialBody(record);
  const context = original.context;
  const chat = dayDisplayName(recordChat(original));
  // A watch sends an edited sentence as a complete timed transcript, including who spoke.
  // Keep the edit separate from automatic matches. Free-form corrections remain user notes.
  const corrected = record.source === "manual.correction";
  const transcript = AUDIO_SOURCES.has(original.source) && (!corrected || original.source === "watch.audio")
    ? parseTranscript(body, at, original.source) : undefined;
  if (corrected && !transcript?.length) return [{ role: "user", text: body, at, chat }];
  // 补写常常只有一句标题，标题和正文都是用户自己写的。
  if (original.source === "manual.note") return [redactString(original.title).text, body].map(text => ({ role: "user" as const, text, at }));
  // The body clock is written to seconds. The first turn of a fractional
  // span belongs inside the recording, including at a day or segment cut.
  const begin = Date.parse(at);
  if (transcript) return transcript.map(line => ({
    role: line.label === "我" ? "user" : "other", text: line.text,
    at: line.at_ms === begin || (line.at_ms < begin && line.at_ms === Math.floor(begin / 1000) * 1000)
      ? at : toLocalIso(line.at_ms),
    ...(line.clock && !corrected ? { audioTimed: true as const } : {}),
    speaker: (original.source === "android.audio" || original.source === "watch.audio" ? line.label === "我" || line.label === "说话人未确认"
      : /^(?:我|对方\s*\d*|说话人\s*[A-Z0-9]+|未知说话人|其他人)$/iu.test(line.label))
      ? undefined : dayDisplayName(line.label),
  }));
  const fromMe = context?.extra?.from_me;
  if (context?.chat && (fromMe === 0 || fromMe === 1)) return [{
    role: fromMe === 1 ? "user" : "other", text: body, at, chat,
    speaker: fromMe === 0 ? dayDisplayName(context.extra?.sender) : undefined,
  }];
  return [];
}

const limitation = /只(?:有|完成|验证|通过|支持|测了)|尚未|仍(?:未|需|无法)|还(?:没|未|需|不)|未(?:做|测|在|验证|覆盖|联调|完成|通过|发布|上线|合并|解决)|待(?:测|验证|联调|确认|发布)|暂(?:缓|停)|无法|失败|受阻|不通|不可用|\b(?:not (?:yet )?(?:tested|verified|done|finished|released|deployed)|still (?:pending|blocked|unavailable)|failed|unverified|remains? (?:open|unresolved))\b/iu;
const trials = /\d+\s*次(?:独立|测试|抽查|通过|成功|真正|实测|请求|验证|，)|\b\d+ (?:trials|attempts|checks|runs)\b/iu;
const measured = /\d+\s*\/\s*\d+|(?:模拟器|真机|实机).{0,12}(?:验证|通过|完成|失败)|\b\d+ of \d+\b/iu;
const interruption = /(?:强制|意外|突然)(?:停止|退出|中断)|(?:录音|连接|进程|同步)(?:失败|已中断)|\b(?:force[- ]stopped|unexpectedly stopped|crashed)\b/iu;
const dataRisk = /误删|删不干净|泄露|泄漏|越权|(?:数据|记录|原文|内容).{0,6}(?:丢失|被覆盖)|\b(?:leaks?|leaked|exposes?|exposed|data loss|(?:did not|didn['’]t|cannot) (?:fully )?delete)\b/iu;

// A middle sentence can be the only distinction between a working prototype
// and a delivered feature. Keep the original order and excerpt budget.
function replyExcerpt(text: string) {
  const max = 350;
  if (text.length <= max) return text;
  // Keep the label, not a long installation or download path.
  const clean = text.replace(/\[([^\]\n]{1,160})\]\((?:https?:\/\/|\/)[^)\n]+\)/gu, "$1");
  const chars = Array.from(clean);
  if (chars.length <= max) return clean;
  // Locate whole sentences before taking a prefix. A version table or a
  // negation often straddles the boundary of an ordinary head/tail excerpt.
  let start = 0;
  const sentences = clean.split(/(?<=[。！？!?；;\n])|(?<=\.|\.\*\*)(?=\s)/u).map(sentence => {
    const from = start;
    start += Array.from(sentence).length;
    return { from, to: start, sentence: sentence.trim() };
  });
  const head = sentences.findLast(s => s.to >= 48 && s.to <= 100)?.to ?? 96;
  const tail = sentences.find(s => s.from >= chars.length - 80 && s.from <= chars.length - 35)?.from
    ?? sentences.findLast(s => s.from >= chars.length - 125 && s.from <= chars.length - 35)?.from ?? chars.length - 60;
  const middle = sentences.filter(s => s.to > head && s.from < tail && !/[?？]$/u.test(s.sentence)).reverse();
  const ranges = [{ from: 0, to: head }, { from: tail, to: chars.length }];
  const seen = new Set<string>();
  let remaining = max - head - (chars.length - tail);
  // Give each class a turn before a long list of measurements can fill the budget.
  const groups = [dataRisk, interruption, released, trials, limitation, measured].map(pattern => middle.filter(s => pattern.test(s.sentence)));
  for (let i = 0; groups.some(group => i < group.length); i++) {
    for (const group of groups) {
      const part = group[i];
      if (!part || seen.has(part.sentence)) continue;
      const length = Math.min(part.to, tail) - Math.max(part.from, head) + 1;
      if (length > remaining) continue;
      remaining -= length;
      seen.add(part.sentence);
      ranges.push(part);
    }
  }
  if (!seen.size) return excerpt(clean, max);
  const spans: typeof ranges = [];
  for (const range of ranges.sort((a,b) => a.from - b.from)) {
    const last = spans.at(-1);
    if (last && last.to >= range.from) last.to = Math.max(last.to, range.to);
    else spans.push(range);
  }
  return spans.map(({ from, to }) => chars.slice(from, to).join("")).join("…");
}

/** 时间骨架即使有补写修正，也不提供正文。 */
export function readDayEvidence({ id, at, source, title }: DayReference, original: DayRecord, body: string | null,
  corrected: boolean, start: number, end: number, purpose: "model" | "draft" = "model"): UnnumberedEvidence[] | null {
  if (body === null) return [];
  const reference = { id, at, source, title };
  const entries = spoken({ source: corrected ? "manual.correction" : original.source, body, context: original.context }, original, end);
  const isSession = isAgentSessionRecord(original.source, original.context);
  return entries?.flatMap(entry => {
    const at = Date.parse(entry.at), text = entry.text.trim();
    return at >= start && at < end && text
      ? [{ ...entry, source: original.source, text: entry.role === "assistant" && purpose === "model" ? replyExcerpt(text) : excerpt(text, entry.role === "user" ? 600 : 350), reference, ...(isSession ? { isSession: true as const } : {}) }]
      : [];
  }) ?? null;
}

// 只拦截原文直接否定的状态。遇到同段有相反证据时留给模型按对象和范围判断。
const stop = /(?:归档|停用|不再做|先不做|撤销|放弃|取消(?:原)?计划|暂停推进|\b(?:archive[ds]?|cancelled|canceled|discontinued|shelved)\b)/iu;
const resumed = /(?:恢复(?:推进|工作)|重新启用|取消归档|\b(?:resumed|reopened|unarchived)\b)/iu;
const inProgress = /(?:仍在|还在|继续|正在)(?:推进|优化|验证|完善|实施|开发|迭代)|\b(?:still (?:in progress|under way)|continuing to (?:improve|verify|develop))\b/iu;
const uncertain = /(?:原因|根因|推测|猜测|怀疑|嫌疑|疑似).{0,12}(?:未确认|未证实|未验证|待验证|待确认|尚未|不确定|未知|推测|假设|不明)|(?:未|无法|还没)(?:确认|定位|查明)(?:具体|真正的?)?(?:原因|根因)|(?:看不出|分不清|无法判断)(?:来)?是|\b(?:suspected|unconfirmed|unverified|hypothesis|cause (?:is )?unknown|cause (?:is |was )?not (?:yet )?(?:identified|confirmed|found))\b/iu;
const located = /(?:已(?:经)?(?:定位|查明|锁定)|(?<!无法|未|没|难以|尚不能)定位到|(?:原因|根因)已(?:经)?(?:明确|确认|找到|确定)|\b(?:pinpointed|(?:root )?cause (?:was |is )?(?:identified|confirmed|found))\b)/iu;
const negatedStop = /(?:先?不(?:要|用|必|能|应|会)|没有|还没|暂不|别|并未|勿)(?:再|继续|直接|把.{0,12})?(?:归档|停用|撤销|放弃|取消|暂停)|\b(?:not|never|don['’]t) (?:yet )?(?:archive[ds]?|cancel(?:led|ed)?|discontinued|shelved)\b/iu;
const stopped = (text: string) => stop.test(text) && !negatedStop.test(text) && !resumed.test(text);
const asserted = (text: string) => text.split(/(?<=[。！？!?；;\n])|(?<=\.)\s+/u)
  .map(s => s.trim()).filter(s => s && !/[?？]$/u.test(s))
  .flatMap(s => s.split(/[,，]/u));

const incident = /强制(?:停止|退出|中断)了|被.{0,12}强制(?:停止|退出|中断)|意外(?:停止|退出|中断)了|\b(?:was force[- ]stopped|crashed|stopped unexpectedly)\b/iu;
const recovered = /(?:已(?:经)?|成功|确认|随后|被强停后|中断后)(?:自动|重新|正常)?恢复(?!方式|计划|情况|待|未|尚)|恢复(?:了|成功|正常)|\b(?:has recovered|was restored|resumed successfully|(?:recording|capture|service|sync) (?:has )?resumed)\b/iu;
const restarted = /(?:重启|重开|打开|重新启动).{0,22}?(?:后(?:自动|重新|正常)?恢复(?!方式|计划|情况|待|未|尚)|恢复(?:录音|采集|同步))|\b(?:reopened|restarted).{0,36}\bresumed (?:recording|capture|sync)\b/iu;
const hypothetical = /如果|假如|是否|能否|\b(?:if|would|could|should|whether)\b/iu;
const proposed = /(?:请|可以|允许|同意|获准|建议|准备|计划|尝试|试着|预计|有望).{0,20}恢复|(?:将会?|会|应该)(?:自动|正常|重新)?恢复/iu;
const unconfirmed = /(?:尚未|没有|无法|不能|未能|未确认|无证据|未有证据).{0,20}恢复|(?:没|未)(?:曾|能|自动|正常|重新)?恢复|恢复.{0,10}(?:未证实|待核实|待确认|未验证|未确认)|恢复(?:录音|采集|同步)?(?:失败|未成功|不成功)|\b(?:no evidence|unconfirmed|not (?:yet )?(?:confirmed|verified))\b/iu;
const reportsRecovery = (s: string) => (recovered.test(s) || restarted.test(s)) &&
  !hypothetical.test(s) && !proposed.test(s) && !unconfirmed.test(s);

/** An instruction to restart and a later file are not confirmation of recovery. */
export function interruptedWithoutRecovery(evidence: Pick<DayEvidenceInput, "text" | "secondary">[]) {
  if (!evidence.some(e => !e.secondary && incident.test(e.text))) return false;
  // “被强制停止后尝试恢复”仍能证明中断。只排除假设的中断，另行判断恢复是否有回执。
  const facts = evidence.filter(e => !e.secondary).flatMap(e => asserted(e.text));
  const last = facts.findLastIndex(s => incident.test(s) && !hypothetical.test(s));
  return last >= 0 && !facts.slice(last).some(reportsRecovery);
}

const playback = /回放|回看|回听|播放|\b(?:playback|play(?:ed)? back|playable)\b/iu;
const pendingPlayback = /(?:未|没(?:有)?|待)(?:做|经)?(?:尝试|试|测|验|核验|检查|回放|回看|回听|播放)|(?:未|没(?:有)?|待|无法|不能)(?:能)?(?:证实|证明|确定|确认|核实|核对|判断|验证)|(?:回放|播放|回听|回看).{0,8}(?:未知|不明|不确定)|\b(?:unverified|untested|unknown|unclear|no evidence|not (?:yet )?(?:tested|tried|verified|confirmed|checked|played back))\b/iu;
const playbackVerdict = /(?:能|可以?|无法|已|成功)(?:正常|成功)?(?:回放|回看|回听|播放)|(?:回放|回看|回听|播放)(?:正常|成功|失败|清晰)|\b(?:playback (?:was |is )?(?:confirmed|failed|works|worked|successful)|(?:un)?playable|(?:can|cannot|could|couldn't) be played back)\b/iu;

/** A file may be playable even if recording stopped. Check the last playback evidence separately. */
function misstatesPlayback(primary: UnnumberedEvidence[], claims: string[]) {
  const last = primary.flatMap(e => asserted(e.text)).findLast(s => playback.test(s));
  if (last && !pendingPlayback.test(last) && playbackVerdict.test(last)) return false;
  const mentions = claims.filter(s => playback.test(s));
  if (last && pendingPlayback.test(last) && !mentions.some(s => pendingPlayback.test(s))) return true;
  return mentions.some(s => !pendingPlayback.test(s) && playbackVerdict.test(s));
}

export function overstatesRecovery(evidence: UnnumberedEvidence[], title: string, description: string) {
  const primary = evidence.filter(e => e.isSession && !e.secondary);
  if (!interruptedWithoutRecovery(primary)) return false;
  const claims = [title, description].flatMap(asserted);
  if (claims.some(reportsRecovery) || misstatesPlayback(primary, claims)) return true;
  // A stopped recorder and a file do not establish that its test succeeded.
  const passed = /(?:实测|验证|测试|初测)(?:通过|成功)|完成(?:初步)?(?:验证|实测|初测|测试|试录)|测通|\b(?:test passed|testing completed|verified successfully|(?:recording|first|initial) test complete(?:d)?)\b/iu;
  const captured = /完成.{0,10}(?:测试|实测).{0,6}(?:录音|采集)|(?:测试|实测).{0,6}录音已(?:经)?(?:生成|完成)|\btest recording (?:was )?(?:captured|completed)\b/iu;
  return asserted(title).some(s => (passed.test(s) || captured.test(s)) &&
    !/未|没|待验证|是否|\b(?:not|never|unconfirmed)\b/iu.test(s));
}

const boundedLocation = (text: string) => !/(?:原因|根因)/u.test(text) && text.match(/已(?:经)?定位到(.+)/u)?.[1]?.replace(/[。！；;.]$/u, "");

const released = /(?:已(?:经)?|完成|成功)(?:合并并?|推送并?|并)?(?:正式)?(?:发布|发版|上线)|(?:发布|发版|上线)(?:成功|完成)|\b(?:has been |was |successfully )released\b/iu;
/** Fixed reminders only. Never promote a string from the conversation into a system instruction. */
export function sessionChecks(evidence: Pick<DayEvidenceInput, "role" | "text" | "secondary">[]) {
  const replies = evidence.filter(e => e.role === "assistant" && !e.secondary);
  return {
    multipleStops: replies.filter(e => stopped(e.text)).length > 1,
    risk: replies.some(e => dataRisk.test(e.text)),
    prerelease: replies.some(e => /预发布|预发版|\bpre[- ]?release\b/iu.test(e.text)),
  };
}

export const releaseReceipt = (e: UnnumberedEvidence) =>
  e.role === "assistant" && /\d+\.\d+\.\d+/u.test(e.text) && released.test(e.text);
const pendingRelease = /(?:尚未|还没(?:有)?|仍未|未|待|暂未)(?:正式)?(?:发布|发版|上线)|\b(?:not (?:yet )?(?:been )?released|awaiting release|pending release)\b/iu;
// Only compare explicit statements about a single version. A question,
// pre-release, different target or another version isn't a reversal.
function releaseStatements(text: string) {
  if (!/\d+\.\d+\.\d+/u.test(text)) return [];
  const hypothetical = /如果|假如|能否|是否|计划|预计|预发布|\b(?:if|whether|preview|pre-release)\b/iu;
  return text.split(/(?<=[。！？!?；;\n])|(?<=\.)\s+/u).filter(s => !hypothetical.test(s)).flatMap(asserted).flatMap(clause => {
    const versions = clause.match(/(?<![\d.])\d+\.\d+\.\d+(?:-[\da-z.-]+)?(?!\d|\.\d)/giu);
    if (versions?.length !== 1) return [];
    const pending = pendingRelease.test(clause);
    if (!pending && !released.test(clause)) return [];
    const platform = clause.match(/\b(?:mac(?:os)?|android|ios|windows)\b/iu)?.[0].toLowerCase();
    const target = platform ?? clause.slice(0, clause.indexOf(versions[0]!)).toLowerCase().replace(pendingRelease, "").replace(released, "")
      .replace(/[\s*|:：]+/gu, "").replace(/v$/u, "");
    return [{ version: versions[0]!, pending, target }];
  });
}

// Model output can include a private activity key. The same spelling can
// also be a real product name or stand number in the cited text.
export function leaksActivityKey(text: string, sources: string[]) {
  const keys = /\ba\d+(?::r\d+)?\b/gu;
  return (text.match(keys) ?? []).some(key => !sources.some(s => s.match(keys)?.includes(key)));
}

// A summary can pair two genuine version numbers from different releases.
// Require a proven pair or an explicit one-platform follow-up for each
// number. Two independent mentions alone say nothing about their grouping.
function releaseGroups(text: string) {
  if (!/\d+\.\d+\.\d+/u.test(text)) return [];
  const platform = /\b(mac(?:os)?|android|ios|windows)\s*v?(\d+\.\d+\.\d+)(?!\d|\.\d|-)/giu;
  const label = (m: RegExpExecArray) => m[1]!.toLowerCase().replace(/^macos$/u, "mac") + "@" + m[2];
  return text.split(/[。！？!?；;\n]|(?<=\.)\s+/u).flatMap(line => {
    const parts = [...line.matchAll(platform)];
    if (parts.length === 1 && (released.test(line) ||
        /(?:仅|只)(?:发布|更新|补发)?\s*(?:mac|android|ios|windows)|\bonly (?:mac|android|ios|windows)\b/iu.test(line) &&
        /发布|上线|更新|补发|\b(?:released|updated)\b/iu.test(line))) return [[label(parts[0]!)]];
    if (!/发布|上线|\brelease(?:s|d)?\b/iu.test(line)) return [];
    return parts.slice(1).flatMap((b, i) => {
      const a = parts[i]!;
      if (!/^(?:[\s、，,和与/&]|\band\b)+$/iu.test(line.slice(a.index + a[0].length, b.index))) return [];
      const labels = [a, b].map(label).sort();
      if (labels[0]!.split("@")[0] === labels[1]!.split("@")[0]) return [];
      return [labels];
    });
  });
}

export function conflictsWithRelease(evidence: string[], text: string) {
  const pairs = releaseGroups(text).filter(group => group.length === 2);
  if (pairs.length) {
    const linked = evidence.flatMap(releaseGroups);
    if (pairs.some(pair => linked.some(row => row.length === 2 && row.some(p => pair.includes(p))) &&
        pair.every(p => linked.some(row => row.includes(p))) &&
        !linked.some(row => row[0] === pair[0] && row[1] === pair[1]))) return true;
  }
  const claims = releaseStatements(text);
  if (!claims.length) return false;
  const facts = evidence.flatMap(releaseStatements);
  return claims.some(claim => {
    const matching = facts.filter(f => f.version === claim.version && (!claim.target || !f.target || claim.target === f.target));
    if (new Set(matching.map(f => f.target).filter(Boolean)).size > 1) return false;
    return matching.length > 0 && matching.at(-1)!.pending !== claim.pending;
  });
}

export function contradictsSession(entries: UnnumberedEvidence[], title: string, description: string) {
  const primary = entries.filter(e => e.isSession && !e.secondary);
  if (!primary.length) return false;
  if (conflictsWithRelease(primary.map(e => e.text), title + "\n" + description)) return true;
  // Questions are not findings. An explicit later retraction or confirmation supersedes an earlier answer.
  if (located.test(title) || located.test(description)) {
    const facts = primary.flatMap(e => asserted(e.text));
    // “已定位到东厅”限定了范围，不能把同句里的“原因待核实”升级成结论。
    const finding = facts.findLast(s => uncertain.test(s) || located.test(s) && !boundedLocation(s));
    if (finding && uncertain.test(finding) && !located.test(finding)) {
      return [title, description].flatMap(asserted).some(clause => {
        if (!located.test(clause)) return false;
        const scope = boundedLocation(clause);
        return !scope || !facts.some(fact => boundedLocation(fact) === scope);
      });
    }
  }
  const decision = primary.filter(e => e.role === "user").flatMap(e => asserted(e.text))
    .findLast(s => stop.test(s) || resumed.test(s) || inProgress.test(s));
  return !!decision && stopped(decision) &&
    (inProgress.test(title) || inProgress.test(description) && !stopped(title)) && !resumed.test(description);
}

export function sampleDayEvidence(entries: UnnumberedEvidence[], limit: number): DayEvidence[] {
  const buckets = new Map<string, UnnumberedEvidence[]>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.role, entry.source]);
    const bucket = buckets.get(key) ?? [];
    bucket.push(entry);
    buckets.set(key, bucket);
  }
  // 每段先给不同角色各留一个来源，再把预算分给其他来源。
  const groups = [...buckets.values()], firstRole = new Map<DayRole, UnnumberedEvidence[]>();
  for (const group of groups) if (!firstRole.has(group[0]!.role)) firstRole.set(group[0]!.role, group);
  const preferred = [...firstRole.values()];
  const selected = [...preferred, ...groups.filter(group => !preferred.includes(group))].slice(0, limit);
  const counts = selected.map(() => 0);
  let remaining = Math.min(limit, selected.reduce((sum, group) => sum + group.length, 0));
  while (remaining > 0) for (const [i, group] of selected.entries()) {
    if (!remaining || counts[i]! >= group.length) continue;
    counts[i] = counts[i]! + 1;
    remaining--;
  }
  const sample = selected.flatMap((group, index) => {
    const ordered = [...group].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const count = counts[index]!;
    if (ordered.length <= count) return ordered;
    if (ordered[0]?.isSession) {
      // 取样时保住最后的回答和用户改口。没有改口时仍留首尾，录音各方的配额不受影响。
      if (count === 1) return ordered.slice(-1);
      if (ordered[0].role === "user" || ordered[0].role === "assistant") {
        const decisions = ordered.slice(0, -1).filter(e => e.role === "user"
          ? stop.test(e.text) || resumed.test(e.text) || interruption.test(e.text)
          : released.test(e.text) || stopped(e.text));
        const keep = new Set([ordered.at(-1)!, ...decisions.slice(-(count - 1))]);
        if (keep.size > 1) {
          for (const e of ordered) if (keep.size < count) keep.add(e);
          return ordered.filter(e => keep.has(e));
        }
      }
    }
    if (count === 1) return [ordered[Math.floor((ordered.length - 1) / 2)]!];
    return Array.from({ length: count }, (_, i) => ordered[Math.round(i * (ordered.length - 1) / (count - 1))]!);
  });
  // 一批消息常只有首末时间。角色分桶后按原来的次序还原，别把所有用户发言挪到所有回答之前。
  const picked = new Set(sample);
  return entries.filter(entry => picked.has(entry)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
    .map((entry, i) => ({ ...entry, key: `r${i + 1}` }));
}
