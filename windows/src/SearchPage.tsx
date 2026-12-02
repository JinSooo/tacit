import { useCallback, useEffect, useRef, useState } from "react";
import { LockSimpleIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { ActivityRow, DayHeading } from "./ActivityList";
import { ActivityRecords, durationText, recordDuration, type OpenRecord } from "./ActivityRecords";
import { api } from "./api";
import type { Project, RecordSummary, TimelineDay, TimelineFocus } from "./backendTypes";
import { toDayKey } from "./dates";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import { useReaderVersion } from "./ReaderState";
import { searchSnippet } from "./searchSnippet";
import { SourceIcon, sourceLabel } from "./SourceIcons";
import { useResource } from "./useResource";
import { words } from "./words";

async function search(q: string, signal: AbortSignal, previous?: SearchResults) {
  signal.throwIfAborted();
  const [activity, original] = await Promise.all([
    !previous || previous.activityCursor ? api.timeline({ q }, previous?.activityCursor) : undefined,
    !previous || previous.recordCursor ? api.searchRecords(q, previous?.recordCursor) : undefined,
  ]);
  signal.throwIfAborted();
  const projectsByDay = { ...previous?.projectsByDay };
  // 项目名根据当天全部活动决定，包含这次搜索没命中的活动。
  await Promise.all((activity?.days ?? []).map(async ({ date }) => {
    try {
      const day = await api.day(date);
      const ids = new Set([...(day?.detail?.items ?? []), ...(day?.drafts ?? [])].flatMap(item => item.project_id ? [item.project_id] : []));
      projectsByDay[date] = ids.size > 1;
    } catch {
      projectsByDay[date] = false;
    }
  }));
  signal.throwIfAborted();
  return {
    days: [...(previous?.days ?? []), ...(activity?.days ?? [])],
    records: [...(previous?.records ?? []), ...(original?.records ?? []).map(({ body, search_snippet, ...record }) => ({
      ...record, snippet: searchSnippet(body ?? (search_snippet && search_snippet.before + search_snippet.match + search_snippet.after), q),
    }))],
    activityCursor: activity?.next_cursor,
    recordCursor: original?.next_cursor,
    projectsByDay,
  };
}

interface SearchResults {
  days: TimelineDay[];
  records: SearchRecord[];
  activityCursor?: string | null;
  recordCursor?: string | null;
  projectsByDay: Record<string, boolean>;
}

type SearchRecord = RecordSummary & { snippet: ReturnType<typeof searchSnippet> };

export function SearchPage({ lang, projects, open, openTask, openRecord, query, setQuery, ready }: {
  lang: Lang; projects: Project[]; open: (focus: TimelineFocus) => void; openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord;
  query: string; setQuery: (query: string) => void; ready: boolean;
}) {
  const t = words(lang);
  const normalized = query.trim();
  const [submitted, setSubmitted] = useState(normalized);
  const [revision, setRevision] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const clear = () => {
    setSubmitted("");
    setQuery("");
    input.current?.focus();
  };
  useEffect(() => {
    const timeout = window.setTimeout(() => setSubmitted(normalized), 240);
    return () => window.clearTimeout(timeout);
  }, [normalized]);

  return <section className="reading-column search-page" lang={lang}>
    <form className="search-field" role="search" onSubmit={event => {
      event.preventDefault();
      if (normalized === submitted) setRevision(n => n + 1);
      else setSubmitted(normalized);
    }}>
      <MagnifyingGlassIcon size={16} aria-hidden />
      <input ref={input} type="search" autoFocus value={query} maxLength={4096} aria-label={t.search} placeholder={t.searchPlaceholder}
        onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.key === "Escape" && !event.nativeEvent.isComposing && query) {
            event.preventDefault();
            clear();
          }
        }} />
      {query && <button type="button" className="search-clear" aria-label={t.clearSearch} title={t.clearSearch} onClick={clear}>
        <XIcon size={14} aria-hidden />
      </button>}
    </form>
    {!ready && normalized && <p className="timeline-message attention" role="status">{t.unavailableRefresh}</p>}
    {ready && submitted && submitted === normalized &&
      <SearchMatches key={JSON.stringify([submitted, revision])} query={submitted} lang={lang} projects={projects}
        open={open} openTask={openTask} openRecord={openRecord} refresh={() => setRevision(n => n + 1)} />}
  </section>;
}

function SearchMatches({ query, lang, projects, open, openTask, openRecord, refresh }: {
  query: string; lang: Lang; projects: Project[]; open: (focus: TimelineFocus) => void; openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord; refresh: () => void;
}) {
  const t = words(lang);
  const visit = useReaderVersion();
  const activeReads = useRef<AbortController>(undefined);
  const morePages = useRef(0);
  const [additional, setAdditional] = useState<{ visit: string; result: SearchResults }>();
  const [expanded, setExpanded] = useState<{ day: string; id: string }>();
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState<string>();
  const [failed, setFailed] = useState(false);
  const results = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    activeReads.current = controller;
    setOpening(undefined);
    setBusy(false);
    setFailed(false);
    return () => controller.abort();
  }, [visit]);
  const load = useCallback(async (signal: AbortSignal) => {
    let result = await search(query, signal);
    for (let i = 0; i < morePages.current && (result.activityCursor || result.recordCursor); i++) {
      result = await search(query, signal, result);
    }
    return result;
  }, [query]);
  const { data, error } = useResource(query, load);
  const result = additional?.visit === visit ? additional.result : data;

  async function more() {
    const signal = activeReads.current?.signal;
    if (busy || !result || !signal || signal.aborted) return;
    setBusy(true);
    setFailed(false);
    try {
      const next = await search(query, signal, result);
      if (signal.aborted) return;
      morePages.current += 1;
      setAdditional({ visit, result: next });
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  async function reveal(record: RecordSummary) {
    const signal = activeReads.current?.signal;
    if (opening || !signal || signal.aborted) return;
    setOpening(record.id);
    setFailed(false);
    try {
      const location = await api.timelineLocation(record.id);
      if (!signal.aborted && results.current && !results.current.closest("[inert]")) {
        open({ day: location.date, record: record.corrects || record.id, search: { version: record.id, query } });
      }
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) setOpening(undefined);
    }
  }

  const byDay = new Map<string, { items: TimelineDay["items"]; records: SearchRecord[] }>();
  for (const { date, items } of result?.days ?? []) {
    if (!byDay.has(date) && items.length) byDay.set(date, { items, records: [] });
  }
  for (const record of result?.records ?? []) {
    const date = toDayKey(new Date(record.t_start));
    const group = byDay.get(date) ?? { items: [], records: [] };
    if (!group.records.some(row => row.id === record.id)) group.records.push(record);
    byDay.set(date, group);
  }

  return <div className="search-results" ref={results}>
    {!error && !result && <DelayedMessage text={t.searching} />}
    {result && !byDay.size && <p className="timeline-message">{t.noResults}</p>}
    {[...byDay.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([date, { items, records }]) =>
      <section className="search-day" key={date}>
        <DayHeading day={date} lang={lang} showWeekday />
        <div className="search-day-results">
          {items.length > 0 && <ol className="activities">
            {items.map(item => {
              const selected = expanded?.day === date && expanded.id === item.id;
              const project = result?.projectsByDay[date] ? projects.find(project => project.id === item.project_id)?.name : undefined;
              return <ActivityRow key={item.id} item={item} lang={lang} project={project} open={selected}
                toggle={() => setExpanded(selected ? undefined : { day: date, id: item.id })}>
                {selected && <>
                  <ActivityRecords day={date} item={item} draft={false} lang={lang} changed={refresh} openRecord={openRecord}
                    taskHistory={item.thread_id ? () => openTask(item.thread_id!, refresh) : undefined} />
                  <div className="activity-jump">
                    <button className="text-button" onClick={() => open({ day: date, segment: item.id })}>{t.openTimeline}</button>
                  </div>
                </>}
              </ActivityRow>;
            })}
          </ol>}
          {records.map(record => <SearchRecordRow key={record.id} record={record} lang={lang}
            opening={opening === record.id} disabled={opening !== undefined} reveal={() => void reveal(record)} />)}
        </div>
      </section>)}
    {(Boolean(error) || failed) && <p className="timeline-message attention" role="alert">{t.couldNotFinish}</p>}
    {(result?.activityCursor || result?.recordCursor) && <button className="text-button" disabled={busy} onClick={() => void more()}>{t.loadMore}</button>}
  </div>;
}

function SearchRecordRow({ record, lang, opening, disabled, reveal }: {
  record: SearchRecord; lang: Lang; opening: boolean; disabled: boolean; reveal: () => void;
}) {
  const t = words(lang);
  const app = { source: record.source, app: record.context?.app };
  const title = record.title.trim() || sourceLabel(app, lang);
  const start = formatTime(record.t_start, lang);
  const end = formatTime(record.t_end, lang);
  const duration = recordDuration(record);
  const { snippet } = record;
  const address = record.context?.url;
  const url = address && URL.canParse(address) ? new URL(address) : undefined;
  const place = url && ["http:", "https:"].includes(url.protocol) ? url.hostname : record.context?.repo ?? record.context?.cwd;

  return <button type="button" className="search-record" aria-description={t.openTimeline} aria-busy={opening} disabled={disabled} onClick={reveal}>
    <span className="search-record-time mono-numbers">
      <span>{start}</span>
      {end && end !== start && <span>{t.rangeEnd(end)}</span>}
      {duration >= 60_000 && <span className="search-record-duration">{durationText(duration, lang)}</span>}
    </span>
    <span className="search-record-icon"><SourceIcon size={22} app={app} lang={lang} /></span>
    <span className="search-record-content">
      {snippet && <span className="search-record-snippet search-record-hit">
        {snippet.map(({ text, isMatch }, index) => isMatch ? <mark key={index}>{text}</mark> : text)}
      </span>}
      <span className="search-record-heading">
        <strong>{title}</strong>
        {record.capture?.method === "ocr" && <span>{t.searchScreenText}</span>}
        {(record.sensitivity === "redacted" || (record.redactions ?? 0) > 0) && <span>{t.searchSecretsHidden}</span>}
        {record.sensitivity === "private" && <LockSimpleIcon size={12} role="img" aria-label={t.searchPrivateRecord} />}
      </span>
      {!snippet && place && <span className="search-record-snippet">{place}</span>}
    </span>
  </button>;
}
