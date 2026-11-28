import { useCallback, useEffect, useState } from "react";
import { CaretDownIcon } from "@phosphor-icons/react";
import { ActivityRecords, RecentRecords } from "./ActivityRecords";
import { api } from "./api";
import type { Project, StatusSnapshot, TimelineItem } from "./backendTypes";
import { formatTime, type Lang } from "./i18n";
import type { Route } from "./Sidebar";
import { DetailedDay } from "./DetailedDay";
import { DelayedMessage } from "./DelayedMessage";
import { DayNavigation } from "./DayNavigation";
import { useResource } from "./useResource";
import { localDay, shiftDay } from "./dates";
import { isSkeleton, SourceIcons } from "./SourceIcons";
import { TimelineNotice } from "./TimelineNotice";
import { words } from "./words";

const noOmissions: string[] = [];

interface Props {
  day: string; today: string; setDay: (day: string) => void;
  detailed: boolean; setDetailed: (detailed: boolean) => void;
  lang: Lang; projects: Project[]; snapshot?: StatusSnapshot; go: (route: Route) => void; statusError: boolean; onProjectChange: () => void;
}

export function Timeline({ day, today, setDay, detailed, setDetailed, lang, projects, snapshot, go, statusError, onProjectChange }: Props) {
  const t = words(lang);
  const [expanded, setExpanded] = useState<{ day: string; id: string }>();
  const [revision, setRevision] = useState(0);
  const ready = snapshot?.hub.state === "running";
  const load = useCallback(() => api.day(day), [day]);
  const { data: diary, error } = useResource(day + ":" + revision, load, 10_000, ready);
  const cutoff = diary?.detail?.cutoff;
  const polished = (diary?.detail?.items ?? []).filter(item => Array.isArray(item.record_ids));
  const ids = new Set(polished.map(item => item.id));
  const drafts = day === today ? (diary?.drafts ?? []).filter(item => !ids.has(item.id)) : [];
  const rows = [
    ...polished.map(item => ({ item, draft: false })),
    ...drafts.map(item => ({ item, draft: true })),
  ].sort((a, b) => Date.parse(b.item.t_start) - Date.parse(a.item.t_start) || b.item.id.localeCompare(a.item.id));
  const newestDraft = rows.find(row => row.draft)?.item.id;
  const showProjects = new Set(rows.flatMap(({ item }) => item.project_id ? [item.project_id] : [])).size > 1;

  const requests = useResource("requests", api.requests, 10_000, ready && day === today).data;
  const organizing = requests?.some(request => request.kind === "regen_days"
    && request.from && request.from <= day && request.to && request.to >= day && ["queued", "running"].includes(request.status));
  const needsRecordCheck = !detailed && !!ready && diary !== undefined && !rows.length && !diary?.detail?.summary;
  const readPresence = useCallback(() => api.latestRecordDay(
    localDay(day).toISOString(), new Date(localDay(shiftDay(day, 1)).getTime() - 1).toISOString(),
  ), [day]);
  const presence = useResource(day, readPresence, 20_000, needsRecordCheck);
  // The current backend supplies drafts. Older responses can still expose the pending-record fold.
  const legacyFold = !!cutoff && diary?.drafts === undefined && ready && day === today && !detailed;
  const readRecent = useCallback(() => cutoff ? api.recentRecords(day, cutoff) : Promise.resolve([]), [day, cutoff]);
  const recent = useResource(day + cutoff, readRecent, 20_000, legacyFold).data
    ?.filter(record => !isSkeleton(record.source) && record.sensitivity !== "private") ?? [];
  const [showRecent, setShowRecent] = useState(false);

  useEffect(() => {
    if (ready && day === today) void api.catchUpToday().catch(() => {});
  }, [ready, day, today]);

  return <section className={detailed ? "reading-column timeline is-detailed" : "reading-column timeline"}>
    <DayNavigation day={day} today={today} setDay={setDay} detailed={detailed} setDetailed={setDetailed} lang={lang} ready={ready} />
    {diary?.detail?.summary && <p className="overview">{diary.detail.summary}</p>}
    <TimelineNotice snapshot={snapshot} statusError={statusError} projects={projects} lang={lang}
      openSettings={() => go({ page: "settings" })} onProjectChange={onProjectChange} />
    {Boolean(error) && <p className="timeline-message attention" role="alert">{t.couldNotFinish}</p>}
    {ready && !error && diary === undefined && <DelayedMessage text={t.loadTimeline} />}
    {needsRecordCheck && !error && (presence.data !== undefined || diary?.failed) &&
      <p className={diary?.failed ? "timeline-message attention" : "timeline-message"}>{diary?.failed ? t.summaryFailed : presence.data ? t.noTimeline : t.empty}</p>}
    {detailed && ready && <DetailedDay key={day} day={day} lang={lang} chapters={polished}
      omitted={diary?.detail?.omitted_record_ids ?? noOmissions} changed={() => setRevision(n => n + 1)} />}
    {!detailed && <div key={day} className="timeline-content">
      {recent.length > 0 && cutoff && <div className="recent-fold">
        <button className="text-button" aria-expanded={showRecent} onClick={() => setShowRecent(!showRecent)}>
          <CaretDownIcon className="record-caret" size={12} aria-hidden />
          {organizing ? t.summarizing : t.unprocessed(formatTime(cutoff, lang), recent.length)}
        </button>
        {showRecent && <RecentRecords ids={recent.map(record => record.id).join(",")} lang={lang} />}
      </div>}
      {rows.length > 0 && <ol className="activities">
        {rows.map(({ item, draft }) => <ActivityRow key={item.id} item={item} draft={draft} lang={lang}
          organizing={!!organizing && item.id === newestDraft} open={expanded?.day === day && expanded.id === item.id}
          project={showProjects ? projects.find(project => project.id === item.project_id)?.name : undefined}
          toggle={() => setExpanded(previous => previous?.id === item.id && previous.day === day ? undefined : { day, id: item.id })}>
          {expanded?.day === day && expanded.id === item.id && <ActivityRecords day={day} item={item} draft={draft} lang={lang}
            changed={() => { setRevision(n => n + 1); }}
            taskHistory={() => {
              if (!item.thread_id) return;
              if (item.project_id && projects.some(project => project.id === item.project_id)) {
                go({ page: "project", id: item.project_id, task: item.thread_id });
              } else {
                go({ page: "task", id: item.thread_id });
              }
            }} />}
        </ActivityRow>)}
      </ol>}
      {ready && diary !== undefined && <footer className="timeline-footer">
        <span className={diary?.failed ? "attention" : ""}>
          {cutoff && rows.length ? t.cutoff(formatTime(cutoff, lang), drafts.length > 0) : ""}
          {diary?.failed && rows.length > 0 && <span>{t.summaryFailed}</span>}
        </span>
        <button className="text-button" onClick={() => setDetailed(true)}>{t.allRecords}</button>
      </footer>}
    </div>}
  </section>;
}

function ActivityRow({ item, draft, organizing, open, project, lang, toggle, children }: {
  item: TimelineItem; draft: boolean; organizing: boolean; open: boolean; project?: string; lang: Lang; toggle: () => void; children: React.ReactNode;
}) {
  const t = words(lang);
  const title = draft && item.title_kind === "conversation" ? t.conversation : item.title;
  return <li className="activity" data-draft={draft} data-expanded={open}>
    <button className="activity-button" aria-expanded={open} onClick={toggle}>
      <span className="activity-time mono-numbers">{formatTime(item.t_start, lang)}{organizing && <i className="summarizing-indicator" role="status" aria-label={t.summarizing} title={t.summarizing} />}</span>
      <span className="activity-dot" aria-hidden />
      <span className="activity-text">
        <span className="activity-title">{title}</span>
        {(item.description || item.excerpt) && <span className="activity-description">{item.description || item.excerpt}</span>}
        <span className="activity-meta"><SourceIcons item={item} lang={lang} />{project && <span>{project}</span>}</span>
      </span>
      <CaretDownIcon className="activity-caret" size={14} aria-hidden />
    </button>
    {children}
  </li>;
}
