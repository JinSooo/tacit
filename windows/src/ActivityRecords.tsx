import { useCallback, useEffect, useRef, useState } from "react";
import { CaretDownIcon, CopyIcon } from "@phosphor-icons/react";
import { api } from "./api";
import type { HistoryRecord, TimelineItem } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { formatTime, type Lang } from "./i18n";
import { isSkeleton, SourceIcon, sourceLabel } from "./SourceIcons";
import { DelayedMessage } from "./DelayedMessage";
import { useResource } from "./useResource";
import { words } from "./words";

async function fetchRecords(key: string) {
  const ids = key ? key.split(",") : [];
  const result: HistoryRecord[] = [];
  for (let start = 0; start < ids.length; start += 8) {
    const batch = await Promise.all(ids.slice(start, start + 8).map(api.record));
    result.push(...batch.filter((record): record is HistoryRecord => record !== null));
  }
  return result.sort((a, b) => Date.parse(a.t_start) - Date.parse(b.t_start));
}

function duration(record: HistoryRecord, lang: Lang) {
  const ms = Date.parse(record.t_end ?? "") - Date.parse(record.t_start);
  if (!(ms > 0)) return "";
  const minutes = Math.floor(ms / 60_000);
  const zh = lang === "zh";
  if (!minutes) return zh ? "不到 1 分钟" : "Less than a minute";
  const hours = Math.floor(minutes / 60);
  const remaining = minutes % 60;
  if (!hours) return zh ? `${minutes} 分钟` : `${minutes} min`;
  return zh ? `${hours} 小时 ${remaining} 分` : `${hours} hr ${remaining} min`;
}

function readingText(record: HistoryRecord, lang: Lang) {
  let body = record.body;
  if (lang === "en") {
    body = body.replace(/^(\[\d{2}:\d{2}:\d{2}\]\s*)?我([：:])/gm, "$1Me$2")
      .replace(/^\[我\]/gm, "[Me]")
      .replace(/^(\[\d{2}:\d{2}:\d{2}\]\s*)?对方(?:\s*(\d+))?([：:])/gm,
        (_match, at: string | undefined, n: string | undefined, colon: string) => `${at ?? ""}${n ? "Speaker " + n : "Others"}${colon}`);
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

function RecordText({ record, lang }: { record: HistoryRecord; lang: Lang }) {
  const t = words(lang);
  const body = useRef<HTMLParagraphElement>(null);
  const [showAll, setShowAll] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState(false);
  const reset = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  useEffect(() => {
    if (!body.current || showAll) return;
    const element = body.current;
    const observer = new ResizeObserver(() => setOverflow(element.scrollHeight > element.clientHeight + 1));
    observer.observe(element);
    return () => observer.disconnect();
  }, [record.body, showAll]);

  async function copy() {
    setError(false);
    try {
      await navigator.clipboard.writeText(record.body);
      setCopied(true);
      window.clearTimeout(reset.current);
      reset.current = window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setError(true);
    }
  }

  return <div className="record-text">
    <div className="record-actions">
      <button className="text-button" onClick={() => void copy()}><CopyIcon size={14} />{copied ? t.copied : t.copy}</button>
    </div>
    {error && <p role="alert" className="attention">{t.couldNotFinish}</p>}
    <p ref={body} className={showAll ? "raw-body" : "raw-body clipped"}>{readingText(record, lang)}</p>
    {overflow && <button className="text-button" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>{showAll ? t.collapse : t.expandAll}</button>}
  </div>;
}

function RecordRow({ record, lang, sameTitle }: { record: HistoryRecord; lang: Lang; sameTitle: boolean }) {
  const [open, setOpen] = useState(false);
  const t = words(lang);
  const app = { source: record.source, app: record.context?.app };
  const source = sourceLabel(app, lang);
  const start = formatTime(record.t_start, lang);
  const end = formatTime(record.t_end, lang);
  const detail = [sameTitle ? undefined : source, start === end || !end ? start : start + "–" + end, duration(record, lang)]
    .filter(Boolean).join(" · ");
  return <div className="original-record">
    <button className="record-row" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={`${record.title || source}, ${t.raw}`}>
      <SourceIcon size={20} app={app} lang={lang} />
      <span className="record-caption"><strong>{sameTitle ? source : record.title || source}</strong><span className="muted mono-numbers">{detail}</span></span>
      <CaretDownIcon className="record-caret" size={12} aria-hidden />
    </button>
    {open && <RecordText record={record} lang={lang} />}
  </div>;
}

export function OriginalRecords({ records, lang, title }: { records: HistoryRecord[]; lang: Lang; title?: string }) {
  const t = words(lang);
  const [showBackground, setShowBackground] = useState(false);
  const content = records.filter(record => !isSkeleton(record.source));
  const background = content.length ? records.filter(record => isSkeleton(record.source)) : [];
  const row = (record: HistoryRecord) => <RecordRow key={record.id} record={record} lang={lang}
    sameTitle={records.length === 1 && record.title.trim() === title?.trim()} />;

  return <>
    {(content.length ? content : records).map(row)}
    {background.length > 0 && <div className="background-records">
      <button className="text-button neutral" aria-expanded={showBackground} onClick={() => setShowBackground(!showBackground)}>
        <CaretDownIcon className="record-caret" size={12} aria-hidden />{t.backgroundRecords(background.length)}
      </button>
      {showBackground && background.map(row)}
    </div>}
  </>;
}

export function ActivityRecords({ day, item, draft, lang, changed, taskHistory }: {
  day: string; item: TimelineItem; draft: boolean; lang: Lang; changed: () => void; taskHistory: () => void;
}) {
  const t = words(lang);
  const memberKey = [...new Set(item.record_ids ?? [])].join(",");
  const load = useCallback(() => fetchRecords(memberKey), [memberKey]);
  const records = useResource(memberKey, load, 30_000);
  const [dialog, setDialog] = useState<"correct" | "delete">();
  const [membersToDelete, setMembersToDelete] = useState<string[]>([]);
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState(false);

  async function submit() {
    setBusy(true);
    setFailure(false);
    try {
      if (dialog === "delete") await api.deleteSegment(day, item.id, membersToDelete);
      else await api.correctSegment(day, item.id, description.trim());
      setDialog(undefined);
      changed();
    } catch {
      setFailure(true);
    } finally {
      setBusy(false);
    }
  }

  return <div className="activity-records">
    {records.data === undefined && !records.error && <DelayedMessage text={t.readingRecords} />}
    {Boolean(records.error) && <p className="attention" role="alert">{t.couldNotFinish}</p>}
    {records.data?.length === 0 && <p className="muted">{t.recordUnavailable}</p>}
    {records.data && <OriginalRecords records={records.data} lang={lang} title={item.title} />}
    {(item.thread_id || !draft && memberKey) && <div className="activity-actions">
      {item.thread_id && <button className="text-button" onClick={taskHistory}>{t.taskHistory}</button>}
      {!draft && memberKey && <>
        <button className="text-button" onClick={() => { setDescription(item.description ?? ""); setFailure(false); setDialog("correct"); }}>{t.correct}</button>
        <button className="text-button attention delete-activity" onClick={() => {
          setMembersToDelete(memberKey.split(","));
          setFailure(false);
          setDialog("delete");
        }}>{t.delete}</button>
      </>}
    </div>}
    {dialog && <ConfirmDialog title={dialog === "delete" ? t.deleteActivity : t.correct} close={() => { if (!busy) setDialog(undefined); }}>
      <form onSubmit={event => { event.preventDefault(); void submit(); }}>
        {dialog === "delete" ? <p>{t.deleteCount(membersToDelete.length)}</p> :
          <textarea autoFocus required rows={4} maxLength={160} aria-label={t.correct} value={description} onChange={event => setDescription(event.target.value)} />}
        {failure && <p role="alert" className="attention">{t.couldNotFinish}</p>}
        <div className="dialog-actions">
          <button type="button" className="text-button neutral" autoFocus={dialog === "delete"} disabled={busy} onClick={() => setDialog(undefined)}>{t.cancel}</button>
          <button type="submit" className={dialog === "delete" ? "text-button attention" : "text-button"}
            disabled={busy || dialog === "correct" && (!description.trim() || /[\r\n\t]/.test(description.trim()))}>{dialog === "delete" ? t.delete : t.save}</button>
        </div>
      </form>
    </ConfirmDialog>}
  </div>;
}

export function RecentRecords({ ids, lang }: { ids: string; lang: Lang }) {
  const load = useCallback(() => fetchRecords(ids), [ids]);
  const { data, error } = useResource(ids, load);
  const t = words(lang);
  if (error) return <p className="attention" role="alert">{t.couldNotFinish}</p>;
  if (!data) return <DelayedMessage text={t.readingRecords} />;
  return <OriginalRecords records={data} lang={lang} />;
}
