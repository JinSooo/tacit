import { useCallback, useEffect, useState } from "react";
import { CaretDownIcon } from "@phosphor-icons/react";
import { ActivityRecords } from "./ActivityRecords";
import { api } from "./api";
import type { Project, StatusSnapshot, TimelineItem } from "./backendTypes";
import { formatTime, type Lang } from "./i18n";
import type { Route } from "./Sidebar";
import { DayNavigation } from "./DayNavigation";
import { useResource } from "./useResource";
import { SourceIcons } from "./SourceIcons";
import { words } from "./words";

interface Props {
  day: string; today: string; setDay: (day: string) => void;
  detailed: boolean; setDetailed: (detailed: boolean) => void;
  lang: Lang; projects: Project[]; snapshot?: StatusSnapshot; go: (route: Route) => void; statusError: boolean;
}

export function Timeline({ day, today, setDay, detailed, setDetailed, lang, projects, snapshot, go }: Props) {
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
  const showProjects = new Set(rows.flatMap(({ item }) => item.project_id ? [item.project_id] : [])).size > 1;

  useEffect(() => {
    if (ready && day === today) void api.catchUpToday().catch(() => {});
  }, [ready, day, today]);

  return <section className="reading-column timeline">
    <DayNavigation day={day} today={today} setDay={setDay} detailed={detailed} setDetailed={setDetailed} lang={lang} ready={ready} />
    {diary?.detail?.summary && <p className="overview">{diary.detail.summary}</p>}
    {Boolean(error) && <p className="timeline-message attention" role="alert">{t.couldNotFinish}</p>}
    {ready && !error && diary === undefined && <DelayedMessage text={t.loadTimeline} />}
    {ready && !error && diary !== undefined && !rows.length && !diary?.detail?.summary &&
      <p className="timeline-message">{diary?.failed ? t.summaryFailed : diary?.detail ? t.noTimeline : t.empty}</p>}
    {!detailed && <div key={day} className="timeline-content">
      {rows.length > 0 && <ol className="activities">
        {rows.map(({ item, draft }) => <ActivityRow key={item.id} item={item} draft={draft} lang={lang}
          open={expanded?.day === day && expanded.id === item.id}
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

export function DelayedMessage({ text }: { text: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(true), 350);
    return () => window.clearTimeout(timer);
  }, []);
  return shown ? <p className="timeline-message" role="status">{text}</p> : null;
}

function ActivityRow({ item, draft, open, project, lang, toggle, children }: {
  item: TimelineItem; draft: boolean; open: boolean; project?: string; lang: Lang; toggle: () => void; children: React.ReactNode;
}) {
  const t = words(lang);
  const title = draft && item.title_kind === "conversation" ? t.conversation : item.title;
  return <li className="activity" data-draft={draft} data-expanded={open}>
    <button className="activity-button" aria-expanded={open} onClick={toggle}>
      <span className="activity-time mono-numbers">{formatTime(item.t_start, lang)}</span>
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
