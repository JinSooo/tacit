import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { MenuButton, MenuItem } from "../ui/Menu";
import { DotsThreeIcon } from "@phosphor-icons/react";
import { AGENT_TOOLS } from "../../../packages/record/agent-tools";
import { api, RequestError } from "../api";
import type { HistoryRecord, RecordAgentReadPage, RecordQuote } from "../backendTypes";
import { formatDateTime } from "../dates";
import type { Lang } from "../i18n";
import { useReaderVersion } from "../ReaderState";
import { QuoteMarkAction } from "../search/QuoteMarkAction";
import type { QuoteSelection } from "../search/quoteMarks";
import type { SearchHitRange } from "../../../packages/record/search-snippet";
import { useResource } from "../useResource";
import { recordWords as words } from "./words";

export const RecordLiveAccess = createContext<{ generation: number; revision: number; quote: boolean; audit: boolean; mark?: boolean;
  /** Sentences and names in a conversation can be changed. */ edit?: boolean;
  /** This PC, as records name it. */ device?: string } | undefined>(undefined);

export function RecordLiveActions({ record, preferred, project, lang, initialRange, leading, trailing, actions }:  {
  record: HistoryRecord; preferred: string; project?: string; lang: Lang; initialRange?: SearchHitRange; leading?: ReactNode; trailing?: ReactNode; actions?: ReactNode;
}) {
  const access = useContext(RecordLiveAccess);
  const readerVersion = useReaderVersion();
  if (!(access?.quote || access?.audit) || record.sensitivity === "private" || record.corrections?.at(-1)?.sensitivity === "private") return <div className="record-inspector-actions">
    {actions}{(leading || trailing) && <MenuButton label={words(lang).more} icon={<DotsThreeIcon size={18} />}>{leading}{trailing}</MenuButton>}
  </div>;
  return <LiveActions key={JSON.stringify([readerVersion, access.generation, access.revision, access.quote, access.audit, access.mark, record.id, preferred, project, initialRange])}
    record={record} preferred={preferred} project={project} lang={lang} access={access} initialRange={initialRange} leading={leading} trailing={trailing} actions={actions} />;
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

function PublicQuoteVersion({ record, version, generation, project, lang, active, onExpired, children }: {
  record: HistoryRecord; version: HistoryRecord; generation: number; project?: string; lang: Lang;
  active: (signal: AbortSignal) => boolean; onExpired: () => void; children: ReactNode;
}) {
  // Versions are immutable. One nonblank Unicode character verifies this version through the live quote API.
  const verify = useCallback(async (signal: AbortSignal) => {
    const first = /\S/u.exec(version.body);
    if (!first || !active(signal)) return false;
    const result = await api.recordQuote(record.id, version.id, first.index, first.index + first[0].length, generation, project);
    if ("body_expired" in result && result.body_expired === true) return "expired";
    return active(signal) && result.record_id === record.id && result.version_id === version.id && result.text === first[0];
  }, [record.id, version.id, version.body, generation, project, active]);
  const { data, error } = useResource(version.id, verify, 30_000);
  const t = words(lang);
  useEffect(() => { if (data === "expired") onExpired(); }, [data, onExpired]);
  if (data === "expired") return null;
  if (error || data === false) return <span className="attention" role="alert">{t.quoteUnavailable}</span>;
  if (data === undefined) return <span className="muted" role="status">{t.readingRecords}</span>;
  return children;
}

function LiveActions({ record, preferred, project, lang, access, initialRange, leading, trailing, actions }: {
  record: HistoryRecord; preferred: string; project?: string; lang: Lang; initialRange?: SearchHitRange;
  access: NonNullable<React.ContextType<typeof RecordLiveAccess>>; leading?: ReactNode; trailing?: ReactNode; actions?: ReactNode;
}) {
  const t = words(lang);
  const versions = [record, ...(record.corrections ?? [])].filter(row => row.sensitivity !== "private" && row.body && !row.context?.extra?.body_expired_at);
  const [quoteOpen, setQuoteOpen] = useState(false);
  const [pickedVersion, setPickedVersion] = useState(preferred);
  const version = versions.find(row => row.id === pickedVersion) ?? versions.at(-1);
  const field = useRef<HTMLTextAreaElement>(null);
  const [selection, setSelection] = useState<QuoteSelection>();
  const panel = useRef<HTMLDivElement>(null);
  const quoteRequest = useRef<AbortController>(null);
  const readsRequest = useRef<AbortController>(null);
  const readsCursor = useRef<string>(undefined);
  const [copyState, setCopyState] = useState<"busy" | "copied" | "error" | "unavailable">();
  const [expiredVersions, setExpiredVersions] = useState<Set<string>>(new Set());
  const expired = !!version && expiredVersions.has(version.id);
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
    if (!version) return;
    const start = rawOffset(version.body, input.selectionStart), end = rawOffset(version.body, input.selectionEnd);
    const value = end > start && end - start <= 4096
      ? { record_id: record.id, version_id: version.id, start, end } : undefined;
    setSelection(previous => previous?.version_id === value?.version_id && previous?.start === value?.start
      && previous?.end === value?.end ? previous : value);
  }, [record.id, version]);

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
    if (!selection || end - start > 4096) return;
    const controller = new AbortController();
    quoteRequest.current = controller;
    setCopyState("busy");
    try {
      const result = await api.recordQuote(record.id, version.id, start, end, access.generation, project);
      if (!stillOpen(controller.signal) || input !== field.current) return;
      if ("body_expired" in result && result.body_expired === true) {
        expire(version.id);
        return;
      }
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
      if (!Array.isArray(result?.reads)) throw new Error("Missing record read history");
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

  function expire(id: string) {
    resetQuote();
    setExpiredVersions(previous => new Set(previous).add(id));
  }

  function collapseQuote() {
    resetQuote();
    setQuoteOpen(false);
    setPickedVersion(preferred);
  }

  const tools: Record<string, string> = {
    cli: t.l("命令行", "Command line"), mcp: t.l("其他 AI 工具", "Other AI tool"), ask: t.l("问一问", "Ask"),
  };
  const canMark = access.mark && version && selection?.version_id === version.id &&
    /[^\p{White_Space}\uFEFF]|\u0085/u.test(version.body.slice(selection.start, selection.end));
  const readTitle = t.l("AI 读过没有", "Has AI read this?");
  function closePanel(close: () => void) {
    close();
    panel.current?.querySelector<HTMLButtonElement>(".record-inspector-actions > [aria-haspopup=menu]")?.focus();
  }

  return <div className="record-live-actions" ref={panel}>
    <div className="record-inspector-actions">
      {actions}
      {(leading || trailing || access.audit || access.quote && version && !expired) && <MenuButton label={t.more} icon={<DotsThreeIcon size={18} />}>
        {leading}
        {access.quote && version && !expired && <MenuItem onSelect={() => setQuoteOpen(true)}>{t.selectQuote}…</MenuItem>}
        {access.audit && <MenuItem onSelect={() => {
          if (readsOpen) return;
          setReadsOpen(true);
          void loadReads();
        }}>{readTitle}</MenuItem>}
        {trailing}
      </MenuButton>}
    </div>
    {quoteOpen && version && <ActionPanel className="record-quote-panel" title={t.selectQuote} collapse={t.l("收起", "Collapse")}
      close={() => closePanel(collapseQuote)}>
      {versions.length > 1 && <label>{t.quoteVersion} <select value={version.id} onChange={event => {
        resetQuote();
        setPickedVersion(event.currentTarget.value);
      }}>
        {versions.map(row => <option key={row.id} value={row.id}>
          {row.id === record.id && row.source !== "manual.correction" ? t.raw : t.correctedAt(row.t_start)}
        </option>)}
      </select></label>}
      {expired ? <span className="muted" role="status">{t.screenTextExpired}</span> : copyState === "unavailable" ? <span className="attention" role="alert">{t.quoteUnavailable}</span> :
      <PublicQuoteVersion key={version.id} record={record} version={version} generation={access.generation} project={project} lang={lang} active={stillOpen} onExpired={() => expire(version.id)}>
        <textarea ref={attachField} onSelect={event => selected(event.currentTarget)} readOnly aria-label={t.exactText} value={version.body.replace(/\r\n?/g, "\n")}
          onCopy={event => { event.preventDefault(); void copy(); }} />
        <div className="record-inspector-actions">
          {canMark && selection &&
            <QuoteMarkAction key={JSON.stringify(selection)} selection={selection} generation={access.generation} lang={lang} onExpired={() => expire(version.id)} />}
          <button className="quiet" disabled={!selection || copyState === "busy"} onClick={() => void copy()}>{t.copyQuote}</button>
        </div>
        {copyState === "copied" && <span className="muted" role="status">{t.copied}</span>}
        {copyState === "busy" && <span className="muted" role="status">{t.readingRecords}</span>}
        {copyState === "error" && <span className="attention" role="alert">{t.quoteUnavailable}</span>}
      </PublicQuoteVersion>}
    </ActionPanel>}
    {readsOpen && <ActionPanel className="record-read-history" title={readTitle} collapse={t.l("收起", "Collapse")} close={() => closePanel(closeReads)}>
      {readsError && <p className="attention" role="alert">{t.readHistoryUnavailable}</p>}
      {page && (!page.reads.length ? <p className="muted">{t.noRecordReads}</p> :
        <ul>{page.reads.map((read, index) => <li key={index}>
          {Object.hasOwn(tools, read.tool) ? tools[read.tool] : AGENT_TOOLS.find(tool => tool.id === read.tool)?.label ?? read.tool}
          {" · "}<time dateTime={read.at} title={read.at}>{formatDateTime(read.at, lang) || read.at}</time>
          {" · "}{read.kind === "search" ? t.readSearchResult : t.readOriginalRequest}
        </li>)}</ul>)}
      {page?.next_cursor && <button className="quiet" disabled={readsBusy} onClick={() => void loadReads(page.next_cursor!)}>{t.earlierReads}</button>}
      {readsBusy && <span className="spinner" role="status" aria-label={t.readingRecords} />}
    </ActionPanel>}
  </div>;
}

function ActionPanel({ className, title, collapse, close, children }: {
  className: string; title: string; collapse: string; close: () => void; children: ReactNode;
}) {
  return <section className={className} aria-label={title} onKeyDown={event => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    event.stopPropagation();
    close();
  }}>
    <header className="record-action-panel-heading">
      <h3>{title}</h3>
      <button type="button" className="link" onClick={close}>{collapse}</button>
    </header>
    {children}
  </section>;
}
