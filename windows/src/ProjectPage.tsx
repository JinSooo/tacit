import { useCallback, useState, type ReactNode } from "react";
import { CaretDownIcon, DotsThreeIcon } from "@phosphor-icons/react";
import { DayActivities, DayHeading } from "./ActivityList";
import { api } from "./api";
import type { Project, TimelinePage } from "./backendTypes";
import { DelayedMessage } from "./DelayedMessage";
import type { Lang } from "./i18n";
import { StoryUpdates } from "./StoryUpdates";
import { useResource } from "./useResource";
import { words } from "./words";

export function ProjectPage({ project, lang, collapsed, remove, openTask, taskDetails }: {
  project: Project; lang: Lang; collapsed: boolean; remove: (project: Project) => void;
  openTask: (id: string) => void;
  taskDetails?: (id: string, changed: () => void) => ReactNode;
}) {
  const t = words(lang);
  const [expanded, setExpanded] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [additional, setAdditional] = useState<TimelinePage>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const loadContext = useCallback(() => api.projectContext(project.id), [project.id]);
  const loadProgress = useCallback(() => api.timeline({ project_id: project.id }), [project.id]);
  const key = project.id + ":" + revision;
  const context = useResource(key, loadContext, 180_000);
  const { data, error } = useResource(key, loadProgress, additional ? 0 : 180_000);
  const page = additional ?? data;

  function changed() {
    setAdditional(undefined);
    setRevision(n => n + 1);
  }

  async function loadMore() {
    if (!page?.next_cursor || busy) return;
    setFailed(false);
    setBusy(true);
    try {
      const next = await api.timeline({ project_id: project.id }, page.next_cursor);
      setAdditional({ days: [...page.days, ...next.days], next_cursor: next.next_cursor });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <section className="reading-column project-view" aria-label={project.name}>
    <header className="project-heading">
      <div>
        {collapsed && <h1>{project.name}</h1>}
        {project.brief?.trim() && <p className="overview">{project.brief}</p>}
      </div>
      <details className="project-menu">
        <summary className="icon-button" aria-label={t.more}><DotsThreeIcon size={20} aria-hidden /></summary>
        <div className="context-menu"><button className="nav-row attention" onClick={event => {
          event.currentTarget.closest("details")?.removeAttribute("open");
          remove(project);
        }}>{t.removeProject}</button></div>
      </details>
    </header>
    <section className="project-section">
      <h2>{t.inProgress}</h2>
      {Boolean(context.error) && <p role="alert" className="attention">{t.couldNotFinish}</p>}
      {!context.error && !context.data && <DelayedMessage text={t.loadTimeline} />}
      {context.data?.length === 0 && <p className="muted">{t.noTasks}</p>}
      {context.data?.map(task => {
        const open = expanded === task.id;
        return <div className="project-task" key={task.id}>
          <button className="project-task-button" aria-expanded={open} onClick={() => setExpanded(open ? undefined : task.id)}>
            <span className="project-task-summary">
              <strong>{task.title}</strong>
              {task.brief && <span>{task.brief}</span>}
              {!!task.open?.length && <span className="project-open-questions">{task.open.slice(0, 2).map((question, index) =>
                <span key={index}>{question}</span>)}</span>}
            </span>
            <CaretDownIcon className="record-caret" size={14} aria-hidden />
          </button>
          {open && <div className="project-task-story">
            <StoryUpdates id={task.id} lang={lang} version={revision} changed={changed} />
            {taskDetails?.(task.id, changed)}
          </div>}
        </div>;
      })}
      {!!context.data?.length && <p className="project-context-note muted">{t.aiProjectContext}</p>}
    </section>
    <section className="project-section">
      <h2>{t.recentProgress}</h2>
      {!error && !page && <DelayedMessage text={t.loadTimeline} />}
      {page?.days.length === 0 && <p className="muted">{t.noProjectProgress}</p>}
      {page?.days.map(({ date, items }) => <section key={date} className="grouped-activities">
        <DayHeading day={date} lang={lang} />
        <DayActivities day={date} items={items} lang={lang} changed={changed} openTask={openTask} />
      </section>)}
      {(Boolean(error) || failed) && <p role="alert" className="attention">{t.couldNotFinish}</p>}
      {page?.next_cursor && <button className="text-button" disabled={busy} onClick={() => void loadMore()}>{t.loadEarlier}</button>}
    </section>
  </section>;
}
