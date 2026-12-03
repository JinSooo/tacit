import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { AGENT_TOOLS } from "../../packages/record/agent-tools";
import { api, RequestError } from "./api";
import type { HistoryRecord, RecordAgentReadPage, RecordQuote } from "./backendTypes";
import { formatReadingDate } from "./dates";
import type { Lang } from "./i18n";
import { useReaderVersion } from "./ReaderState";
import { QuoteMarkAction } from "./QuoteMarkAction";
import type { QuoteSelection } from "./quoteMarks";
import type { SearchHitRange } from "../../packages/record/search-snippet";
import { useResource } from "./useResource";
import { words } from "./words";

export const RecordLiveAccess = createContext<{ generation: number; revision: number; quote: boolean; audit: boolean; mark?: boolean } | undefined>(undefined);

export function RecordLiveActions({ record, preferred, project, lang, initialRange }: {
  record: HistoryRecord; preferred: string; project?: string; lang: Lang; initialRange?: SearchHitRange;
}) {
  const access = useContext(RecordLiveAccess);
  const readerVersion = useReaderVersion();
  if (!(access?.quote || access?.audit) || record.sensitivity === "private" || record.corrections?.at(-1)?.sensitivity === "private") return null;
  return <LiveActions key={JSON.stringify([readerVersion, access.generation, access.revision, access.quote, access.audit, access.mark, record.id, preferred, project, initialRange])}
    record={record} preferred={preferred} project={project} lang={lang} access={access} initialRange={initialRange} />;
}

function clipboardText(quote: RecordQuote, lang: Lang) {
  const t = words(lang);
  const details = [
    `${t.quoteSource}: ${quote.source}`, `${t.quoteTime}: ${quote.t_start}`,
    `Record ID: ${quote.record_id}`, `Version ID: ${quote.version_id}`,
  ];
  if (quote.version_id !== quote.record_id) {
    details.push(`${t.quoteVersionSource}: ${quote.version_source}`, `${t.quoteVersionTime}: ${quote.version_time}`);
  }
  return quote.text + "\n\n" + details.join("\n");
}

// A textarea presents CRLF as one LF. Map its offsets back to the stored body.
function rawOffset(text: string, offset: number) {
  let raw = offset;
  for (const match of text.matchAll(/\r\n/g)) {
    if (match.index >= raw) break;
    raw += 1;
  }
  return raw;
}

function PublicQuoteVersion({ record, version, generation, project, lang, active, children }: {
  record: HistoryRecord; version: HistoryRecord; generation: number; project?: string; lang: Lang;
  active: (signal: AbortSignal) => boolean; children: ReactNode;
}) {
  // Versions are immutable. One nonblank Unicode character verifies this version through the live quote API.
  const verify = useCallback(async (signal: AbortSignal) => {
    const first = /\S/u.exec(version.body);
    if (!first || !active(signal)) return false;
    const result = await api.recordQuote(record.id, version.id, first.index, first.index + first[0].length, generation, project);
    return active(signal) && result.record_id === record.id && result.version_id === version.id && result.text === first[0];
  }, [record.id, version.id, version.body, generation, project, active]);
  const { data, error } = useResource(version.id, verify, 30_000);
  const t = words(lang);
  if (error || data === false) return <span className="attention" role="alert">{t.quoteUnavailable}</span>;
  if (data === undefined) return <span className="muted" role="status">{t.readingRecords}</span>;
  return children;
}

function LiveActions({ record, preferred, project, lang, access, initialRange }: {
  record: HistoryRecord; preferred: string; project?: string; lang: Lang; initialRange?: SearchHitRange;
  access: NonNullable<React.ContextType<typeof RecordLiveAccess>>;
}) {
  const t = words(lang);
  const versions = [record, ...(record.corrections ?? [])].filter(row => row.sensitivity !== "private" && row.body);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [pickedVersion, setPickedVersion] = useState(preferred);
  const version = versions.find(row => row.id === pickedVersion) ?? versions.at(-1);
  const field = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState<QuoteSelection>();
  const panel = useRef<HTMLDivElement>(null);
  const quoteRequest = useRef<AbortController>(null);
  const readsRequest = useRef<AbortController>(null);
  const readsCursor = useRef<string>(undefined);
  const [copyState, setCopyState] = useState<"busy" | "copied" | "error" | "selection" | "unavailable">();
  const [readsOpen, setReadsOpen] = useState(false);
  const [readsBusy, setReadsBusy] = useState(false);
  const [readsError, setReadsError] = useState(false);
  const [page, setPage] = useState<RecordAgentReadPage>();

  const closeReads = useCallback(() => {
    readsRequest.current?.abort();
    readsRequest.current = null;
    readsCursor.current = undefined;
    setReadsOpen(false);
    setReadsBusy(false);
    setReadsError(false);
    setPage(undefined);
  }, []);

  useLayoutEffect(() => {
    function cancelRequests() {
      quoteRequest.current?.abort();
      readsRequest.current?.abort();
      quoteRequest.current = null;
      readsRequest.current = null;
    }
    function hideDetails() {
      cancelRequests();
      setQuoteOpen(false);
      setSelection(undefined);
      setCopyState(undefined);
      closeReads();
    }
    function visibilityChanged() {
      if (document.visibilityState === "hidden") hideDetails();
    }
    // A WebView2 window can lose or regain focus while the document remains visible.
    window.addEventListener("blur", hideDetails);
    window.addEventListener("focus", hideDetails);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      window.removeEventListener("blur", hideDetails);
      window.removeEventListener("focus", hideDetails);
      document.removeEventListener("visibilitychange", visibilityChanged);
      cancelRequests();
    };
  }, [closeReads]);

  function resetQuote() {
    setSelection(undefined);
    quoteRequest.current?.abort();
    quoteRequest.current = null;
    setCopyState(undefined);
  }

  const stillOpen = useCallback((signal: AbortSignal) =>
    !signal.aborted && document.visibilityState !== "hidden" && !!panel.current?.isConnected && !panel.current.closest("[inert]"), []);

  const selected = useCallback((input: HTMLTextAreaElement) => {
    if (!version || !access.mark) return;
    const start = rawOffset(version.body, input.selectionStart), end = rawOffset(version.body, input.selectionEnd);
    const value = end - start <= 4096 && version.body.slice(start, end).trim()
      ? { record_id: record.id, version_id: version.id, start, end } : undefined;
    setSelection(previous => previous?.version_id === value?.version_id && previous?.start === value?.start
      && previous?.end === value?.end ? previous : value);
  }, [access.mark, record.id, version]);

  const attachField = useCallback((input: HTMLTextAreaElement | null) => {
    field.current = input;
    if (!input || !version || version.id !== preferred || !initialRange) return;
    // Map stored UTF-16 offsets back to the textarea's LF line endings.
    const displayed = (offset: number) => version.body.slice(0, offset).replace(/\r\n?/g, "\n").length;
    input.setSelectionRange(displayed(initialRange.start), displayed(initialRange.end));
    selected(input);
  }, [initialRange, preferred, selected, version]);

  async function copy() {
    const input = field.current;
    if (!version || !input || quoteRequest.current) return;
    const body = version.body;
    const start = rawOffset(body, input.selectionStart), end = rawOffset(body, input.selectionEnd);
    const selection = body.slice(start, end);
    if (!selection.trim() || end - start > 4096) {
      setCopyState("selection");
      return;
    }
    const controller = new AbortController();
    quoteRequest.current = controller;
    setCopyState("busy");
    try {
      const result = await api.recordQuote(record.id, version.id, start, end, access.generation, project);
      if (!stillOpen(controller.signal) || input !== field.current) return;
      if (result.record_id !== record.id || result.version_id !== version.id || result.text !== selection) throw new Error();
      await navigator.clipboard.writeText(clipboardText(result, lang));
      if (stillOpen(controller.signal)) setCopyState("copied");
    } catch (error) {
      if (stillOpen(controller.signal)) {
        if (error instanceof RequestError && [401, 403, 404].includes(error.status)) {
          setCopyState("unavailable");
          closeReads();
        } else setCopyState("error");
      }
    } finally {
      if (quoteRequest.current === controller) {
        quoteRequest.current = null;
        setCopyState(state => state === "busy" ? undefined : state);
      }
    }
  }

  const loadReads = useCallback(async (cursor?: string) => {
    if (readsRequest.current) return;
    const controller = new AbortController();
    readsRequest.current = controller;
    setReadsBusy(true);
    setReadsError(false);
    try {
      const result = await api.recordAgentReads(record.id, access.generation, cursor);
      if (stillOpen(controller.signal)) {
        readsCursor.current = cursor;
        setPage(result);
      }
    } catch (error) {
      if (stillOpen(controller.signal)) {
        setPage(undefined);
        setReadsError(true);
        if (error instanceof RequestError && [401, 404].includes(error.status)) {
          quoteRequest.current?.abort();
          quoteRequest.current = null;
          setCopyState("unavailable");
        }
      }
    } finally {
      if (readsRequest.current === controller) {
        readsRequest.current = null;
        setReadsBusy(false);
      }
    }
  }, [record.id, access.generation, stillOpen]);

  useEffect(() => {
    if (!readsOpen) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "hidden" && panel.current && !panel.current.closest("[inert]")) {
        void loadReads(readsCursor.current);
      }
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [readsOpen, loadReads]);

  function toggleReads() {
    if (readsOpen) {
      closeReads();
    } else {
      readsCursor.current = undefined;
      setReadsOpen(true);
      void loadReads();
    }
  }

  return <div className="record-live-actions" ref={panel}>
    <div className="record-inspector-actions">
      {access.quote && version && <button className="text-button" aria-expanded={quoteOpen} onClick={() => {
        resetQuote();
        setPickedVersion(preferred);
        setQuoteOpen(!quoteOpen);
      }}>{quoteOpen ? t.closeQuote : t.selectQuote}</button>}
      {access.audit && <button className="text-button" aria-expanded={readsOpen} onClick={toggleReads}>
        {readsOpen ? t.hideReadHistory : t.readHistory}
      </button>}
    </div>
    {quoteOpen && version && <div className="record-quote-panel">
      {versions.length > 1 && <label>{t.quoteVersion} <select value={version.id} onChange={event => {
        resetQuote();
        setPickedVersion(event.currentTarget.value);
      }}>
        {versions.map(row => <option key={row.id} value={row.id}>
          {row.id === record.id && row.source !== "manual.correction" ? t.raw : t.correctedAt(new Date(row.t_start).toLocaleString(lang))}
        </option>)}
      </select></label>}
      {copyState === "unavailable" ? <span className="attention" role="alert">{t.quoteUnavailable}</span> :
      <PublicQuoteVersion key={version.id} record={record} version={version} generation={access.generation} project={project} lang={lang} active={stillOpen}>
        <textarea ref={attachField} onSelect={event => selected(event.currentTarget)} readOnly aria-label={t.exactText} value={version.body.replace(/\r\n?/g, "\n")}
          onCopy={event => { event.preventDefault(); void copy(); }} />
        <div className="record-inspector-actions">
          <button className="text-button" disabled={copyState === "busy"} onClick={() => void copy()}>{t.copyQuote}</button>
          {selection?.version_id === version.id && <QuoteMarkAction key={JSON.stringify(selection)}
            selection={selection} generation={access.generation} lang={lang} />}
        </div>
        {copyState === "copied" && <span className="muted" role="status">{t.copied}</span>}
        {copyState === "busy" && <span className="muted" role="status">{t.readingRecords}</span>}
        {copyState === "selection" && <span className="muted" role="status">{t.quoteSelectionRequired}</span>}
        {copyState === "error" && <span className="attention" role="alert">{t.quoteUnavailable}</span>}
      </PublicQuoteVersion>}
    </div>}
    {readsOpen && <div className="record-read-history">
      {readsError && <p className="attention" role="alert">{t.readHistoryUnavailable}</p>}
      {readsBusy && <p className="muted" role="status">{t.readingRecords}</p>}
      {page && (!page.reads.length ? <p className="muted">{t.noRecordReads}</p> :
        <ul>{page.reads.map((read, index) => <li key={index}>
          {AGENT_TOOLS.find(tool => tool.id === read.tool)?.label ?? read.tool}
          {" · "}<time dateTime={read.at} title={read.at}>{formatReadingDate(new Date(read.at), lang)} {new Date(read.at).toLocaleTimeString(lang)}</time>
          {" · "}{read.kind === "search" ? t.readSearchResult : t.readOriginalRequest}
        </li>)}</ul>)}
      {page?.next_cursor && <button className="text-button" disabled={readsBusy} onClick={() => void loadReads(page.next_cursor!)}>{t.earlierReads}</button>}
    </div>}
  </div>;
}
