import { VisualPreview } from "../settings/Visual";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowsInSimpleIcon, ArrowsOutSimpleIcon, CaretLeftIcon, ClockCounterClockwiseIcon, ListMagnifyingGlassIcon, NotePencilIcon, XIcon } from "@phosphor-icons/react";
import { durationText, recordDuration, recordingDuration, RecordText } from "../ActivityRecords";
import { CopyButton } from "../ui/CopyButton";
import { AGENT_SESSION_SOURCES } from "../../../packages/record/agent-tools";
import { isWeChatSource } from "../../../packages/record/desktop-sources";
import { MenuItem, MenuSeparator } from "../ui/Menu";
import { FrontPage } from "../ui/Toolbar";
import { ConversationShare, shareText } from "./ConversationShare";
import { rawCopy } from "./transcript";
import { ChatRecord, messagesAround } from "./ChatRecord";
import { SessionBody } from "./SessionBody";
import { api, native, RequestError } from "../api";
import { ConfirmDialog } from "../ConfirmDialog";
import { ConversationView, isConversation } from "./ConversationDetail";
import { formatReadingDate } from "../dates";
import { Loading } from "../ui/States";
import { formatTime, type Lang } from "../i18n";
import { chartSource, chatName, isDesktopWindow, recordTitle, sessionHeading } from "../day/model";
import { RecordContext } from "./RecordContext";
import { RecordCorrectionEditor } from "./RecordCorrectionEditor";
import { RecordLiveAccess, RecordLiveActions } from "./RecordLiveActions";
import type { ConversationDetail, HistoryRecord, RecordSearchFocus } from "../backendTypes";
import type { DecisionAnchor } from "../projects/decisionEvidence";
import { LocatePassage, passageRange, RecordOpenedFromSearch, usePassageScroll, type PassageFocus } from "../search/focus";
import { recordSourceApp, SourceIcon } from "../SourceIcons";
import { useQuoteMarkVisibility, type QuoteMarkLink } from "../search/quoteMarks";
import { CutAccess } from "../segment-delete/SegmentCutSheet";
import { useReaderVersion, useSourceCatalog } from "../ReaderState";
import { useResource } from "../useResource";
import { requestErrorMessage } from "../words";
import { recordWords as words } from "./words";

export function RecordInspector({ id, lang, close, deleted, reading, toggleReading, back, search, pendingProject, evidenceReady, marked, openRecord, openTask, openTaskDetail }: {
  id: string; lang: Lang; close?: () => void; deleted: (id: string) => void;
  reading?: boolean; toggleReading?: () => void;
  back?: { title: string; select: () => void };
  search?: RecordSearchFocus;
  /** A marked quote is checked on a page of its own. Other messages of its chat open on another. */
  openRecord?: (id: string) => void;
  openTask?: (id: string) => void;
  openTaskDetail?: (id: string, anchor: DecisionAnchor) => void;
  pendingProject?: string;
  evidenceReady?: boolean;
  marked?: QuoteMarkLink;
}) {
  const t = words(lang);
  const front = useContext(FrontPage);
  const focus = useMemo<PassageFocus | undefined>(() => search?.passage
    ?? (search?.query ? { text: search.query, version: search.version, kind: "query" } : undefined), [search?.passage, search?.query, search?.version]);
  const searchChanged = useContext(RecordOpenedFromSearch);
  const [revision, setRevision] = useState(0);
  const [selectedChat, setSelectedChat] = useState<string>();
  const shown = selectedChat ?? id;
  const access = useContext(RecordLiveAccess);
  const generation = access?.generation ?? 0;
  const cut = useContext(CutAccess)?.open;
  const visibility = useQuoteMarkVisibility(Boolean(marked));
  const docked = Boolean(close);
  const listed = useRef<HistoryRecord[]>([]);
  const load = useCallback(async (signal: AbortSignal) => {
    if (pendingProject) return { record: await api.projectEvidenceRecord(pendingProject, id) };
    const result = await api.record(shown);
    signal.throwIfAborted();
    const around = async (record: HistoryRecord | null) => {
      // Beside a list, the list already shows the whole chat.
      const chat = record && !record.sync_copy && !docked ? await messagesAround(record, selectedChat ? listed.current : [], signal).catch(() => []) : [];
      signal.throwIfAborted();
      return listed.current = chat;
    };
    if (marked) {
      // Resolve the mark after loading the record. A record cache is insufficient to reopen a mark.
      const mark = await api.quoteMark(marked.id, marked.generation);
      const version = [result, ...(result?.corrections ?? [])].find(row => row?.id === mark.version_id);
      if (mark.record_id !== id || result?.id !== id || result?.sensitivity === "private"
          || result.corrections?.at(-1)?.sensitivity === "private" || version?.sensitivity === "private"
          || version?.body.slice(mark.start, mark.end) !== mark.text) throw new Error("Quote mark withdrawn");
      return { record: result, mark, chat: await around(result) };
    }
    if (focus?.kind === "citation" && shown === id) {
      const current = result?.corrections?.at(-1) ?? result;
      const cited = [result, ...(result?.corrections ?? [])].find(row => row?.id === focus.version);
      if (result?.id !== id || !cited || [result, current, cited].some(row => row?.sensitivity === "private")) return { record: null };
    }
    // A correction can itself be reached from a record list. Edit its original, as in search.
    const record = result?.source === "manual.correction" && result.corrects ? await api.record(result.corrects) : result;
    return { record, chat: await around(record) };
  }, [id, shown, selectedChat, pendingProject, marked, focus, docked]);
  const available = (!pendingProject || !!evidenceReady) && (!marked || Boolean(access?.quote
    && marked.generation === access.generation && visibility.visible && evidenceReady));
  const key = JSON.stringify([id, marked?.id, marked && visibility.revision, marked && access?.revision]);
  const { data, error } = useResource(key, load, pendingProject || marked ? 30_000 : 0, available, revision);
  const record = !available ? null : (pendingProject || marked || data?.record?.sync_copy) && error ? undefined : data?.record;
  const readOnly = record?.sync_copy === true;
  const canEdit = !readOnly && access?.edit !== false;
  const mark = available && !error ? data?.mark : undefined;
  const markRange = useMemo(() => mark && ({ start: mark.start, end: mark.end }), [mark?.start, mark?.end]);
  const inspector = useRef<HTMLDivElement & HTMLElement>(null);
  const locate = usePassageScroll(inspector, markRange ?? focus);
  const recordID = record?.id ?? id;
  const loadConversation = useCallback(() => api.conversation(recordID), [recordID]);
  const audio = !readOnly && !pendingProject && Boolean(record && isConversation(record));
  const conversation = useResource(recordID, loadConversation, 15_000, audio && front, revision);
  const waitingForConversation = audio && conversation.data === undefined && !conversation.error;
  const [sharing, setSharing] = useState(false);
  const [unlink, setUnlink] = useState<{ chat: string; target: string }>();
  const [linkFailed, setLinkFailed] = useState<string>();
  const threadLoad = useCallback(() => api.timelineLocation(recordID), [recordID]);
  const thread = useResource(JSON.stringify([recordID, generation, access?.revision]), threadLoad, 30_000,
    Boolean((openTask || openTaskDetail) && front && access?.quote !== false && record && !error && !marked && !readOnly
      && record.sensitivity !== "private" && record.corrections?.at(-1)?.sensitivity !== "private"));
  const threadID = !thread.error && thread.data?.thread_id;
  const chatLinkLoad = useCallback(() => api.forwardedChatLink(recordID), [recordID]);
  const chatLink = useResource(`${recordID}:${revision}`, chatLinkLoad, 0, Boolean(access?.edit && record && !pendingProject
    && isWeChatSource(record.source) && record.context?.extra?.import === "forward"));
  const [pendingDelete, setPendingDelete] = useState<{ target: string; version: string; generation: number; correction: boolean }>();
  const confirmation = !readOnly && pendingDelete?.generation === generation ? pendingDelete : undefined;
  if (pendingDelete && !confirmation) setPendingDelete(undefined);
  const [correcting, setCorrecting] = useState(false);
  const [originalVisible, setOriginalVisible] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const [deleteConflict, setDeleteConflict] = useState(false);

  useLayoutEffect(() => {
    if (!canEdit) {
      setCorrecting(false);
      setUnlink(undefined);
      setLinkFailed(undefined);
    }
  }, [canEdit]);

  async function remove() {
    if (busy || !confirmation) return;
    const { target, version, generation } = confirmation;
    setBusy(true);
    setFailed(undefined);
    try {
      if (native) await api.deleteRecord(target, version, generation);
      else await api.deleteRecord(target, version);
      setPendingDelete(undefined);
      searchChanged?.();
      deleted(target);
    } catch (error) {
      if (error instanceof RequestError && error.status === 409) {
        setPendingDelete(undefined);
        setDeleteConflict(true);
        setRevision(value => value + 1);
      } else setFailed(requestErrorMessage(error, lang));
    } finally { setBusy(false); }
  }

  const correction = record?.corrections?.at(-1);
  const current = correction ?? record;
  const readingRecord = record && current ? { ...record, body: current.body ?? "" } : undefined;
  const versionID = mark?.version_id ?? focus?.version;
  const version = versionID && record ? (versionID === record.id ? record : record.corrections?.find(row => row.id === versionID)) : undefined;
  const range = markRange ?? (version && focus && !waitingForConversation ? passageRange(focus, version.body ?? "") : undefined);
  const matched = range ? version?.id : undefined;
  const currentHit = matched === current?.id ? range : undefined;
  const originalHit = matched === record?.id ? range : undefined;
  const showOriginal = originalVisible ?? Boolean(originalHit);
  const icon = recordSourceApp(record);
  const readerVersion = useReaderVersion();
  const extensions = useSourceCatalog();
  const [refinement, setRefinement] = useState<{ before: ConversationDetail; after: ConversationDetail; version: string }>();
  const detail = readOnly || conversation.error ? undefined
    : refinement && refinement.before === conversation.data && refinement.version === readerVersion ? refinement.after : conversation.data;

  async function refreshRefinement(first: string) {
    // A failed reread should leave this conversation visible so the refinement alert can ask the reader to reopen it.
    const before = conversation.data;
    if (!before) return false;
    const after = await api.conversation(first);
    if (!after) return false;
    setRefinement({ before, after, version: readerVersion });
    return true;
  }
  const [otherOrigins, setOtherOrigins] = useState<{ key: string; origins: Record<string, string> }>();
  const originKey = JSON.stringify([recordID, ...(detail?.record_ids ?? [])]);
  useEffect(() => {
    if (!native) return;
    const [opening, ...roots] = JSON.parse(originKey) as string[];
    const others = roots.filter(root => root !== opening);
    if (!others.length) return;
    let active = true;
    void Promise.all(others.map(root => api.record(root).then(
      record => record?.source_ref ? [[root, record.source_ref]] : [], () => [],
    ))).then(entries => {
      if (active) setOtherOrigins({ key: originKey, origins: Object.fromEntries(entries.flat()) });
    });
    return () => { active = false; };
  }, [originKey, access?.generation, access?.revision]);
  const origins = useMemo(() => ({
    ...(otherOrigins?.key === originKey ? otherOrigins.origins : {}),
    ...(record?.source_ref ? { [recordID]: record.source_ref } : {}),
  }), [otherOrigins, originKey, record?.source_ref, recordID]);
  const start = detail?.start ?? record?.t_start;
  const end = detail?.end ?? (record?.kind === "event" ? undefined : record?.t_end);
  const startAt = start && new Date(start);
  const endAt = end && new Date(end);
  const startTime = startAt && `${formatReadingDate(startAt, lang)} ${formatTime(start, lang)}`;
  const endTime = startAt && endAt && (startAt.toDateString() === endAt.toDateString()
    ? formatTime(end, lang) : `${formatReadingDate(endAt, lang)} ${formatTime(end, lang)}`);
  const time = startTime && (endTime && endTime !== formatTime(start, lang) ? `${startTime}–${endTime}` : startTime);
  const duration = record && start ? recordDuration({ ...record, t_start: start, t_end: end }) : 0;
  const formatLength = record && isConversation(record) ? recordingDuration : durationText;
  const length = duration >= 1_000 ? formatLength(duration, lang) : "";
  const copyText = detail?.records?.length ? rawCopy(detail) : current?.body ?? record?.title ?? "";
  const chat = record && !error ? data?.chat ?? [] : [];
  const source = record ? chartSource(record.source, lang, extensions) : "";
  const rawTitle = (detail ? detail.title : record && (chat.length ? chatName(record) : recordTitle(record, lang, !isDesktopWindow(record.source)))) || source;
  const origin = record && current && !current.context?.extra?.body_expired_at ? sessionHeading(record, lang, rawTitle, current.body) : undefined;
  const title = origin || rawTitle;
  const deletingCorrection = Boolean(record && !selectedChat && id !== record.id);
  const Container = close ? "aside" : "div";
  const heading = record && <div className="inspector-title">
    <h2 dir="auto">{title}</h2>
    <div className="inspector-meta muted mono-numbers"><SourceIcon app={icon} lang={lang} size={20} />
      {[source === title ? "" : source, time, length]
        .filter(Boolean).map((part, index) => <span key={index}>{part}</span>)}
    </div>
  </div>;
  // Only the full reader gets inline tools. A pinned inspector has its own close and expand controls.
  const beside = Boolean(record && current && !readOnly && !close);
  return <LocatePassage.Provider value={locate}><Container ref={inspector} className="history-inspector">
    {back && <button className="link inspector-back" onClick={back.select}><CaretLeftIcon size={12} aria-hidden />{back.title}</button>}
    {(record || close) && <header className="record-header" data-beside={beside}>
      {!beside && <div className="inspector-heading">
        {heading}
        {close && <div className="inspector-controls">
          {record && toggleReading && <button className="icon-button" title={reading ? t.returnToDetails : t.readRecord}
            aria-label={reading ? t.returnToDetails : t.readRecord} onClick={toggleReading}>
            {reading ? <ArrowsInSimpleIcon size={16} aria-hidden /> : <ArrowsOutSimpleIcon size={16} aria-hidden />}
          </button>}
          <button className="icon-button" title={t.closeDetails} aria-label={t.closeDetails} onClick={close}><XIcon size={16} /></button>
        </div>}
      </div>}
      {readOnly && <p className="muted">{lang === "zh" ? "Tacit Sync 转写 · 只读" : "Tacit Sync transcript · Read-only"}</p>}
      {record && current && !readOnly && <RecordLiveActions key={revision} record={record} preferred={version?.id ?? (shown === record.id ? current.id : shown)}
        project={pendingProject} lang={lang} initialRange={markRange} actions={<>
          {beside && heading}
          <CopyButton text={copyText} lang={lang} title={detail ? t.copyTranscript : undefined} />
          {access?.quote && detail && record.sensitivity !== "private" && shareText(detail, lang) && <button className="quiet" onClick={() => setSharing(true)}>{t.share}</button>}
        </>} leading={canEdit && !pendingProject && <MenuItem onSelect={() => setCorrecting(true)}>{t.correctMenu}</MenuItem>}
        trailing={!pendingProject && <>
          {access?.edit && chatLink.data?.link && !chatLink.error && <MenuItem onSelect={() => { setLinkFailed(undefined); setUnlink(chatLink.data!.link!); }}>{t.wrongChat}</MenuItem>}
          <MenuSeparator />
          <MenuItem danger onSelect={() => {
            setFailed(undefined);
            setDeleteConflict(false);
            setPendingDelete({ target: selectedChat ? record.id : id, version: current.id, generation, correction: deletingCorrection });
          }}>{deletingCorrection ? t.deleteCorrection : t.deleteMenu}</MenuItem>
        </>} />}
      {threadID && <div className="record-task-links">
        {openTask && <button className="link" onClick={() => openTask(threadID)}><ClockCounterClockwiseIcon aria-hidden />{t.taskHistory}</button>}
        {openTaskDetail && <button className="link" onClick={() => openTaskDetail(threadID, {
          record: recordID, project: pendingProject ?? search?.project,
        })}><ListMagnifyingGlassIcon aria-hidden />{t.evidence}</button>}
      </div>}
    </header>}
    {!error && record?.source === "windows.screen" && record.context?.extra?.visual_frame === 1 && <VisualPreview key={record.id} id={record.id} lang={lang} />}
    {deleteConflict && <p className="attention" role="alert">{t.recordChanged}</p>}
    {!error && record === undefined && <Loading lang={lang} label={t.readingRecords} />}
    {error ? <div><p className="attention" role="alert">{marked
      ? (lang === "zh" ? "重点原话已撤下，或暂时无法核对。" : "The marked quote was withdrawn or could not be verified.")
      : requestErrorMessage(error, lang)}</p>
      <button className="link" onClick={() => setRevision(value => value + 1)}>{t.reloadRecord}</button></div> : null}
    {record === null && <p className="muted">{t.recordUnavailable}</p>}
    {record && current && readingRecord && <>
      {correction && !detail?.records.some(raw => raw.id === record.id && raw.revision_id === correction.id
        && (raw.line_corrections?.length || raw.speaker_corrections?.length)) && <div className="record-inspector-correction muted">
        <NotePencilIcon size={14} aria-hidden />
        <span>{t.correctedAt(correction.t_start)}</span>
        <button className="link" aria-expanded={showOriginal} onClick={() => setOriginalVisible(!showOriginal)}>
          {showOriginal ? t.hideOriginal : t.showOriginal}
        </button>
      </div>}
      {detail ? <ConversationView detail={detail} record={record} lang={lang} origins={origins}
        cut={cut && ((rows, selection) => cut(rows, selection, roots => {
          if (roots.includes(recordID)) deleted(recordID);
        }))}
        participantLine={focus?.line === undefined ? undefined : { version: focus.version, line: focus.line }}
        hit={!mark && focus?.line === undefined && version && range && detail.records.some(row => row.id === record.id && (row.revision_id ?? row.id) === version.id && row.body === version.body)
          ? { version: version.id, range } : undefined}
        changed={() => setRevision(value => value + 1)} refreshRefinement={refreshRefinement} /> : waitingForConversation ? <Loading lang={lang} label={t.readingRecords} />
        : !readingRecord.body.trim() ? <p className="record-page-note">
          {readingRecord.context?.extra?.body_expired_at ? t.screenTextExpired : t.thisRecordHasNoText}
        </p> : chat.length ? <ChatRecord record={readingRecord} messages={chat} lang={lang} hit={currentHit}
          open={next => { if (marked) openRecord?.(next); else { setSelectedChat(next); setOriginalVisible(undefined); } }} />
          : AGENT_SESSION_SOURCES.has(record.source) && !correction
            ? <SessionBody record={readingRecord} lang={lang} hit={currentHit} />
          : <RecordText record={readingRecord} lang={lang} showCopy={false} searchRange={currentHit} />}
      {detail && currentHit && (mark || !detail.records.some(row => row.id === record.id && (row.revision_id ?? row.id) === current.id && row.body === current.body))
        && <RecordText record={readingRecord} lang={lang} showCopy={false} searchRange={currentHit} />}
      {sharing && access?.quote && detail && <ConversationShare id={record.id} detail={detail} lang={lang} origins={origins} close={() => setSharing(false)} />}
      {correction && showOriginal && <section className="record-inspector-original">
        <h3>{t.raw}</h3>
        <RecordText record={record} lang={lang} showCopy={false} searchRange={originalHit} />
      </section>}
      {version && range && version.id !== record.id && version.id !== current.id && <section className="record-inspector-original">
        <h3>{t.correctedAt(version.t_start)}</h3>
        <RecordText record={version} lang={lang} showCopy={false} searchRange={range} />
      </section>}
      <RecordContext record={record} lang={lang} />
      {canEdit && correcting && <RecordCorrectionEditor original={record} current={current} lang={lang} close={() => setCorrecting(false)}
        saved={() => { setCorrecting(false); setOriginalVisible(false); setRevision(value => value + 1); searchChanged?.(); }} />}
    </>}
    {unlink && access?.edit && <ConfirmDialog title={t.wrongChatTitle} close={() => { if (!busy) setUnlink(undefined); }}>
      <p>{t.unlinkNote(unlink.chat, unlink.target)}</p>
      {linkFailed && <p className="attention" role="alert">{linkFailed}</p>}
      <div className="dialog-actions">
        <button className="button" autoFocus disabled={busy} onClick={() => setUnlink(undefined)}>{t.cancel}</button>
        <button className="button primary" disabled={busy} onClick={() => {
          setBusy(true);
          setLinkFailed(undefined);
          void api.unlinkForwardedChat(recordID, unlink.target).then(() => {
            setUnlink(undefined);
            setRevision(value => value + 1);
          }, error => setLinkFailed(requestErrorMessage(error, lang))).finally(() => setBusy(false));
        }}>{t.separate}</button>
      </div>
    </ConfirmDialog>}
    {confirmation && <ConfirmDialog title={confirmation.correction ? t.deleteCorrection : t.deleteThisRecord} close={() => { if (!busy) setPendingDelete(undefined); }}>
      <p>{confirmation.correction ? t.deleteCorrectionExplanation : t.recordDeletionExplanation}</p>
      {failed && <p className="attention" role="alert">{failed}</p>}
      <div className="dialog-actions">
        <button className="button" autoFocus disabled={busy} onClick={() => setPendingDelete(undefined)}>{t.cancel}</button>
        <button className="button attention" disabled={busy} onClick={() => void remove()}>{t.delete}</button>
      </div>
    </ConfirmDialog>}
  </Container></LocatePassage.Provider>;
}
