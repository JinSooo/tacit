import { useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ClockCounterClockwiseIcon, MagnifyingGlassIcon, SparkleIcon, XIcon } from "@phosphor-icons/react";
import { DayHeading } from "../ActivityList";
import { shorterSearchTerms } from "../../../packages/record/search-snippet";
import type { OpenRecord } from "../ActivityRecords";
import { api, RequestError } from "../api";
import type { Project, TimelineFocus } from "../backendTypes";
import { toDayKey } from "../dates";
import { Loading } from "../ui/States";
import type { Lang } from "../i18n";
import { recordTimelineFocus } from "../localTimeline";
import { RecordLiveAccess } from "../record/RecordLiveActions";
import { useDisclosure, useReaderVersion, useReadingPlace } from "../ReaderState";
import { useResource } from "../useResource";
import { requestErrorMessage, words } from "../words";
import { AskAnswer, askHistory, type AskTurn } from "./AskAnswer";
import type { AskEvidence, AskScope } from "./askTypes";
import { Filters } from "./Filters";
import type { PassageFocus } from "./focus";
import { searchSnippet } from "./highlight";
import { knownQuoteMarks, rememberQuoteMarks, useQuoteMarkVisibility, type QuoteMark, type QuoteMarkLink } from "./quoteMarks";
import { bounds, markPage, searchBatch, searchGroups, type SearchFilter, type SearchResults } from "./results";
import { RecordRow, ResultDay } from "./Rows";
import { browsingSnippet, withoutSpeakerMarkers, type SearchRecord } from "./snippet";
import { searchWords } from "./words";

type OpenMarked = (record: string, mark: QuoteMarkLink) => void;
type Recent = { entries: string[]; remember: (query: string) => void; clear: () => void };
type SearchState = { key: string; scope: string; query: string; result?: SearchResults; error?: unknown };

export function SearchPage({ lang, projects, open, openTask, openRecord, query, setQuery, ready, openMarked, marksActive = true, sectionActive = true,
  recent, contentVersion = "", focusRequest = 0, askEpoch = 0, initialSource }: {
  lang: Lang; projects: Project[]; open: (focus: TimelineFocus) => void; openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord;
  query: string; setQuery: (query: string) => void; ready: boolean;
  openMarked?: OpenMarked; marksActive?: boolean; sectionActive?: boolean;
  recent?: Recent; contentVersion?: string; focusRequest?: number; initialSource?: string;
  /** Changes when the page is left, so an answer that arrives later is not shown. Results and filters stay. */
  askEpoch?: number;
}) {
  const t = searchWords(lang), viewer = words(lang);
  const visit = useReaderVersion();
  const access = useContext(RecordLiveAccess);
  const normalized = query.trim();
  const [filter, setFilter] = useReadingPlace<SearchFilter>("search:filter", initialSource ? { source: initialSource } : {});
  const [markedOnly, setMarkedOnly] = useReadingPlace("search:marked", false);
  const [submitted, setSubmitted] = useState(normalized);
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<SearchState>();
  const [busy, setBusy] = useState(false);
  const [picked, setPicked] = useState<string>();
  const [announcement, setAnnouncement] = useState("");
  const [opening, setOpening] = useState<string>();
  const [openError, setOpenError] = useState<unknown>();
  const input = useRef<HTMLInputElement>(null);
  const lastFocusRequest = useRef(0);
  useLayoutEffect(() => {
    if (!marksActive || lastFocusRequest.current === focusRequest) return;
    lastFocusRequest.current = focusRequest;
    input.current?.focus({ preventScroll: true });
  }, [focusRequest, marksActive]);
  const page = useRef<HTMLElement>(null);
  const results = useRef<HTMLDivElement>(null);
  // Keep the old rows still while typing. Start at the first hit when a
  // different query lands, without moving the reader on refresh or return.
  const shownQuery = state?.query;
  const lastShownQuery = useRef(shownQuery);
  useLayoutEffect(() => {
    if (shownQuery === undefined || shownQuery === lastShownQuery.current) return;
    const layer = page.current?.closest<HTMLElement>(".reader-layer");
    if (layer && lastShownQuery.current !== undefined) layer.scrollTop = 0;
    lastShownQuery.current = shownQuery;
  }, [shownQuery]);
  const request = useRef<AbortController>(undefined);
  const pages = useRef({ input: "", count: 0, preferLive: false });
  const askRequest = useRef<AbortController>(undefined);
  const lastAskKey = useRef<string>(undefined);
  const [askState, setAskState] = useState<{ key: string; turns: AskTurn[] }>();
  const askID = useId();
  const generation = access?.generation ?? 0;
  const filterKey = JSON.stringify(filter);
  const searchInput = JSON.stringify([submitted, filterKey]);
  const [expanded, setExpanded] = useDisclosure<string | undefined>("search:" + searchInput, undefined);
  const searchKey = JSON.stringify([searchInput, visit, generation, contentVersion, revision]);
  const searchScope = JSON.stringify([filterKey, visit, generation, contentVersion, revision]);
  const enabled = ready && !markedOnly && submitted === normalized && Boolean(submitted || Object.keys(filter).length);
  const current = enabled && state?.key === searchKey ? state : undefined;
  const result = current?.result;
  const groups = searchGroups(result);
  // While another word is typed, the previous results only hold the place. A filter or changed records withdraw them.
  const searching = ready && !markedOnly && !current && Boolean(normalized || Object.keys(filter).length);
  const held = searching && state?.scope === searchScope ? state : undefined;
  const shown = held ? searchGroups(held.result) : groups;
  const scope: AskScope = { ...bounds(filter), ...(markedOnly && { marked_only: true }), time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  // As on the Mac, editing or clearing the search text withdraws the answer and cancels its request. Follow-ups have their own field.
  const askKey = JSON.stringify([normalized, scope, generation, contentVersion, revision, filter.project, askEpoch]);
  const turns = askState?.key === askKey ? askState.turns : undefined;
  const last = turns?.at(-1);
  const asking = !!last && !last.reply && !last.failure;
  const showAsk = !!normalized && turns?.[0]?.question !== normalized;
  const searchDone = !!result && !result.offline && !result.missing.length && !result.activityCursor && !result.recordCursor;
  const armed = showAsk && ready && !markedOnly && !filter.project && !busy && !picked && searchDone && !groups.length;
  const empty = searchDone && !groups.length && !turns?.length;
  const retryTerms = empty && !busy && !current?.error ? shorterSearchTerms(submitted) : [];

  function searchFor(text: string) {
    setPicked(undefined);
    setSubmitted(text);
    setQuery(text);
    input.current?.focus({ preventScroll: true });
  }

  const live = useRef({ askKey, normalized });
  live.current = { askKey, normalized };
  const probe = useCallback(async () => (await api.listQuoteMarks({ q: "" }, generation)).marks.length > 0, [generation]);
  const markProbe = useResource(String(generation), probe, 30_000, Boolean(ready && marksActive && access?.quote && openMarked));
  useEffect(() => {
    if (markProbe.data !== undefined && !markProbe.error) rememberQuoteMarks(generation, markProbe.data);
  }, [generation, markProbe.data, markProbe.error]);

  useEffect(() => {
    if (normalized === submitted) return;
    const timeout = window.setTimeout(() => setSubmitted(normalized), 240);
    return () => window.clearTimeout(timeout);
  }, [normalized, submitted]);

  useEffect(() => {
    setPicked(undefined);
    setOpening(undefined);
    setOpenError(undefined);
    setBusy(false);
    if (!enabled) return;
    const controller = new AbortController();
    request.current = controller;
    if (pages.current.input !== searchInput) pages.current = { input: searchInput, count: 0, preferLive: false };
    // Keep completed pages when returning to Search, and revalidate when its reader version changes.
    if (state?.key === searchKey && (state.result || state.error)) return () => controller.abort();
    const found = { key: searchKey, scope: searchScope, query: submitted };
    async function load() {
      try {
        const { preferLive } = pages.current;
        let result = await searchBatch(submitted, filter, controller.signal, undefined, {
          preferLive, onSyncMatch: result => setState({ ...found, result }),
        });
        for (let i = 0; i < pages.current.count && !result.missing.length && (result.activityCursor || result.recordCursor); i++) {
          result = await searchBatch(submitted, filter, controller.signal, result, { preferLive });
        }
        if (!controller.signal.aborted) setState({ ...found, result });
      } catch (error) {
        if (!controller.signal.aborted) {
          // A later local preview must not replace a permission or identity error.
          controller.abort();
          setState({ ...found, error });
        }
      }
    }
    void load();
    return () => controller.abort();
  }, [enabled, searchKey]); // A change in the key includes the submitted text and the filters.

  useEffect(() => {
    if (lastAskKey.current === askKey) return;
    lastAskKey.current = askKey;
    askRequest.current?.abort();
    setAskState(previous => previous?.key === askKey ? previous : undefined);
  }, [askKey]);
  useEffect(() => {
    if (sectionActive) return;
    askRequest.current?.abort();
    if (asking) setAskState(undefined);
  }, [sectionActive]);
  useEffect(() => {
    const origin = page.current;
    return () => {
      // React Activity cleans up effects while retaining the page and its ongoing answer.
      queueMicrotask(() => { if (!origin?.isConnected) askRequest.current?.abort(); });
    };
  }, []);

  useEffect(() => {
    if (!recent || !normalized || !result || !groups.length) return;
    const timer = window.setTimeout(() => recent.remember(normalized), 2_000);
    return () => window.clearTimeout(timer);
  }, [normalized, result, recent?.remember]);

  useLayoutEffect(() => {
    const row = picked && document.getElementById(picked);
    if (!row) return;
    row.dataset.keyboardPicked = "";
    return () => { delete row.dataset.keyboardPicked; };
  }, [picked, result]);

  function clear() {
    setPicked(undefined);
    setSubmitted("");
    setQuery("");
    input.current?.focus({ preventScroll: true });
  }

  function refresh() {
    setRevision(n => n + 1);
  }

  function searchAgain() {
    if (!result?.offline || busy) return;
    pages.current = { input: searchInput, count: 0, preferLive: true };
    refresh();
    input.current?.focus({ preventScroll: true });
  }

  async function more() {
    const signal = request.current?.signal;
    if (busy || !result || !signal || signal.aborted) return;
    const found = { key: searchKey, scope: searchScope, query: submitted };
    setBusy(true);
    try {
      const next = await searchBatch(submitted, filter, signal, result, { preferLive: pages.current.preferLive });
      if (signal.aborted) return;
      if (!result.missing.length) pages.current.count += 1;
      setState({ ...found, result: next });
    } catch (error) {
      if (!signal.aborted) setState({ ...found, error });
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function reveal(record: SearchRecord) {
    if (opening) return;
    if (normalized) recent?.remember(normalized);
    if (record.sync_copy) {
      openRecord(record.id, refresh);
      return;
    }
    const passage: PassageFocus = { version: record.passage?.revision_id ?? record.id, text: normalized,
      ...(record.passage && { line: record.passage.line_index }), kind: "query" };
    setOpening(record.id);
    setOpenError(undefined);
    const signal = request.current?.signal;
    try {
      const location = await recordTimelineFocus(record.id, api, record);
      if (!signal?.aborted && page.current && !page.current.closest("[inert]") && live.current.normalized === normalized) {
        open({ ...location, search: normalized || filter.project ? { version: passage.version, query: normalized, project: filter.project,
          ...(record.passage && { passage }) } : undefined });
      }
    } catch (error) {
      if (!signal?.aborted) setOpenError(error);
    } finally {
      if (!signal?.aborted) setOpening(undefined);
    }
  }

  async function cite(item: AskEvidence) {
    if (!turns || !ready || opening) return;
    if (markedOnly) {
      if (item.mark_id && access?.quote) openMarked?.(item.record_id, { id: item.mark_id, generation });
      return;
    }
    setOpening(item.record_id);
    setOpenError(undefined);
    const current = () => live.current.askKey === askKey && page.current && !page.current.closest("[inert]");
    try {
      const record = await api.record(item.record_id);
      if (!current()) return;
      const latest = record?.corrections?.at(-1) ?? record;
      const version = [record, ...(record?.corrections ?? [])].find(row => row?.id === item.version_id);
      if (record?.id !== item.record_id || !version || [record, latest, version].some(row => row?.sensitivity === "private")) {
        throw new RequestError(404);
      }
      const location = await recordTimelineFocus(item.record_id, api, record);
      if (current()) {
        const passage: PassageFocus = { version: item.version_id, text: item.quote ?? "", kind: "citation" };
        open({ ...location, search: { version: passage.version, query: "", passage } });
      }
    } catch (error) {
      if (current()) setOpenError(error);
    } finally {
      if (page.current) setOpening(undefined);
    }
  }

  async function ask(question: string, earlier: AskTurn[] = []) {
    if (!question || asking || askRequest.current && !askRequest.current.signal.aborted || filter.project) return;
    setPicked(undefined);
    const controller = new AbortController();
    askRequest.current = controller;
    const pending: AskTurn = { question };
    setAskState({ key: askKey, turns: [...earlier, pending] });
    const completed = { ...pending };
    try {
      if (!ready) throw new RequestError(0, "background_unavailable");
      completed.reply = await askHistory(earlier, question, lang, scope, controller.signal);
    } catch (error) {
      completed.failure = error;
    } finally {
      if (!controller.signal.aborted && live.current.askKey === askKey) {
        setAskState({ key: askKey, turns: [...earlier, completed] });
      }
      if (askRequest.current === controller) askRequest.current = undefined;
    }
  }

  function pick(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && event.ctrlKey) {
      event.preventDefault();
      if (showAsk) void ask(normalized);
      return;
    }
    if (event.key === "Escape") {
      if (picked) setPicked(undefined);
      else if (query) clear();
      else return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
    const choices = [...(results.current?.querySelectorAll<HTMLButtonElement>("[data-search-choice]") ?? [])]
      .filter(choice => !choice.disabled && !choice.closest("[inert]"));
    const at = choices.findIndex(choice => choice.id === picked);
    if (event.key === "Enter") {
      if (at >= 0) choices[at].click();
      else if (armed) void ask(normalized);
      else return;
    } else if (choices.length) {
      const next = choices[event.key === "ArrowDown" ? Math.min(at + 1, choices.length - 1) : at - 1];
      setPicked(next?.id);
      setAnnouncement(next?.dataset.searchAnnouncement ?? "");
      if (next) {
        const day = next.closest(".search-day");
        if (next === day?.querySelector("[data-search-choice]")) day?.querySelector(".day-heading")?.scrollIntoView({ block: "nearest" });
        next.scrollIntoView({ block: "nearest" });
      }
    } else return;
    event.preventDefault();
  }

  const notice = result?.missing.length === 2 ? t.moreMissing
    : result?.missing[0] === "timeline" ? t.timelineMissing : t.recordsMissing;
  const offlineEmpty = result?.offline && !groups.length && !turns?.length && !result.recordCursor
    && !result.activityCursor && !result.missing.includes("records");
  const missing = (offlineEmpty || !!result?.missing.length) && <SearchError text={offlineEmpty ? t.offlineEmpty : notice}
    lang={lang} retry={offlineEmpty ? searchAgain : () => void more()} disabled={busy} />;
  const firstPageMissing = !!result?.missing.some(part => part === "timeline" ? !result.activityCursor && !result.days.length
    : !result.recordCursor && !result.records.length);
  return <section ref={page} className="reading-column search-page" lang={lang} onKeyDown={event => {
    if (!event.defaultPrevented && !event.nativeEvent.isComposing && event.ctrlKey && event.key === "Enter" && showAsk) {
      event.preventDefault();
      void ask(normalized);
    }
  }}>
    <div className="search-header">
      <form className="search-field" role="search" onSubmit={event => { event.preventDefault(); if (submitted !== normalized) setSubmitted(normalized); }}>
        <MagnifyingGlassIcon size={16} aria-hidden />
        <input ref={input} type="search" autoFocus value={query} maxLength={4096} aria-label={t.field} placeholder={t.field}
          onChange={event => { setPicked(undefined); setQuery(event.target.value); }} onKeyDown={pick} />
        {(busy || enabled && !current) && <Loading lang={lang} label={viewer.searching} />}
        {query && <button type="button" className="icon-button search-clear" aria-label={t.clear} title={t.clear} onClick={clear}><XIcon size={14} aria-hidden /></button>}
      </form>
      {showAsk && <button type="button" id={askID} className="search-ask" data-armed={armed} aria-keyshortcuts="Control+Enter"
        aria-describedby={armed ? askID + "-shortcut" : undefined} title={filter.project ? t.scopeProject : t.askHint}
        disabled={asking || !!filter.project} onClick={() => void ask(normalized)}>
        <SparkleIcon size={16} aria-hidden /><span className="search-ask-label"><span>{t.askPrefix}</span>{normalized}</span>
        <kbd id={askID + "-shortcut"}>{armed ? "↵" : "Ctrl+Enter"}</kbd>
      </button>}
      <Filters filter={filter} setFilter={setFilter} markedOnly={markedOnly} setMarkedOnly={setMarkedOnly} hasMarks={!!openMarked && !!access?.quote && (markProbe.error || markProbe.data === undefined ? knownQuoteMarks(generation) : markProbe.data)}
        projects={projects} findings={result?.records.map(record => record.source) ?? []} lang={lang} ready={ready} />
    </div>
    <span className="visually-hidden" role="status" aria-atomic="true">{picked ? announcement : ""}</span>
    <div ref={results} className="search-results">
      {!!turns?.length && <AskAnswer key={askKey} turns={turns} current={normalized} lang={lang} scoped={!!(filter.days || filter.source || markedOnly)}
        open={item => void cite(item)} retry={index => void ask(turns[index].question, turns.slice(0, index))}
        followUp={text => void ask(text, turns)} />}
      {!!openError && <p className="timeline-message attention" role="alert">{openError instanceof RequestError && openError.status === 404 ? viewer.recordNotFound : requestErrorMessage(openError, lang, viewer.serviceUnavailable)}</p>}
      {!ready && markedOnly && <SearchError text={t.marksUnavailable} lang={lang} retry={refresh} />}
      {!ready && !markedOnly && (normalized || !!Object.keys(filter).length || markedOnly) &&
        <p className="timeline-message attention" role="status">{viewer.unavailableRefresh}</p>}
      {ready && markedOnly && openMarked && submitted === normalized && <MarkedMatches key={searchInput} query={submitted} filter={filter}
        lang={lang} open={openMarked} active={marksActive} withAnswer={!!turns?.length} />}
      {(current || held) && <>
        {!!current?.error && <SearchError text={requestErrorMessage(current.error, lang, viewer.serviceUnavailable)} lang={lang} retry={refresh} />}
        {result?.offline && groups.length > 0 && <div className="search-local-scope muted">
          <span role="status">{t.localScope}</span>
          <button type="button" className="link" disabled={busy} onClick={searchAgain}>{t.searchAgain}</button>
        </div>}
        {firstPageMissing && missing}
        {empty && <div>
          <p className="timeline-message muted">{t.empty}</p>
          {retryTerms.length > 0 && <div className="search-retry-terms">
            <span className="muted" aria-hidden="true">{t.searchOnly}</span>
            {retryTerms.map(term => <button type="button" key={term} className="link"
              aria-label={t.onlyTerm(term)} onClick={() => searchFor(term)}>{term}</button>)}
          </div>}
        </div>}
        {shown.length > 0 && <div className="search-days" data-stale={!!held} inert={!!held} aria-hidden={!!held}
          onClickCapture={event => {
            if (!picked || !(event.target instanceof Element)) return;
            const selected = event.target.closest<HTMLElement>("[data-keyboard-picked]");
            // Collapsing a group with the pointer can hide the keyboard's current result.
            if (!selected) setPicked(undefined);
            // The disclosure moves past the new hits. Down should still reach the first one.
            else if (selected.dataset.searchResume) {
              const lastPreview = document.getElementById(selected.dataset.searchResume);
              setPicked(lastPreview?.id);
              setAnnouncement(lastPreview?.dataset.searchAnnouncement ?? "");
            }
          }}>
          {shown.map(([date, group]) => <ResultDay key={date} date={date} group={group} scope={searchInput} query={held?.query ?? submitted} lang={lang} projects={projects}
            expanded={expanded} setExpanded={setExpanded} reveal={record => void reveal(record)} opening={opening} open={open}
            openTask={openTask} openRecord={openRecord} refresh={refresh} />)}
        </div>}
        {!firstPageMissing && missing}
        {!result?.missing.length && !!(result?.activityCursor || result?.recordCursor) &&
          <button type="button" className="link search-more" disabled={busy} onClick={() => void more()}>{t.more}</button>}
      </>}
      {!normalized && !Object.keys(filter).length && !markedOnly && !!recent?.entries.length && <div className="recent-searches">
        {recent.entries.map((entry, index) => <button type="button" key={entry} id={`recent-search-${index}`} className="recent-search" data-search-choice data-search-announcement={entry}
          onClick={() => searchFor(entry)}>
          <ClockCounterClockwiseIcon size={16} aria-hidden />{entry}
        </button>)}
        <button type="button" className="quiet search-clear-history" aria-label={t.clearRecent} onClick={recent.clear}>{t.clearHistory}</button>
      </div>}
    </div>
  </section>;
}

function SearchError({ text, lang, retry, disabled }: { text: string; lang: Lang; retry: () => void; disabled?: boolean }) {
  return <div className="timeline-message load-failed attention"><span role="alert">{text}</span>
    <button type="button" className="quiet" disabled={disabled} onClick={retry}>{searchWords(lang).retry}</button></div>;
}

function MarkedMatches({ query, filter, lang, open, active, withAnswer }: {
  query: string; filter: SearchFilter; lang: Lang; open: OpenMarked; active: boolean; withAnswer: boolean;
}) {
  const access = useContext(RecordLiveAccess);
  const visibility = useQuoteMarkVisibility(active);
  const [pages, setPages] = useState(1);
  const [revision, setRevision] = useState(0);
  const generation = access?.generation ?? 0;
  const load = useCallback(async (signal: AbortSignal) => {
    let page = await markPage(query, filter, generation, signal);
    const marks = new Map(page.marks.map(mark => [mark.id, mark]));
    for (let i = 1; i < pages && page.next_cursor; i++) {
      page = await markPage(query, filter, generation, signal, page.next_cursor);
      for (const mark of page.marks) marks.set(mark.id, mark);
    }
    return { marks: [...marks.values()], next_cursor: page.next_cursor, pages };
  }, [filter, query, generation, pages]);
  const { data, error } = useResource(JSON.stringify([generation, visibility.revision, access?.revision]), load, 30_000,
    Boolean(access?.quote && visibility.visible), revision);
  const t = searchWords(lang);
  if (!access?.quote || error) return <SearchError text={t.marksUnavailable} lang={lang} retry={() => setRevision(n => n + 1)} />;
  if (!visibility.visible) return null;
  if (!data) return <Loading lang={lang} label={words(lang).readingRecords} />;
  if (!data.marks.length) return withAnswer ? null : <p className="timeline-message muted">{t.marksEmpty}</p>;
  const byDay = new Map<string, QuoteMark[]>();
  for (const mark of data.marks) {
    const date = toDayKey(new Date(mark.t_start));
    const day = byDay.get(date);
    if (day) day.push(mark);
    else byDay.set(date, [mark]);
  }
  return <>
    {[...byDay].map(([date, marks]) => <section key={date} className="search-day">
      <DayHeading day={date} lang={lang} />
      {marks.map(mark => {
        const text = withoutSpeakerMarkers(mark.text, mark.version_source, false, false, mark.start === 0);
        return <RecordRow key={mark.id} id={"search-mark-" + mark.id} record={{
          ...mark, snippet: searchSnippet(text, query) ?? (!query || text !== mark.text ? browsingSnippet(text) : undefined),
        }} lang={lang} original select={() => open(mark.record_id, { id: mark.id, generation })} />;
      })}
    </section>)}
    {data.next_cursor && <button type="button" className="link search-more" disabled={data.pages !== pages} onClick={() => setPages(value => value + 1)}>{t.more}</button>}
  </>;
}
