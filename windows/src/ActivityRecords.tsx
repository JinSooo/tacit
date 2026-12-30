import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { ArrowUpRightIcon, CaretDownIcon, LockIcon } from "@phosphor-icons/react";
import { api } from "./api";
import { speakerDisplayName } from "./audioWords";
import type { HistoryRecord, RecordSummary } from "./backendTypes";
import { dayTitle } from "./dates";
import { isConversation } from "./record/ConversationDetail";
import { formatTime, type Lang } from "./i18n";
import type { SearchHitRange } from "../../packages/record/search-snippet";
import { isSession, recordTitle } from "./day/model";
import { dayWords } from "./day/words";
import { isSkeleton, recordSourceApp, SourceIcon } from "./SourceIcons";
import { useDisclosure } from "./ReaderState";
import { LocatePassage } from "./search/focus";
import { CopyButton } from "./ui/CopyButton";
import { Loading, LoadFailed } from "./ui/States";
import { useResource } from "./useResource";
import { requestErrorMessage, words } from "./words";

export async function fetchRecords(key: string, signal: AbortSignal) {
  const ids = key ? key.split(",") : [];
  const result: HistoryRecord[] = [];
  for (let start = 0; start < ids.length; start += 8) {
    signal.throwIfAborted();
    const batch = await Promise.all(ids.slice(start, start + 8).map(api.record));
    result.push(...batch.filter((record): record is HistoryRecord => record !== null));
  }
  return result;
}

export function durationText(ms: number, lang: Lang) {
  const minutes = Math.floor(ms / 60_000);
  const zh = lang === "zh";
  if (!minutes) return zh ? "不到 1 分钟" : "Less than a minute";
  const hours = Math.floor(minutes / 60);
  const remaining = minutes % 60;
  if (!hours) return zh ? `${minutes} 分钟` : `${minutes} min`;
  if (!remaining) return zh ? `${hours} 小时` : `${hours} hr`;
  return zh ? `${hours} 小时 ${remaining} 分` : `${hours} hr ${remaining} min`;
}

/** Like the short speech samples, audio details show seconds below a minute. */
export function recordingDuration(ms: number, lang: Lang) {
  if (ms >= 1_000 && ms < 60_000) {
    const seconds = Math.round(ms / 1000);
    if (seconds < 60) return lang === "zh" ? `${seconds} 秒` : `${seconds} sec`;
    return durationText(60_000, lang);
  }
  return durationText(ms, lang);
}

export function recordDuration(record: RecordSummary) {
  return Math.max(0, (Date.parse(record.t_end ?? "") || Date.parse(record.t_start)) - Date.parse(record.t_start));
}

export function readingText(record: Pick<HistoryRecord, "body" | "source">, lang: Lang) {
  let body = record.body;
  if (lang === "en" && (isConversation(record) || record.source.endsWith(".session"))) {
    body = body.replace(/^(\[\d{2}:\d{2}:\d{2}\]\s*)?(我|对方(?:\s*\d+)?|其他人|说话人未确认)([：:])/gm,
      (_match, at: string | undefined, label: string, colon: string) => `${at ?? ""}${speakerDisplayName(label, lang)}${colon}`)
      .replace(/^\[我\]/gm, "[Me]");
  }
  return isSkeleton(record.source)
    ? body.split("\n").reduce((lines, sourceLine) => {
      const line = sourceLine.trim();
      const last = lines.at(-1);
      const short = !!line && Array.from(line).length <= 12;
      if (short && last?.short) last.text += " · " + line;
      else lines.push({ text: line, short });
      return lines;
    }, [] as { text: string; short: boolean }[]).map(line => line.text).join("\n")
    : body;
}

export function RecordText({ record, lang, actions, folded = false, foldedLabel, showCopy = true, searchRange }: {
  record: HistoryRecord; lang: Lang; actions?: React.ReactNode; folded?: boolean; foldedLabel?: string; showCopy?: boolean;
  searchRange?: SearchHitRange;
}) {
  const t = words(lang);
  const body = useRef<HTMLParagraphElement>(null);
  const locate = useContext(LocatePassage);
  const [rawOpen, setRawOpen] = useDisclosure(`raw:${record.id}:${folded}`, !folded);
  const [showAll, setShowAll] = useDisclosure<boolean>(`raw-more:${record.id}:${folded}`, false);
  const [overflow, setOverflow] = useState(false);
  const located = searchRange !== undefined;
  useEffect(() => {
    if (!body.current || showAll || located) return;
    const element = body.current;
    const observer = new ResizeObserver(() => setOverflow(element.scrollHeight > element.clientHeight + 1));
    observer.observe(element);
    return () => observer.disconnect();
  }, [record.body, showAll, rawOpen, located]);
  return <div className="record-text">
    {(showCopy || actions) && <div className="record-actions">
      {showCopy && <CopyButton text={record.body} lang={lang} />}
      {actions}
    </div>}
    {folded && <button className="text-button neutral raw-disclosure" aria-expanded={rawOpen} onClick={() => setRawOpen(!rawOpen)}>
      <CaretDownIcon className="record-caret" size={12} aria-hidden />{foldedLabel ?? t.raw}
    </button>}
    {rawOpen && <><p ref={body} className={showAll || searchRange ? "raw-body" : "raw-body clipped"}>
      {searchRange ? <>{record.body.slice(0, searchRange.start)}<mark ref={locate}>{record.body.slice(searchRange.start, searchRange.end)}</mark>{record.body.slice(searchRange.end)}</>
        : readingText(record, lang)}
    </p>
    {!searchRange && overflow && <button className="text-button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>{showAll ? t.collapse : t.expandAll}</button>}</>}
  </div>;
}

export type OpenRecord = (id: string, changed: () => void) => void;

export function PrivateBadge({ lang, group = false }: { lang: Lang; group?: boolean }) {
  const label = group ? dayWords(lang).private : words(lang).searchPrivateRecord;
  const help = group ? label : words(lang).privateRecordHelp;
  return <span className="muted record-badge" role="img" aria-label={label} title={help}><LockIcon size={12} aria-hidden /></span>;
}

export function RecordBadges({ records, lang }: { records: RecordSummary[]; lang: Lang }) {
  const t = words(lang);
  return <>
    {records.some(record => record.capture?.method === "ocr") && <span className="muted record-badge">{t.searchScreenText}</span>}
    {records.some(record => record.sensitivity === "redacted" || (record.redactions ?? 0) > 0) && <span className="muted record-badge">{t.searchSecretsHidden}</span>}
    {records.some(record => record.sensitivity === "private") && <PrivateBadge lang={lang} group={records.length > 1} />}
  </>;
}

/** One original record on the same columns as a timeline line: when, what, how long. */
export function RecordRow({ record, lang, open, title, knownTime, until }: {
  record: RecordSummary; lang: Lang; open: (id: string) => void;
  /** Says something better than the record's own title, for example the app's name below a segment of the same name. */ title?: string;
  /** What the line above already says. The same time is not written twice. */ knownTime?: string;
  /** The end of the last of several records shown as one. */ until?: string;
}) {
  const start = formatTime(record.t_start, lang), end = formatTime(until ?? record.t_end, lang);
  const showEnd = !!end && start !== end && (until !== undefined || record.kind !== "event");
  const time = showEnd ? start + "–" + end : start;
  const duration = recordDuration(until ? { ...record, t_end: until } : record);
  const name = title ?? recordTitle(record, lang);
  return <button type="button" className="record-row" onClick={() => open(record.id)} aria-label={`${name}, ${time}, ${words(lang).raw}`}>
    <span className="nested-record-time mono-numbers">{time !== knownTime && <>{start}{showEnd && <><br />{end}</>}</>}</span>
    <span className="nested-record-dot" aria-hidden />
    <span className="nested-record-title">{name}<RecordBadges records={[record]} lang={lang} /></span>
    {duration >= 60_000 && <span className="nested-record-duration mono-numbers">{durationText(duration, lang)}</span>}
  </button>;
}

/** A record that a task or a fact rests on: what it is, then the day and the minute. */
export function EvidenceRow({ record, lang, open }: { record: RecordSummary; lang: Lang; open: (id: string) => void }) {
  return <button type="button" className="evidence-row" onClick={() => open(record.id)}>
    <SourceIcon app={recordSourceApp(record)} lang={lang} size={20} />
    <span className="evidence-text"><span>{recordTitle(record, lang, isSession(record.source))}</span>
      {record.t_start?.includes("T") && Number.isFinite(Date.parse(record.t_start)) &&
        <time className="mono-numbers" dateTime={record.t_start}>{dayTitle(new Date(record.t_start), lang)} {formatTime(record.t_start, lang)}</time>}</span>
    <ArrowUpRightIcon className="evidence-arrow" size={13} aria-hidden />
  </button>;
}

/** Originals by ID, latest first. */
export function RecordList({ ids, lang, openRecord, changed }: {
  ids: string; lang: Lang; openRecord: OpenRecord; changed: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const load = useCallback(async (signal: AbortSignal) => {
    const records = await fetchRecords(ids, signal);
    return records.sort((a, b) => Date.parse(b.t_start) - Date.parse(a.t_start));
  }, [ids]);
  const { data, error } = useResource(ids + ":" + revision, load);
  const t = words(lang);
  if (error) return <LoadFailed lang={lang} retry={() => setRevision(value => value + 1)}>{requestErrorMessage(error, lang)}</LoadFailed>;
  if (!data) return <Loading lang={lang} label={t.readingRecords} />;
  if (!data.length) return <p className="muted">{t.recordUnavailable}</p>;
  return data.map(record => <EvidenceRow key={record.id} record={record} lang={lang} open={id => openRecord(id, () => {
    setRevision(value => value + 1);
    changed();
  })} />);
}
