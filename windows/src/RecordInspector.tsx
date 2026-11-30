import { useCallback, useState } from "react";
import { ArrowsInSimpleIcon, ArrowsOutSimpleIcon, CaretLeftIcon, XIcon } from "@phosphor-icons/react";
import { durationText, recordDuration, RecordText } from "./ActivityRecords";
import { api } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { ConversationBlocks, isConversation } from "./ConversationDetail";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import { SourceIcon, sourceLabel } from "./SourceIcons";
import { useResource } from "./useResource";
import { words } from "./words";

export function RecordInspector({ id, lang, close, deleted, reading, toggleReading, back }: {
  id: string; lang: Lang; close?: () => void; deleted: (id: string) => void;
  reading?: boolean; toggleReading?: () => void;
  back?: { title: string; select: () => void };
}) {
  const t = words(lang);
  const load = useCallback(() => api.record(id), [id]);
  const { data: record, error } = useResource(id, load);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function remove() {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await api.deleteRecord(id);
      deleted(id);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  const current = record?.corrections?.at(-1);
  const readingRecord = record && current ? { ...record, body: current.body } : record;
  const icon = { source: record?.source ?? "", app: record?.context?.app };
  const fields = [[t.app, record?.context?.app], [t.window, record?.context?.window], [t.address, record?.context?.url]]
    .filter(([, value]) => value);
  const date = record && new Intl.DateTimeFormat(lang === "zh" ? "zh-CN" : "en", { month: "short", day: "numeric" }).format(new Date(record.t_start));
  const time = record && formatTime(record.t_start, lang);
  const end = record && formatTime(record.t_end, lang);
  const duration = record ? recordDuration(record) : 0;
  const recordActions = <button className="text-button attention delete-activity" onClick={() => { setFailed(false); setConfirm(true); }}>{t.delete}</button>;
  const Container = close ? "aside" : "div";
  return <Container className="history-inspector">
    {back && <button className="text-button inspector-back" onClick={back.select}><CaretLeftIcon size={12} aria-hidden />{back.title}</button>}
    <div className="inspector-heading">
      {record && <h2>{record.title || sourceLabel(icon, lang)}</h2>}
      {close && <div className="inspector-controls">
        {record && toggleReading && <button className="icon-button" title={reading ? t.returnToDetails : t.readRecord}
          aria-label={reading ? t.returnToDetails : t.readRecord} onClick={toggleReading}>
          {reading ? <ArrowsInSimpleIcon size={16} aria-hidden /> : <ArrowsOutSimpleIcon size={16} aria-hidden />}
        </button>}
        <button className="icon-button" title={t.closeDetails} aria-label={t.closeDetails} onClick={close}><XIcon size={16} /></button>
      </div>}
    </div>
    {!error && record === undefined && <DelayedMessage text={t.readingRecords} />}
    {error ? <p className="attention" role="alert">{t.couldNotFinish}</p> : null}
    {record === null && <p className="muted">{t.recordUnavailable}</p>}
    {record && readingRecord && <>
      <div className="inspector-meta muted mono-numbers"><SourceIcon app={icon} lang={lang} size={20} />
        {[sourceLabel(icon, lang), [date, end && end !== time ? time + "–" + end : time].join(" "),
          duration > 0 ? durationText(duration, lang) : ""].filter(Boolean).join(" · ")}
      </div>
      {isConversation(record) ? <ConversationBlocks records={[record]} lang={lang}
        raw={() => <RecordText record={record} lang={lang} folded actions={recordActions} />}
        rows={() => <RecordText record={readingRecord} lang={lang} actions={recordActions} />} />
        : <RecordText record={readingRecord} lang={lang} actions={recordActions} />}
      {current && <RecordText record={record} lang={lang} folded />}
      {fields.length > 0 && <><h3>{t.context}</h3><dl>{fields.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl></>}
    </>}
    {confirm && <ConfirmDialog title={t.deleteRecord} close={() => { if (!busy) setConfirm(false); }}>
      <p>{t.deleteCount(1)}</p>
      {failed && <p className="attention" role="alert">{t.couldNotFinish}</p>}
      <div className="dialog-actions">
        <button className="text-button neutral" autoFocus disabled={busy} onClick={() => setConfirm(false)}>{t.cancel}</button>
        <button className="text-button attention" disabled={busy} onClick={() => void remove()}>{t.delete}</button>
      </div>
    </ConfirmDialog>}
  </Container>;
}
