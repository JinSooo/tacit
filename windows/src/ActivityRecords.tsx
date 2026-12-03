import { useCallback, useEffect, useRef, useState } from "react";
import { CaretDownIcon, CaretRightIcon, CopyIcon } from "@phosphor-icons/react";
import { api, RequestError } from "./api";
import { speakerDisplayName } from "./audioWords";
import type { HistoryRecord, RecordSummary, TimelineItem } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { isConversation } from "./ConversationDetail";
import { formatTime, type Lang } from "./i18n";
import type { SearchHitRange } from "../../packages/record/search-snippet";
import { isSkeleton, recordDisplayTitle, recordSourceApp, SourceIcon, sourceLabel } from "./SourceIcons";
import { DelayedMessage } from "./DelayedMessage";
import { useDisclosure } from "./ReaderState";
import { useResource } from "./useResource";
import { words } from "./words";

async function fetchRecords(key: string, signal: AbortSignal) {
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
  return zh ? `${hours} 小时 ${remaining} 分` : `${hours} hr ${remaining} min`;
}

export function recordDuration(record: RecordSummary) {
  return Math.max(0, (Date.parse(record.t_end ?? "") || Date.parse(record.t_start)) - Date.parse(record.t_start));
}

export function readingText(record: Pick<HistoryRecord, "body" | "source">, lang: Lang) {
  let body = record.body;
  if (lang === "en" && (isConversation(record) || record.source.endsWith(".session"))) {
    body = body.replace(/^(\[\d{2}:\d{2}:\d{2}\]\s*)?(我|对方(?:\s*\d+)?|其他人)([：:])/gm,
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

export function RecordCopyButton({ text, lang }: { text: string; lang: Lang }) {
  const t = words(lang);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const reset = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  async function copy() {
    setError(false);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.clearTimeout(reset.current);
      reset.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setError(true);
    }
  }
  return <>
    <button className="text-button" onClick={() => void copy()}><CopyIcon size={14} />{copied ? t.copied : t.copy}</button>
    {error && <span role="alert" className="attention">{t.couldNotFinish}</span>}
  </>;
}

export function RecordText({ record, lang, actions, folded = false, foldedLabel, showCopy = true, searchRange }: {
  record: HistoryRecord; lang: Lang; actions?: React.ReactNode; folded?: boolean; foldedLabel?: string; showCopy?: boolean;
  searchRange?: SearchHitRange;
}) {
  const t = words(lang);
  const body = useRef<HTMLParagraphElement>(null);
  const searchHit = useRef<HTMLElement>(null);
  const [rawOpen, setRawOpen] = useDisclosure(`raw:${record.id}:${folded}`, !folded);
  const [showAll, setShowAll] = useDisclosure<boolean>(`raw-more:${record.id}:${folded}`, false);
  const [overflow, setOverflow] = useState(false);
  const hitStart = searchRange?.start, hitEnd = searchRange?.end;
  useEffect(() => {
    searchHit.current?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [hitStart, hitEnd, rawOpen, record.id]);
  useEffect(() => {
    if (!body.current || showAll || hitStart !== undefined) return;
    const element = body.current;
    const observer = new ResizeObserver(() => setOverflow(element.scrollHeight > element.clientHeight + 1));
    observer.observe(element);
    return () => observer.disconnect();
  }, [record.body, showAll, rawOpen, hitStart]);
  return <div className="record-text">
    {(showCopy || actions) && <div className="record-actions">
      {showCopy && <RecordCopyButton text={record.body} lang={lang} />}
      {actions}
    </div>}
    {folded && <button className="text-button neutral raw-disclosure" aria-expanded={rawOpen} onClick={() => setRawOpen(!rawOpen)}>
      <CaretDownIcon className="record-caret" size={12} aria-hidden />{foldedLabel ?? t.raw}
    </button>}
    {rawOpen && <><p ref={body} className={showAll || searchRange ? "raw-body" : "raw-body clipped"}>
      {searchRange ? <>{record.body.slice(0, searchRange.start)}<mark ref={searchHit}>{record.body.slice(searchRange.start, searchRange.end)}</mark>{record.body.slice(searchRange.end)}</>
        : readingText(record, lang)}
    </p>
    {!searchRange && overflow && <button className="text-button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>{showAll ? t.collapse : t.expandAll}</button>}</>}
  </div>;
}

export type OpenRecord = (id: string, changed: () => void) => void;

export function RecordRow({ record, lang, open, sameTitle = false, aligned = false }: {
  record: RecordSummary; lang: Lang; open: (id: string) => void; sameTitle?: boolean; aligned?: boolean;
}) {
  const t = words(lang);
  const app = recordSourceApp(record);
  const source = sourceLabel(app, lang);
  const start = formatTime(record.t_start, lang);
  const end = formatTime(record.t_end, lang);
  const time = start === end || !end ? start : start + "–" + end;
  const duration = recordDuration(record);
  const title = sameTitle ? source : recordDisplayTitle(record, lang) || source;
  const detail = [sameTitle ? undefined : source, time, duration > 0 ? durationText(duration, lang) : undefined]
    .filter(Boolean).join(" · ");
  return <div className="original-record">
    <button className={aligned ? "record-row nested-record-row" : "record-row"} onClick={() => open(record.id)}
      aria-label={`${title}, ${t.raw}`}>
      {aligned ? <>
        <span className="nested-record-time mono-numbers">{time}</span>
        <span className="nested-record-dot" aria-hidden />
        <span className="nested-record-title"><SourceIcon app={app} lang={lang} size={14} />{title}</span>
        {duration >= 60_000 && <span className="nested-record-duration mono-numbers">{durationText(duration, lang)}</span>}
      </> : <>
        <SourceIcon size={20} app={app} lang={lang} />
        <span className="record-caption"><strong>{title}</strong><span className="muted mono-numbers">{detail}</span></span>
      </>}
    </button>
  </div>;
}

export function OriginalRecords({ records, lang, title, aligned = false, memberCount = records.length, disclosureKey, open }: {
  records: HistoryRecord[]; lang: Lang; title?: string; aligned?: boolean; memberCount?: number; disclosureKey?: string; open: (id: string) => void;
}) {
  const t = words(lang);
  const [showBackground, setShowBackground] = useDisclosure<boolean>("background:" + (disclosureKey ?? ""), false);
  const content = records.filter(record => !isSkeleton(record.source));
  const background = content.length ? records.filter(record => isSkeleton(record.source)) : [];
  const row = (record: HistoryRecord) => <RecordRow key={record.id} record={record} lang={lang} aligned={aligned} open={open}
    sameTitle={memberCount === 1 && record.title.trim() === title?.trim()} />;

  return <>
    {(content.length ? content : records).map(row)}
    {background.length > 0 && <div className="background-records">
      <button className="text-button neutral" aria-expanded={showBackground} onClick={() => setShowBackground(!showBackground)}>
        <CaretRightIcon className="background-caret" size={10} aria-hidden />{t.backgroundRecords(background.length)}
      </button>
      {showBackground && background.map(row)}
    </div>}
  </>;
}

export function ActivityRecords({ day, item, draft, lang, changed, openRecord, taskHistory, exclusionAccess, aligned = true }: {
  day: string; item: TimelineItem; draft: boolean; lang: Lang; changed: () => void; openRecord: OpenRecord;
  taskHistory?: () => void; exclusionAccess?: { generation: number; committed: () => void }; aligned?: boolean;
}) {
  const t = words(lang);
  const memberIds = [...new Set(item.record_ids ?? [])];
  const memberKey = memberIds.join(",");
  const load = useCallback((signal: AbortSignal) => fetchRecords(memberKey, signal), [memberKey]);
  const records = useResource(memberKey, load, 30_000);
  const visible = records.data?.filter(record => !draft || record.sensitivity !== "private")
    .sort((a, b) => aligned
      ? Date.parse(b.t_start) - Date.parse(a.t_start) || b.id.localeCompare(a.id)
      : Date.parse(a.t_start) - Date.parse(b.t_start));
  const [dialog, setDialog] = useState<"correct" | "delete" | "exclude">();
  const [membersToDelete, setMembersToDelete] = useState<string[]>([]);
  const [exclusion, setExclusion] = useState<{ day: string; id: string; start: string; members: string[]; generation: number }>();
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string>();
  const canExclude = !!exclusionAccess && memberIds.length > 0 && Number.isFinite(Date.parse(item.t_start));
  const dialogTitle = dialog === "exclude" ? t.excludeActivityFromSummaries : dialog === "delete" ? t.deleteActivity : t.correct;
  const submitLabel = dialog === "exclude" ? t.excludeFromSummaries : dialog === "delete" ? t.delete : t.save;

  async function submit() {
    setBusy(true);
    setFailure(undefined);
    try {
      if (dialog === "delete") await api.deleteSegment(day, item.id, membersToDelete);
      else if (dialog === "exclude") {
        if (!canExclude || !exclusion || exclusionAccess.generation !== exclusion.generation) throw new RequestError(0);
        await api.excludeSegment(exclusion.day, exclusion.id, exclusion.start, exclusion.members, exclusion.generation);
        exclusionAccess.committed();
      } else await api.correctSegment(day, item.id, description.trim());
      setDialog(undefined);
      changed();
    } catch (error) {
      setFailure(dialog === "exclude" && error instanceof RequestError && error.status === 409
        ? t.exclusionSegmentChanged : t.couldNotFinish);
    } finally {
      setBusy(false);
    }
  }

  return <div className="activity-records">
    {records.data === undefined && !records.error && <DelayedMessage text={t.readingRecords} />}
    {Boolean(records.error) && <p className="attention" role="alert">{t.couldNotFinish}</p>}
    {visible?.length === 0 && <p className="muted">{t.recordUnavailable}</p>}
    {visible && <OriginalRecords records={visible} disclosureKey={day + "/" + item.id} lang={lang} title={item.title} aligned={aligned} memberCount={memberIds.length}
      open={id => openRecord(id, changed)} />}
    {(taskHistory || canExclude || !draft && memberKey) && <div className="activity-actions">
      {taskHistory && <button className="text-button" onClick={taskHistory}>{t.taskHistory}</button>}
      {canExclude && <button className="text-button" onClick={() => {
        setExclusion({ day, id: item.id, start: item.t_start, members: memberIds, generation: exclusionAccess.generation });
        setFailure(undefined);
        setDialog("exclude");
      }}>{t.excludeFromSummaries}</button>}
      {!draft && memberKey && <>
        <button className="text-button" onClick={() => { setDescription(item.description ?? ""); setFailure(undefined); setDialog("correct"); }}>{t.correct}</button>
        <button className="text-button attention delete-activity" onClick={() => {
          setMembersToDelete(memberKey.split(","));
          setFailure(undefined);
          setDialog("delete");
        }}>{t.delete}</button>
      </>}
    </div>}
    {dialog && <ConfirmDialog title={dialogTitle} close={() => { if (!busy) setDialog(undefined); }}>
      <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        {dialog === "exclude" ? <p>{t.excludeSummaryExplanation}</p> : dialog === "delete" ? <p>{t.deleteCount(membersToDelete.length)}</p> :
          <textarea autoFocus required rows={4} maxLength={160} aria-label={t.correct} value={description} onChange={event => setDescription(event.target.value)} />}
        {failure && <p role="alert" className="attention">{failure}</p>}
        <div className="dialog-actions">
          <button type="button" className="text-button neutral" autoFocus={dialog !== "correct"} disabled={busy} onClick={() => setDialog(undefined)}>{t.cancel}</button>
          <button type="submit" className={dialog === "delete" ? "text-button attention" : "text-button"}
            disabled={busy || dialog === "exclude" && !canExclude ||
              dialog === "correct" && (!description.trim() || /[\r\n\t]/.test(description.trim()))}>{submitLabel}</button>
        </div>
      </form>
    </ConfirmDialog>}
  </div>;
}

export function RecentRecords({ ids, lang, openRecord, changed }: {
  ids: string; lang: Lang; openRecord: OpenRecord; changed: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const load = useCallback(async (signal: AbortSignal) => {
    const records = await fetchRecords(ids, signal);
    return records.sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start));
  }, [ids]);
  const { data, error } = useResource(ids + ":" + revision, load);
  const t = words(lang);
  if (error) return <p className="attention" role="alert">{t.couldNotFinish}</p>;
  if (!data) return <DelayedMessage text={t.readingRecords} />;
  return <OriginalRecords records={data} disclosureKey="recent" lang={lang} open={id => openRecord(id, () => {
    setRevision(value => value + 1);
    changed();
  })} />;
}
