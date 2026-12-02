import { createContext, useContext, useLayoutEffect, useRef, useState } from "react";
import { AGENT_TOOLS } from "../../packages/record/agent-tools";
import { api } from "./api";
import type { HistoryRecord, RecordAgentReadPage, RecordQuote } from "./backendTypes";
import { formatReadingDate } from "./dates";
import type { Lang } from "./i18n";
import { useReaderVersion } from "./ReaderState";
import { words } from "./words";

export const RecordLiveAccess = createContext<{ generation: number; revision: number; quote: boolean; audit: boolean } | undefined>(undefined);

export function RecordLiveActions({ record, preferred, project, lang }: {
  record: HistoryRecord; preferred: string; project?: string; lang: Lang;
}) {
  const access = useContext(RecordLiveAccess);
  const readerVersion = useReaderVersion();
  if (!(access?.quote || access?.audit) || record.sensitivity === "private" || record.corrections?.at(-1)?.sensitivity === "private") return null;
  return <LiveActions key={JSON.stringify([readerVersion, access.generation, access.revision, access.quote, access.audit, record.id, preferred, project])}
    record={record} preferred={preferred} project={project} lang={lang} access={access} />;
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

function LiveActions({ record, preferred, project, lang, access }: {
  record: HistoryRecord; preferred: string; project?: string; lang: Lang;
  access: NonNullable<React.ContextType<typeof RecordLiveAccess>>;
}) {
  const t = words(lang);
  const versions = [record, ...(record.corrections ?? [])].filter(row => row.sensitivity !== "private" && row.body);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [pickedVersion, setPickedVersion] = useState(preferred);
  const version = versions.find(row => row.id === pickedVersion) ?? versions.at(-1);
  const field = useRef<HTMLTextAreaElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const quoteRequest = useRef<AbortController>(null);
  const readsRequest = useRef<AbortController>(null);
  const [copyState, setCopyState] = useState<"busy" | "copied" | "error" | "selection">();
  const [readsOpen, setReadsOpen] = useState(false);
  const [readsBusy, setReadsBusy] = useState(false);
  const [readsError, setReadsError] = useState(false);
  const [page, setPage] = useState<RecordAgentReadPage>();

  useLayoutEffect(() => {
    function cancelRequests() {
      quoteRequest.current?.abort();
      readsRequest.current?.abort();
      quoteRequest.current = null;
      readsRequest.current = null;
    }
    function hideDetails() {
      if (document.visibilityState !== "hidden") return;
      cancelRequests();
      setQuoteOpen(false);
      setCopyState(undefined);
      setReadsOpen(false);
      setReadsBusy(false);
      setReadsError(false);
      setPage(undefined);
    }
    document.addEventListener("visibilitychange", hideDetails);
    return () => {
      document.removeEventListener("visibilitychange", hideDetails);
      cancelRequests();
    };
  }, []);

  function resetQuote() {
    quoteRequest.current?.abort();
    quoteRequest.current = null;
    setCopyState(undefined);
  }

  function stillOpen(signal: AbortSignal) {
    return !signal.aborted && document.visibilityState !== "hidden" && panel.current?.isConnected && !panel.current.closest("[inert]");
  }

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
    } catch {
      if (stillOpen(controller.signal)) setCopyState("error");
    } finally {
      if (quoteRequest.current === controller) {
        quoteRequest.current = null;
        setCopyState(state => state === "busy" ? undefined : state);
      }
    }
  }

  async function loadReads(cursor?: string) {
    if (readsRequest.current) return;
    const controller = new AbortController();
    readsRequest.current = controller;
    setReadsBusy(true);
    setReadsError(false);
    try {
      const result = await api.recordAgentReads(record.id, access.generation, cursor);
      if (stillOpen(controller.signal)) setPage(result);
    } catch {
      if (stillOpen(controller.signal)) {
        setPage(undefined);
        setReadsError(true);
      }
    } finally {
      if (readsRequest.current === controller) {
        readsRequest.current = null;
        setReadsBusy(false);
      }
    }
  }

  function toggleReads() {
    if (readsOpen) {
      readsRequest.current?.abort();
      readsRequest.current = null;
      setPage(undefined);
      setReadsBusy(false);
      setReadsError(false);
    } else {
      void loadReads();
    }
    setReadsOpen(!readsOpen);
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
      <textarea key={version.id} ref={field} readOnly aria-label={t.exactText} value={version.body.replace(/\r\n?/g, "\n")}
        onCopy={event => { event.preventDefault(); void copy(); }} />
      <button className="text-button" disabled={copyState === "busy"} onClick={() => void copy()}>{t.copyQuote}</button>
      {copyState === "copied" && <span className="muted" role="status">{t.copied}</span>}
      {copyState === "busy" && <span className="muted" role="status">{t.readingRecords}</span>}
      {copyState === "selection" && <span className="muted" role="status">{t.quoteSelectionRequired}</span>}
      {copyState === "error" && <span className="attention" role="alert">{t.quoteUnavailable}</span>}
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
