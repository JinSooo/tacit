import { AGENT_SESSION_NAMES } from "../../../packages/record/agent-tools";
import { captureStatus } from "../captureStatus";
import { speakerDisplayName } from "../audioWords";
import type { HistoryRecord, StatusSnapshot } from "../backendTypes";
import { toDayKey } from "../dates";
import { recordTitle } from "../day/model";
import { formatTime, type Lang } from "../i18n";
import type { readLocalTimeline } from "../localTimeline";
import { audioSource } from "../search/askText";
import { withoutSpeakerMarkers } from "../search/snippet";
import { recordSourceApp, sourceLabel } from "../SourceIcons";
import { unionRanges } from "../timeRanges";
import { listedText, segmentTimes } from "../timeline/rows";
import { panelWords } from "./words";

export const hour = 3_600_000;

export function latestActivity(day: string, timeline: Awaited<ReturnType<typeof readLocalTimeline>> | undefined, lang: Lang) {
  const latest = timeline?.rows.find(({ item }) => item.title.trim());
  if (!latest) return;
  const { item, draft } = latest;
  return { ...listedText(item, draft, lang), times: segmentTimes(item, day, lang), start: Date.parse(item.t_start),
    end: item.active_seconds > 0 ? Date.parse(item.t_end) : undefined, ids: new Set(item.record_ids ?? []) };
}

const context = (record: HistoryRecord, key: "app" | "chat" | "repo" | "cwd") => record.context?.[key]?.trim() || undefined;
const windowSource = (r: HistoryRecord) => /^(mac|windows)\.(screen|browser)$/.test(r.source);
const screenSource = (r: HistoryRecord) => r.source === "mac.screen" || r.source === "windows.screen";
const chatName = (run: HistoryRecord[]) => run.map(row => context(row, "chat")).find(Boolean);

function joins(record: HistoryRecord, run: HistoryRecord[]) {
  const app = context(record, "app"), place = context(record, "repo") ?? context(record, "cwd");
  if (!app && place) return run.every(row => !context(row, "app") && row.source === record.source && (context(row, "repo") ?? context(row, "cwd")) === place);
  if (!app || !run.every(row => context(row, "app") === app)) return false;
  const chat = context(record, "chat"), previous = chatName(run);
  if (chat && previous) return chat.replace(/\s/g, "") === previous.replace(/\s/g, "");
  if (chat) return run.every(screenSource);
  if (previous) return screenSource(record);
  return (windowSource(record) && run.every(windowSource)) || (record.source === run[0].source && record.title === run[0].title);
}

export function recentActivity(records: HistoryRecord[], latest: ReturnType<typeof latestActivity>, lang: Lang) {
  const runs: HistoryRecord[][] = [];
  for (const row of records) {
    const last = runs.at(-1);
    if (last && joins(row, last) && Date.parse(last.at(-1)!.t_start) - Date.parse(row.t_end ?? row.t_start) <= 300_000) last.push(row);
    else if (runs.length === 6) break;
    else runs.push([row]);
  }
  return runs.flatMap(run => {
    const record = run.find(row => context(row, "chat")) ?? run[0];
    const chat = chatName(run);
    const app = context(record, "app") && sourceLabel(recordSourceApp(record), lang);
    const tool = AGENT_SESSION_NAMES[record.source];
    const l = panelWords(lang);
    const clipboardApp = app && app !== sourceLabel({ source: record.source }, lang) ? app : undefined;
    const title = chat || (record.source === "mac.clipboard" && record.body
      ? (clipboardApp ? l.copiedFrom(clipboardApp) : l.copiedText) : recordTitle(record, lang, true));
    if (latest) {
      const inCurrent = (row: HistoryRecord) => {
        const start = Date.parse(row.t_start), end = Number.isFinite(latest.end) ? latest.end! : latest.start;
        return start >= latest.start - 60_000 && start <= end + 60_000;
      };
      if (run.every(row => audioSource(row.source) && latest.ids.has(row.id))
        || (latest.title.trim() === title.trim() && run.some(inCurrent))) return [];
    }
    let host: string | undefined;
    try { host = new URL(record.context?.url ?? "").hostname; } catch { /* No readable site. */ }
    const text = withoutSpeakerMarkers(record.body ?? "", record.source).replace(/\s+/g, " ").trim();
    const extra = record.context?.extra;
    const speaker = String(extra?.from_me) === "1" ? speakerDisplayName("我", lang) : extra?.sender;
    const message = chat && typeof speaker === "string" && speaker !== chat && text
      ? `${speaker}${lang === "zh" ? "：" : ": "}${text}` : text;
    const place = (context(record, "repo") ?? context(record, "cwd"))?.split(/[\\/]/).filter(Boolean).at(-1);
    const origin = tool && [tool, place].filter(Boolean).join(l.comma);
    const detail = origin || host || (!chat && (windowSource(record) || record.source === "mac.app") && app) || message;
    return [{ id: record.id, date: toDayKey(new Date(record.t_start)), time: formatTime(run.at(-1)!.t_start, lang), title, detail: detail === title ? undefined : detail }];
  }).slice(0, 5);
}

export function activitySpans(records: HistoryRecord[], now: number) {
  return records.flatMap(row => {
    const start = Math.max(now - hour, Date.parse(row.t_start)), end = Math.min(now, Date.parse(row.t_end ?? ""));
    return start < end ? [[start, end] as [number, number]] : [];
  });
}

export function activeDuration(spans: [number, number][], now: number) {
  return unionRanges(spans, [now - hour, now]).reduce((total, [start, end]) => total + end - start, 0);
}

export function capturePresentation(snapshot: StatusSnapshot | undefined, lang: Lang) {
  if (!snapshot) return;
  if (snapshot.initialHistoryChoice) return { title: panelWords(lang).notStarted, kind: "idle" };
  const { title, detail, recording, listening, settled, attention } = captureStatus(snapshot, lang);
  return { title, detail, settled, attention, kind: snapshot.paused ? "paused" : listening ? "listening" : recording ? "recording" : "idle" };
}
