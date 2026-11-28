import { useCallback, useEffect, useRef, useState } from "react";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { DayActivities, DayHeading } from "./ActivityList";
import { api } from "./api";
import type { Project, RecordSummary, TimelineDay, TimelineFocus } from "./backendTypes";
import { toDayKey } from "./dates";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import { SourceIcon, sourceLabel } from "./SourceIcons";
import { useResource } from "./useResource";
import { words } from "./words";

async function search(q: string, previous?: SearchResults) {
  const [activity, original] = await Promise.all([
    !previous || previous.activityCursor ? api.timeline({ q }, previous?.activityCursor) : undefined,
    !previous || previous.recordCursor ? api.searchRecords(q, previous?.recordCursor) : undefined,
  ]);
  const projectsByDay = { ...previous?.projectsByDay };
  await Promise.all((activity?.days ?? []).map(async ({ date }) => {
    try {
      const day = await api.day(date);
      const ids = new Set([...(day?.detail?.items ?? []), ...(day?.drafts ?? [])].flatMap(item => item.project_id ? [item.project_id] : []));
      projectsByDay[date] = ids.size > 1;
    } catch {
      projectsByDay[date] = false;
    }
  }));
  return {
    days: [...(previous?.days ?? []), ...(activity?.days ?? [])],
    records: [...(previous?.records ?? []), ...(original?.records ?? [])],
    activityCursor: activity?.next_cursor,
    recordCursor: original?.next_cursor,
    projectsByDay,
  };
}

interface SearchResults {
  days: TimelineDay[];
  records: RecordSummary[];
  activityCursor?: string | null;
  recordCursor?: string | null;
  projectsByDay: Record<string, boolean>;
}

export function SearchPage({ lang, projects, open, openTask, query, setQuery, ready }: {
  lang: Lang; projects: Project[]; open: (focus: TimelineFocus) => void; openTask: (id: string) => void;
  query: string; setQuery: (query: string) => void; ready: boolean;
}) {
  const t = words(lang);
  const normalized = query.trim();
  const [submitted, setSubmitted] = useState(normalized);
  useEffect(() => {
    const timeout = window.setTimeout(() => setSubmitted(normalized), 240);
    return () => window.clearTimeout(timeout);
  }, [normalized]);

  return <section className="reading-column search-page">
    <form className="search-field" role="search" onSubmit={event => { event.preventDefault(); setSubmitted(normalized); }}>
      <MagnifyingGlassIcon size={18} aria-hidden />
      <input type="search" autoFocus value={query} maxLength={4096} aria-label={t.search} placeholder={t.searchPlaceholder}
        onChange={event => setQuery(event.target.value)} />
    </form>
    {!ready && normalized && <p className="timeline-message attention" role="status">{t.unavailableRefresh}</p>}
    {ready && submitted && submitted === normalized &&
      <SearchMatches key={submitted} query={submitted} lang={lang} projects={projects} open={open} openTask={openTask} />}
  </section>;
}

function SearchMatches({ query, lang, projects, open, openTask }: {
  query: string; lang: Lang; projects: Project[]; open: (focus: TimelineFocus) => void; openTask: (id: string) => void;
}) {
  const t = words(lang);
  const [revision, setRevision] = useState(0);
  const [additional, setAdditional] = useState<SearchResults>();
  const [busy, setBusy] = useState(false);
  const [opening, setOpening] = useState<string>();
  const [failed, setFailed] = useState(false);
  const active = useRef(false);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const load = useCallback(() => search(query), [query]);
  const { data, error } = useResource(query + ":" + revision, load);
  const result = additional ?? data;

  async function more() {
    if (busy || !result) return;
    setBusy(true);
    setFailed(false);
    try {
      const next = await search(query, result);
      if (active.current) setAdditional(next);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  async function reveal(record: RecordSummary) {
    if (opening) return;
    setOpening(record.id);
    setFailed(false);
    try {
      const location = await api.timelineLocation(record.id);
      if (active.current) open({ day: location.date, record: record.corrects || record.id });
    } catch {
      setFailed(true);
    } finally {
      setOpening(undefined);
    }
  }

  const byDay = new Map<string, { items: TimelineDay["items"]; records: RecordSummary[] }>();
  for (const { date, items } of result?.days ?? []) byDay.set(date, { items, records: [] });
  for (const record of result?.records ?? []) {
    const date = toDayKey(new Date(record.t_start));
    const group = byDay.get(date) ?? { items: [], records: [] };
    if (!group.records.some(row => row.id === record.id)) group.records.push(record);
    byDay.set(date, group);
  }

  return <div className="search-results">
    {!error && !result && <DelayedMessage text={t.searching} />}
    {result && !byDay.size && <p className="timeline-message">{t.noResults}</p>}
    {[...byDay.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([date, { items, records }]) =>
      <section className="grouped-activities" key={date}>
        <DayHeading day={date} lang={lang} />
        {items.length > 0 && <DayActivities day={date} items={items} lang={lang} projects={result?.projectsByDay[date] ? projects : undefined}
          changed={() => { setAdditional(undefined); setRevision(n => n + 1); }} openTask={openTask}
          jump={segment => open({ day: date, segment })} />}
        {records.map(record => {
          const app = { source: record.source, app: record.context?.app };
          return <button className="record-row search-record" key={record.id} aria-busy={opening === record.id}
            disabled={!!opening} onClick={() => void reveal(record)}>
            <SourceIcon size={20} app={app} lang={lang} />
            <span className="record-caption"><strong>{record.title || sourceLabel(app, lang)}</strong>
              <span className="muted mono-numbers">{formatTime(record.t_start, lang)} {sourceLabel(app, lang)}</span></span>
          </button>;
        })}
      </section>)}
    {(Boolean(error) || failed) && <p className="timeline-message attention" role="alert">{t.couldNotFinish}</p>}
    {(result?.activityCursor || result?.recordCursor) && <button className="text-button" disabled={busy} onClick={() => void more()}>{t.loadMore}</button>}
  </div>;
}
