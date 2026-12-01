import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CaretDownIcon } from "@phosphor-icons/react";
import { DayActivities, DayHeading } from "./ActivityList";
import { api } from "./api";
import type { Project } from "./backendTypes";
import { formatReadingDate } from "./dates";
import { DelayedMessage } from "./DelayedMessage";
import { formatTime, type Lang } from "./i18n";
import type { OpenRecord } from "./ActivityRecords";
import { mergePages, withoutShown, type ExtraPages } from "./projectPaging";
import { sourceLabel } from "./SourceIcons";
import { StoryUpdates } from "./StoryUpdates";
import { useResource } from "./useResource";
import { words } from "./words";

/** What the project page shows when its project is not in the list: still loading, backend away, or removed. */
export function ProjectMissing({ lang, ready, loaded, leave }: { lang: Lang; ready: boolean; loaded: boolean; leave: () => void }) {
  const t = words(lang);
  useEffect(() => {
    if (ready && loaded) leave();
    // Only a loaded list that really lacks the project means it is gone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, loaded]);
  if (!ready) return <p className="timeline-message attention" role="status">{t.unavailableRefresh}</p>;
  return loaded ? null : <DelayedMessage text={t.loadTimeline} />;
}

export function ProjectPage({ project, lang, collapsed, openTask, openRecord, openTaskDetail, openEvidence, evidenceReady }: {
  project: Project; lang: Lang; collapsed: boolean;
  openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord;
  openTaskDetail: (id: string, changed: () => void) => void;
  openEvidence: (project: string, id: string) => void;
  evidenceReady: boolean;
}) {
  const t = words(lang);
  const [expanded, setExpanded] = useState<string>();
  const [revision, setRevision] = useState(0);
  // Read synchronously by requests that finish later, so an answer from before a change is dropped.
  const generation = useRef(0);
  const mounted = useRef(true);
  const [more, setMore] = useState<ExtraPages>();
  const [shownInStory, setShownInStory] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const loadContext = useCallback(() => api.projectContext(project.id), [project.id]);
  const loadProgress = useCallback(() => api.timeline({ project_id: project.id }), [project.id]);
  // The revision is part of the key: after a change nothing read before it may stay on screen, even if re-reading fails.
  const key = project.id + ":" + revision;
  const context = useResource(key, loadContext, 30_000);
  const { data, error } = useResource(key, loadProgress, 180_000);
  const page = mergePages(data, more, revision);
  const days = useMemo(() => withoutShown(page?.days ?? [], shownInStory), [page?.days, shownInStory]);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  function changed() {
    generation.current += 1;
    setMore(undefined);
    setFailed(false);
    setRevision(generation.current);
  }

  async function loadMore() {
    if (!page?.next_cursor || busy) return;
    const started = generation.current;
    setFailed(false);
    setBusy(true);
    try {
      const next = await api.timeline({ project_id: project.id }, page.next_cursor);
      if (!mounted.current || generation.current !== started) return;
      setMore({ revision: started, days: [...(more?.revision === started ? more.days : []), ...next.days], next_cursor: next.next_cursor });
    } catch {
      if (mounted.current && generation.current === started) setFailed(true);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return <section className="reading-column project-view" lang={lang} aria-label={project.name}>
    {collapsed && <header className="project-heading"><h1>{project.name}</h1></header>}
    {project.brief?.trim() && <p className="overview">{project.brief}</p>}
    {evidenceReady && <ProjectEvidenceLinks key={key} project={project.id} lang={lang} open={openEvidence} />}
    <section className="project-section">
      <h2>{t.inProgress}</h2>
      {Boolean(context.error) && <p role="alert" className="attention">{t.couldNotFinish}</p>}
      {!context.error && !context.data && <DelayedMessage text={t.loadTimeline} />}
      {context.data?.length === 0 && <p className="muted">{t.noTasks}</p>}
      {context.data?.map(task => {
        const open = expanded === task.id;
        return <div className="project-task" key={task.id}>
          <button className="project-task-button" aria-expanded={open} onClick={() => {
            setExpanded(open ? undefined : task.id);
            setShownInStory(new Set());
          }}>
            <span className="project-task-summary">
              <strong>{task.title}</strong>
              {task.brief && <span>{task.brief}</span>}
              {!!task.open?.length && <span className="project-open-questions">{task.open.slice(0, 2).map((question, index) =>
                <span key={index}>{question}</span>)}</span>}
            </span>
            <CaretDownIcon className="record-caret" size={14} aria-hidden />
          </button>
          {open && <div className="project-task-story">
            <StoryUpdates id={task.id} lang={lang} version={revision} changed={changed} openRecord={openRecord} shown={setShownInStory} />
            <button className="text-button" onClick={() => openTaskDetail(task.id, changed)}>{t.whatAiRemembers}</button>
          </div>}
        </div>;
      })}
      {!!context.data?.length && <p className="project-context-note muted">{t.aiProjectContext}</p>}
    </section>
    <section className="project-section">
      <h2>{t.recentProgress}</h2>
      {!error && !page && <DelayedMessage text={t.loadTimeline} />}
      {page?.days.length === 0 && <p className="muted">{t.noProjectProgress}</p>}
      {days.map(({ date, items }) => <section key={date} className="grouped-activities">
                <DayHeading day={date} lang={lang} showWeekday={lang === "zh"} />
        <DayActivities day={date} items={items} lang={lang} changed={changed} openTask={openTask} openRecord={openRecord} />
      </section>)}
      {(Boolean(error) || failed) && <p role="alert" className="attention">{t.couldNotFinish}</p>}
      {page?.next_cursor && <button className="text-button" disabled={busy} onClick={() => void loadMore()}>{t.loadEarlier}</button>}
    </section>
  </section>;
}

function ProjectEvidenceLinks({ project, lang, open }: {
  project: string; lang: Lang; open: (project: string, id: string) => void;
}) {
  const load = useCallback(() => api.projectEvidence(project), [project]);
  const { data, error } = useResource(project, load, 30_000);
  if (error || !data?.length) return null;
  return <section className="project-section">
    <h2>{words(lang).pendingProjectEvidence}</h2>
    {data.map(record => <div key={record.id}>
      <button className="text-button" onClick={() => open(project, record.id)}>
        {formatReadingDate(new Date(record.t_start), lang)} {formatTime(record.t_start, lang)} · {sourceLabel(record, lang)}
      </button>
    </div>)}
  </section>;
}
