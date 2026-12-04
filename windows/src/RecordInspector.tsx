import { useCallback, useContext, useMemo, useState } from "react";
import { ArrowsInSimpleIcon, ArrowsOutSimpleIcon, CaretLeftIcon, NotePencilIcon, PencilSimpleIcon, XIcon } from "@phosphor-icons/react";
import { durationText, recordDuration, RecordCopyButton, RecordText } from "./ActivityRecords";
import { api } from "./api";
import { ConfirmDialog } from "./ConfirmDialog";
import { ConversationView, isConversation } from "./ConversationDetail";
import { formatReadingDate } from "./dates";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import { RecordContext } from "./RecordContext";
import { RecordCorrectionEditor } from "./RecordCorrectionEditor";
import { RecordLiveAccess, RecordLiveActions } from "./RecordLiveActions";
import type { RecordSearchFocus } from "./backendTypes";
import { searchHitRange } from "../../packages/record/search-snippet";
import { recordDisplayTitle, recordSourceApp, SourceIcon, sourceLabel } from "./SourceIcons";
import { useQuoteMarkVisibility, type QuoteMarkLink } from "./quoteMarks";
import { useResource } from "./useResource";
import { words } from "./words";

export function RecordInspector({ id, lang, close, deleted, reading, toggleReading, back, search, pendingProject, evidenceReady, marked }: {
  id: string; lang: Lang; close?: () => void; deleted: (id: string) => void;
  reading?: boolean; toggleReading?: () => void;
  back?: { title: string; select: () => void };
  search?: RecordSearchFocus;
  pendingProject?: string;
  evidenceReady?: boolean;
  marked?: QuoteMarkLink;
}) {
  const t = words(lang);
  const [revision, setRevision] = useState(0);
  const access = useContext(RecordLiveAccess);
  const visibility = useQuoteMarkVisibility(Boolean(marked));
  const load = useCallback(async (signal: AbortSignal) => {
    if (pendingProject) return { record: await api.projectEvidenceRecord(pendingProject, id) };
    const result = await api.record(id);
    signal.throwIfAborted();
    if (marked) {
      // Resolve the mark after loading the record. A record cache is insufficient to reopen a mark.
      const mark = await api.quoteMark(marked.id, marked.generation);
      const version = [result, ...(result?.corrections ?? [])].find(row => row?.id === mark.version_id);
      if (mark.record_id !== id || result?.id !== id || result?.sensitivity === "private"
          || result.corrections?.at(-1)?.sensitivity === "private" || version?.sensitivity === "private"
          || version?.body.slice(mark.start, mark.end) !== mark.text) throw new Error("Quote mark withdrawn");
      return { record: result, mark };
    }
    // A correction can itself be reached from a record list. Edit its original, as in search.
    if (result?.source === "manual.correction" && result.corrects) return { record: await api.record(result.corrects) };
    return { record: result };
  }, [id, pendingProject, marked]);
  const available = (!pendingProject || !!evidenceReady) && (!marked || Boolean(access?.quote
    && marked.generation === access.generation && visibility.visible && evidenceReady));
  const key = JSON.stringify([id, revision, marked?.id, marked && visibility.revision, marked && access?.revision]);
  const { data, error } = useResource(key, load, pendingProject || marked ? 30_000 : 0, available);
  const record = !available ? null : (pendingProject || marked) && error ? undefined : data?.record;
  const mark = available && !error ? data?.mark : undefined;
  const markRange = useMemo(() => mark && ({ start: mark.start, end: mark.end }), [mark?.start, mark?.end]);
  const recordID = record?.id ?? id;
  const loadConversation = useCallback(() => api.conversation(recordID), [recordID]);
  const audio = !pendingProject && Boolean(record && isConversation(record));
  const conversation = useResource(`${recordID}:${revision}`, loadConversation, 0, audio);
  const waitingForConversation = audio && conversation.data === undefined && !conversation.error;
  const [confirm, setConfirm] = useState(false);
  const [correcting, setCorrecting] = useState(false);
  const [originalVisible, setOriginalVisible] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function remove() {
    if (busy || !record) return;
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

  const correction = record?.corrections?.at(-1);
  const current = correction ?? record;
  const readingRecord = record && current ? { ...record, body: current.body ?? "" } : undefined;
  const versionID = mark?.version_id ?? search?.version;
  const version = versionID && record ? (versionID === record.id ? record : record.corrections?.find(row => row.id === versionID)) : undefined;
  const range = markRange ?? (version && search && !waitingForConversation ? searchHitRange(version.body ?? "", search.query) : undefined);
  const matched = range ? version?.id : undefined;
  const currentHit = matched === current?.id ? range : undefined;
  const originalHit = matched === record?.id ? range : undefined;
  const showOriginal = originalVisible ?? Boolean(originalHit);
  const icon = recordSourceApp(record);
  const detail = conversation.data;
  const start = detail?.start ?? record?.t_start;
  const end = detail?.end ?? (record?.kind === "event" ? undefined : record?.t_end);
  const startAt = start && new Date(start);
  const endAt = end && new Date(end);
  const startTime = startAt && `${formatReadingDate(startAt, lang)} ${formatTime(start, lang)}`;
  const endTime = startAt && endAt && (startAt.toDateString() === endAt.toDateString()
    ? formatTime(end, lang) : `${formatReadingDate(endAt, lang)} ${formatTime(end, lang)}`);
  const time = startTime && (endTime && endTime !== formatTime(start, lang) ? `${startTime}–${endTime}` : startTime);
  const duration = record && start ? recordDuration({ ...record, t_start: start, t_end: end }) : 0;
  const copyText = detail?.records?.length ? detail.records.map(row => row.body).join("\n") : current?.body ?? record?.title ?? "";
  const deletingCorrection = record && id !== record.id;
  const Container = close ? "aside" : "div";
  return <Container className="history-inspector">
    {back && <button className="text-button inspector-back" onClick={back.select}><CaretLeftIcon size={12} aria-hidden />{back.title}</button>}
    <div className="inspector-heading">
      {record && <h2>{detail?.title || recordDisplayTitle(record, lang) || sourceLabel(icon, lang)}</h2>}
      {close && <div className="inspector-controls">
        {record && toggleReading && <button className="icon-button" title={reading ? t.returnToDetails : t.readRecord}
          aria-label={reading ? t.returnToDetails : t.readRecord} onClick={toggleReading}>
          {reading ? <ArrowsInSimpleIcon size={16} aria-hidden /> : <ArrowsOutSimpleIcon size={16} aria-hidden />}
        </button>}
        <button className="icon-button" title={t.closeDetails} aria-label={t.closeDetails} onClick={close}><XIcon size={16} /></button>
      </div>}
    </div>
    {!error && record === undefined && <DelayedMessage text={t.readingRecords} />}
    {error ? <div><p className="attention" role="alert">{marked
      ? (lang === "zh" ? "重点原话已撤下，或暂时无法核对。" : "The marked quote was withdrawn or could not be verified.")
      : t.couldNotFinish}</p>
      <button className="text-button" onClick={() => setRevision(value => value + 1)}>{t.reloadRecord}</button></div> : null}
    {record === null && <p className="muted">{t.recordUnavailable}</p>}
    {record && current && readingRecord && <>
      <div className="inspector-meta muted mono-numbers"><SourceIcon app={icon} lang={lang} size={20} />
        {[sourceLabel(icon, lang), time, duration >= 1_000 ? durationText(duration, lang) : ""].filter(Boolean).join(" · ")}
      </div>
      <div className="record-inspector-actions">
        {!pendingProject && <button className="text-button" onClick={() => setCorrecting(true)}><PencilSimpleIcon size={14} aria-hidden />{t.correctRecord}</button>}
        <RecordCopyButton text={copyText} lang={lang} />
        {!pendingProject && <button className="text-button attention delete-activity" onClick={() => { setFailed(false); setConfirm(true); }}>
          {deletingCorrection ? t.deleteCorrection : t.delete}
        </button>}
      </div>
      <RecordLiveActions key={revision} record={record} preferred={version?.id ?? (id === record.id ? current.id : id)}
        project={pendingProject} lang={lang} initialRange={markRange} />
      {correction && <div className="record-inspector-correction muted">
        <NotePencilIcon size={14} aria-hidden />
        <span>{t.correctedAt(`${formatReadingDate(new Date(correction.t_start), lang)} ${formatTime(correction.t_start, lang)}`)}</span>
        <button className="text-button" aria-expanded={showOriginal} onClick={() => setOriginalVisible(!showOriginal)}>
          {showOriginal ? t.hideOriginal : t.showOriginal}
        </button>
      </div>}
      {detail ? <ConversationView detail={detail} lang={lang}>
        {!correction && <RecordText record={record} lang={lang} showCopy={false} folded={!currentHit} searchRange={currentHit} />}
        {correction && <RecordText record={readingRecord} lang={lang} showCopy={false}
          folded={!currentHit && detail.turns.length > 0} foldedLabel={t.correctedText} searchRange={currentHit} />}
      </ConversationView> : waitingForConversation ? <DelayedMessage text={t.readingRecords} />
        : <RecordText record={readingRecord} lang={lang} showCopy={false} searchRange={currentHit} />}
      {correction && showOriginal && <section className="record-inspector-original">
        <h3>{t.raw}</h3>
        <RecordText record={record} lang={lang} showCopy={false} searchRange={originalHit} />
      </section>}
      {version && range && version.id !== record.id && version.id !== current.id && <section className="record-inspector-original">
        <h3>{t.correctedAt(`${formatReadingDate(new Date(version.t_start), lang)} ${formatTime(version.t_start, lang)}`)}</h3>
        <RecordText record={version} lang={lang} showCopy={false} searchRange={range} />
      </section>}
      <RecordContext record={record} lang={lang} />
      {correcting && <RecordCorrectionEditor original={record} current={current} lang={lang} close={() => setCorrecting(false)}
        saved={() => { setCorrecting(false); setOriginalVisible(false); setRevision(value => value + 1); }} />}
    </>}
    {confirm && <ConfirmDialog title={deletingCorrection ? t.deleteCorrection : t.deleteRecord} close={() => { if (!busy) setConfirm(false); }}>
      <p>{deletingCorrection ? t.deleteCorrectionExplanation : t.deleteCount(1)}</p>
      {failed && <p className="attention" role="alert">{t.couldNotFinish}</p>}
      <div className="dialog-actions">
        <button className="text-button neutral" autoFocus disabled={busy} onClick={() => setConfirm(false)}>{t.cancel}</button>
        <button className="text-button attention" disabled={busy} onClick={() => void remove()}>{t.delete}</button>
      </div>
    </ConfirmDialog>}
  </Container>;
}
