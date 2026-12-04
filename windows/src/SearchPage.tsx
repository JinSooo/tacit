import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { LockSimpleIcon, MagnifyingGlassIcon, XIcon } from "@phosphor-icons/react";
import { ActivityRow, DayHeading } from "./ActivityList";
import { ActivityRecords, durationText, recordDuration, type OpenRecord } from "./ActivityRecords";
import { api } from "./api";
import type { Project, RecordSummary, TimelineDay, TimelineFocus } from "./backendTypes";
import { localDayBounds, toDayKey } from "./dates";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import { activityKey, groupTimelineDays, readLocalTimeline, recordTimelineFocus, type LocatedItem } from "./localTimeline";
import { useQuoteMarkVisibility, type QuoteMark, type QuoteMarkLink } from "./quoteMarks";
import { RecordLiveAccess } from "./RecordLiveActions";
import { useReaderVersion } from "./ReaderState";
import { searchSnippet } from "./searchSnippet";
import { recordDisplayTitle, recordSourceApp, searchSourceName, SourceIcon, sourceLabel } from "./SourceIcons";
import { useResource } from "./useResource";
import { words } from "./words";

type SearchFilter = { firstDay: string; lastDay: string; source: string };

function dayBounds(firstDay: string, lastDay: string) {
  const [start] = localDayBounds(firstDay);
  const [, end] = localDayBounds(lastDay);
  return { from: new Date(start).toISOString(), to: new Date(end - 1).toISOString() };
}

async function search(q: string, filter: SearchFilter | undefined, signal: AbortSignal, previous?: SearchResults) {
  signal.throwIfAborted();
  const [activity, original] = await Promise.all([
    !filter && (!previous || previous.activityCursor) ? api.timeline({ q }, previous?.activityCursor) : undefined,
    !previous || previous.recordCursor ? api.searchRecords(q, previous?.recordCursor, filter && { ...dayBounds(filter.firstDay, filter.lastDay), ...(filter.source && { source: filter.source }) }) : undefined,
  ]);
  signal.throwIfAborted();
  const projectsByDay = { ...previous?.projectsByDay };
  // 项目名根据当天全部活动决定，包含这次搜索没命中的活动。
  await Promise.all(groupTimelineDays(activity?.days ?? []).map(async ({ date }) => {
    try {
      const day = await readLocalTimeline(date, { readDay: api.day, readTimeZone: api.hubTimeZone, signal });
      const ids = new Set(day?.rows.flatMap(({ item }) => item.project_id ? [item.project_id] : []));
      projectsByDay[date] = ids.size > 1;
    } catch {
      projectsByDay[date] = false;
    }
  }));
  signal.throwIfAborted();
  return {
    days: [...(previous?.days ?? []), ...(activity?.days ?? [])],
    records: [...(previous?.records ?? []), ...(original?.records ?? []).map(({ body, search_snippet, ...record }) => ({
      ...record, snippet: !q && body?.trim() ? [{ text: Array.from(body.trim().replace(/\s+/gu, " ")).slice(0, 120).join(""), isMatch: false }] : searchSnippet(body ?? (search_snippet && search_snippet.before + search_snippet.match + search_snippet.after), q),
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

export function SearchPage({ lang, projects, open, openTask, openRecord, query, setQuery, ready, openMarked, marksActive = true }: {
  lang: Lang; projects: Project[]; open: (focus: TimelineFocus) => void; openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord;
  query: string; setQuery: (query: string) => void; ready: boolean;
  openMarked?: (record: string, mark: QuoteMarkLink) => void;
  marksActive?: boolean;
}) {
  const t = words(lang);
  const normalized = query.trim();
  const [filter, setFilter] = useState<SearchFilter>();
  const [markedOnly, setMarkedOnly] = useState(false);
  const zh = lang === "zh";
  const firstDay = filter?.firstDay, lastDay = filter?.lastDay;
  const fetchSources = useCallback(() => firstDay && lastDay
    ? api.recordSources(dayBounds(firstDay, lastDay)) : Promise.resolve([]), [firstDay, lastDay]);
  const { data: sources, error: sourceError } = useResource(JSON.stringify([firstDay, lastDay]), fetchSources, 0, !!filter && ready);
  const availableSources = Array.from(new Set([...(sourceError ? [] : sources ?? []), ...(filter?.source ? [filter.source] : [])]))
    .sort((a, b) => searchSourceName(a, lang).localeCompare(searchSourceName(b, lang), lang));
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
    <div className="record-search-filters">
      {openMarked && <label className="search-marks-toggle"><input type="checkbox" checked={markedOnly}
        onChange={event => setMarkedOnly(event.target.checked)} />{zh ? "只看重点" : "Marked quotes only"}</label>}
      <button type="button" className="text-button" aria-expanded={!!filter}
        onClick={() => setFilter(filter ? undefined : { firstDay: toDayKey(), lastDay: toDayKey(), source: "" })}>
        {filter ? (zh ? "清除筛选" : "Clear filters") : (zh ? "按日期和来源查找" : "Filter by date and source")}
      </button>
      {filter && <div className="record-search-fields">
        <label>{zh ? "从" : "From"} <input type="date" value={filter.firstDay} onChange={event => {
          const firstDay = event.target.value;
          if (firstDay) setFilter({ ...filter, firstDay,
            lastDay: filter.firstDay === filter.lastDay || firstDay > filter.lastDay ? firstDay : filter.lastDay });
        }} /></label>
        <label>{zh ? "到" : "Through"} <input type="date" value={filter.lastDay} min={filter.firstDay} onChange={event => {
          const lastDay = event.target.value;
          if (lastDay >= filter.firstDay) setFilter({ ...filter, lastDay });
        }} /></label>
        <label>{zh ? "来源" : "Source"} <select value={filter.source} onChange={event => setFilter({ ...filter, source: event.target.value })}>
          <option value="">{zh ? "全部来源" : "All sources"}</option>
          {availableSources.map(source => <option key={source} value={source}>{searchSourceName(source, lang)}</option>)}
        </select></label>
        {Boolean(sourceError) && <span role="status" className="muted">{zh ? "来源列表暂时读不到" : "Source list unavailable"}</span>}
      </div>}
    </div>
    {!ready && (normalized || filter || markedOnly) && <p className="timeline-message attention" role="status">{t.unavailableRefresh}</p>}
    {ready && markedOnly && marksActive && openMarked && submitted === normalized && <MarkedMatches
      key={JSON.stringify([submitted, filter, revision])} query={submitted} filter={filter} lang={lang} open={openMarked} />}
    {ready && !markedOnly && (submitted || filter) && submitted === normalized &&
      <SearchMatches key={JSON.stringify([submitted, filter, revision])} query={submitted} filter={filter} lang={lang} projects={projects}
        open={open} openTask={openTask} openRecord={openRecord} refresh={() => setRevision(n => n + 1)} />}
  </section>;
}

function MarkedMatches({ query, filter, lang, open }: {
  query: string; filter?: SearchFilter; lang: Lang; open: NonNullable<Parameters<typeof SearchPage>[0]["openMarked"]>;
}) {
  const access = useContext(RecordLiveAccess);
  const visibility = useQuoteMarkVisibility(true);
  const [pages, setPages] = useState(1);
  const generation = access?.generation ?? 0;
  const load = useCallback(async (signal: AbortSignal) => {
    const params = { q: query, ...(filter && { ...dayBounds(filter.firstDay, filter.lastDay), source: filter.source }) };
    let page = await api.listQuoteMarks(params, generation);
    const marks = new Map(page.marks.map(mark => [mark.id, mark]));
    for (let i = 1; i < pages && page.next_cursor && !signal.aborted; i++) {
      page = await api.listQuoteMarks(params, generation, page.next_cursor);
      for (const mark of page.marks) marks.set(mark.id, mark);
    }
    return { marks: [...marks.values()], next_cursor: page.next_cursor, pages };
  }, [filter, query, generation, pages]);
  const { data, error } = useResource(JSON.stringify([generation, visibility.revision, access?.revision]), load, 30_000,
    Boolean(access?.quote && visibility.visible));
  const t = words(lang);
  const zh = lang === "zh";
  if (!access?.quote || error) return <p className="timeline-message attention" role="status">{t.unavailableRefresh}</p>;
  if (!visibility.visible) return null;
  if (!data) return <DelayedMessage text={t.readingRecords} />;
  if (!data.marks.length) return <p className="timeline-message muted">{zh ? "没有符合条件的重点原话" : "No matching marked quotes"}</p>;
  const byDay = new Map<string, QuoteMark[]>();
  for (const mark of data.marks) {
    const date = toDayKey(new Date(mark.t_start));
    const day = byDay.get(date);
    if (day) day.push(mark);
    else byDay.set(date, [mark]);
  }
  return <div className="search-results">
    {[...byDay].map(([date, marks]) => <section key={date}>
      <DayHeading day={date} lang={lang} />
      {marks.map(mark => <SearchRecordRow key={mark.id} record={{
        ...mark, snippet: query ? searchSnippet(mark.text, query) : [{ text: mark.text.trim().replace(/\s+/gu, " "), isMatch: false }],
      }} lang={lang} opening={false} disabled={false} reveal={() => open(mark.record_id, { id: mark.id, generation })}
        hint={t.raw} />)}
    </section>)}
    {data.next_cursor && <button className="text-button" disabled={data.pages !== pages} onClick={() => setPages(value => value + 1)}>{t.loadMore}</button>}
  </div>;
}

function SearchMatches({ query, filter, lang, projects, open, openTask, openRecord, refresh }: {
  query: string; filter?: SearchFilter; lang: Lang; projects: Project[]; open: (focus: TimelineFocus) => void; openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord; refresh: () => void;
}) {
  const t = words(lang);
  const visit = useReaderVersion();
  const activeReads = useRef<AbortController>(undefined);
  const morePages = useRef(0);
  const [additional, setAdditional] = useState<{ visit: string; result: SearchResults }>();
  const [expanded, setExpanded] = useState<string>();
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
    let result = await search(query, filter, signal);
    for (let i = 0; i < morePages.current && (result.activityCursor || result.recordCursor); i++) {
      result = await search(query, filter, signal, result);
    }
    return result;
  }, [query, filter]);
  const { data, error } = useResource(query, load);
  const result = additional?.visit === visit ? additional.result : data;

  async function more() {
    const signal = activeReads.current?.signal;
    if (busy || !result || !signal || signal.aborted) return;
    setBusy(true);
    setFailed(false);
    try {
      const next = await search(query, filter, signal, result);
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
      const location = await recordTimelineFocus(record.id, api, record);
      if (!signal.aborted && results.current && !results.current.closest("[inert]")) {
        open({ ...location, search: query ? { version: record.id, query } : undefined });
      }
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) setOpening(undefined);
    }
  }

  const byDay = new Map<string, { items: LocatedItem[]; records: SearchRecord[] }>();
  for (const { date, items } of groupTimelineDays(result?.days ?? [])) {
    byDay.set(date, { items, records: [] });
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
              const key = activityKey(item, item.canonicalDate);
              const selected = expanded === key;
              const project = result?.projectsByDay[date] ? projects.find(project => project.id === item.project_id)?.name : undefined;
              return <ActivityRow key={key} item={item} lang={lang} project={project} open={selected}
                toggle={() => setExpanded(selected ? undefined : key)}>
                {selected && <>
                  <ActivityRecords day={item.canonicalDate} item={item} draft={false} lang={lang} changed={refresh} openRecord={openRecord}
                    taskHistory={item.thread_id ? () => openTask(item.thread_id!, refresh) : undefined} />
                  <div className="activity-jump">
                    <button className="text-button" onClick={() => open({
                      day: date, canonicalDay: item.canonicalDate, segment: item.id, segmentStart: item.t_start,
                    })}>{t.openTimeline}</button>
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

function SearchRecordRow({ record, lang, opening, disabled, reveal, hint }: {
  record: SearchRecord; lang: Lang; opening: boolean; disabled: boolean; reveal: () => void; hint?: string;
}) {
  const t = words(lang);
  const app = recordSourceApp(record);
  const title = recordDisplayTitle(record, lang) || sourceLabel(app, lang);
  const start = formatTime(record.t_start, lang);
  const end = formatTime(record.t_end, lang);
  const duration = recordDuration(record);
  const { snippet } = record;
  const address = record.context?.url;
  const url = address && URL.canParse(address) ? new URL(address) : undefined;
  const place = url && ["http:", "https:"].includes(url.protocol) ? url.hostname : record.context?.repo ?? record.context?.cwd;

  return <button type="button" className="search-record" aria-description={hint ?? t.openTimeline} aria-busy={opening} disabled={disabled} onClick={reveal}>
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
