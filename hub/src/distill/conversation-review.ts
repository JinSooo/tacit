import type { Lang } from "../../../packages/i18n/language.ts";
import { conversationsIn, groupSummaryLines, selfSummarizingDevices, speakerNamer, storedSummarySnapshot, summaryInputRevisions,
  summaryState, type ConversationGroup } from "../conversations.ts";
import type { HubDB } from "../db.ts";
import { AUDIO_SOURCES, isLocalMacAudio } from "../record-sources.ts";
import { redactString } from "../redact.ts";
import { skeletonMaterial } from "./material.ts";
import { daySchema, fitSentences } from "./prompts.ts";
import conversationSummary from "./prompts/conversation-summary.json";
import { DAY_DESCRIPTION_WORDS } from "./prompts/en.ts";

// Allow one full 1h / 6h / 24h summary retry schedule from the end of the recording.
const SUMMARY_WAIT_MS = conversationSummary.rules.failureBackoffHours.reduce((total, hours) => total + hours, 0) * 3_600_000;

export type ConversationText = { id: string; version: string; title: string; description: string; recordIds: string[] };
type ReviewRecord = { id: string; source: string; corrected?: boolean };
export type ConversationReview = (records: ReviewRecord[], combinedAudio?: ReviewRecord[]) => ConversationText | "waiting" | undefined;
type SummaryFailed = (group: ConversationGroup, turns: ReturnType<typeof groupSummaryLines>) => boolean;

export function conversationReview(hub: HubDB, start: number, end: number, now: number, lang: Lang, failed: SummaryFailed): ConversationReview {
  let groups: Map<string, ConversationGroup> | undefined;
  let namer: ReturnType<typeof speakerNamer> | undefined;
  let phones: Set<string> | undefined;
  const decisions = new Map<string, ReturnType<ConversationReview>>();
  const lineCounts = new Map<string, number>();
  const decide = (group: ConversationGroup, source: string): ReturnType<ConversationReview> => {
    const saved = storedSummarySnapshot(hub, group);
    if (saved) {
      const line = (text: string) => redactString(text).text.replace(/\s*[\r\n\u2028\u2029]+\s*/gu, " ").trim();
      const descriptionLimit = lang === "en" ? DAY_DESCRIPTION_WORDS : daySchema(lang).properties.items.items.properties.description.maxLength;
      return { id: group.id, version: saved.version, recordIds: group.record_ids, title: line(saved.summary.title),
        description: fitSentences(line(saved.summary.summary), lang, descriptionLimit, 2) ?? "" };
    }
    if (now - group.end_ms >= SUMMARY_WAIT_MS || !summaryInputRevisions(hub, group)) return;
    // Only wait for a writer that exists: this Mac for its own recordings, a phone only while its summaries are on.
    phones ??= selfSummarizingDevices(hub);
    if (source === "android.audio" ? !group.device || !phones.has(group.device) : !isLocalMacAudio(hub, group.record_ids)) return;
    namer ??= speakerNamer(hub);
    const turns = groupSummaryLines(hub, group, namer());
    if (summaryState(group, turns, null) === "waiting" && !failed(group, turns)) return "waiting";
  };
  const groupOf = (id: string) => {
    groups ??= new Map(conversationsIn(hub, start, end).flatMap(group => group.record_ids.map(id => [id, group])));
    let group = groups.get(id);
    if (!group) {
      // A saved segment can keep its original day after a change of time zone.
      const record = hub.db.prepare<[string], { t_start_ms: number; device: string }>(
        "SELECT t_start_ms,device FROM records WHERE id=?").get(id);
      if (!record) return;
      group = conversationsIn(hub, record.t_start_ms, record.t_start_ms, record.device).find(group => group.record_ids.includes(id));
      if (group) for (const member of group.record_ids) groups.set(member, group);
    }
    return group;
  };
  const decision = (group: ConversationGroup, source: string) => {
    if (!decisions.has(group.id)) decisions.set(group.id, decide(group, source));
    return decisions.get(group.id);
  };
  const lineCount = (group: ConversationGroup) => {
    if (!lineCounts.has(group.id)) {
      namer ??= speakerNamer(hub);
      lineCounts.set(group.id, groupSummaryLines(hub, group, namer()).length);
    }
    return lineCounts.get(group.id)!;
  };
  return (records, combinedAudio) => {
    const material = records.filter(r => !skeletonMaterial(r.source, r.corrected ? "manual.correction" : undefined));
    if (combinedAudio) {
      const options = new Map<ConversationGroup, ConversationText>();
      for (const record of combinedAudio) {
        const group = groupOf(record.id);
        const text = group && decision(group, record.source);
        if (group && text && text !== "waiting") options.set(group, text);
      }
      // With one ready summary, use it immediately. With two or more, prefer
      // the one with the most usable utterances; ties keep the first recording.
      if (options.size <= 1) return options.values().next().value;
      return [...options].sort(([a], [b]) => lineCount(b) - lineCount(a) || a.start_ms - b.start_ms || a.id.localeCompare(b.id))[0]![1];
    }
    const first = material[0];
    if (!first || !material.every(r => AUDIO_SOURCES.has(r.source))) return;
    const group = groupOf(first.id);
    if (!group || !material.every(r => groups!.get(r.id) === group)) return;
    return decision(group, first.source);
  };
}
