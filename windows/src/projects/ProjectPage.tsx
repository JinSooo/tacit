import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DotsThreeIcon } from "@phosphor-icons/react";
import { DayActivities, DayHeading } from "../ActivityList";
import { api } from "../api";
import type { Project, TaskSummary } from "../backendTypes";
import { formatReadingDate } from "../dates";
import { EmptyNote, EmptyPage, Loading, LoadFailed } from "../ui/States";
import { ToolbarItems } from "../ui/Toolbar";
import { MenuButton } from "../ui/Menu";
import type { ReactNode } from "react";
import { ProjectTask, type ProjectTaskStatus } from "./ProjectTask";
import { projectWords } from "./words";
import { formatTime, type Lang } from "../i18n";
import { groupTimelineDays } from "../localTimeline";
import type { OpenRecord } from "../ActivityRecords";
import { mergePages, withoutShown, type ExtraPages } from "./projectPaging";
import { useReaderVersion, useReadingPlace } from "../ReaderState";
import { sourceLabel } from "../SourceIcons";
import { StoryUpdates } from "./StoryUpdates";
import { useResource } from "../useResource";
import { requestErrorMessage, words } from "../words";

/** What the project page shows when its project is not in the list: still loading, backend away, or removed. */
export function ProjectMissing({ lang, ready, loaded, leave }: { lang: Lang; ready: boolean; loaded: boolean; leave: () => void }) {
  const t = words(lang);
  useEffect(() => {
    if (ready && loaded) leave();
    // Only a loaded list that really lacks the project means it is gone.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, loaded]);
  if (!ready) return <p className="timeline-message attention" role="status">{t.unavailableRefresh}</p>;
  return loaded ? null : <Loading lang={lang} />;
}

export function ProjectPage({ project, lang, collapsed, ready = true, openTask, openRecord, openTaskDetail, openEvidence, evidenceReady, menu, canManage = true }: {
  project: Project; lang: Lang; collapsed: boolean; ready?: boolean;
  openTask: (id: string, changed: () => void) => void; openRecord: OpenRecord;
  openTaskDetail: (id: string, changed: () => void) => void;
  openEvidence: (project: string, id: string) => void;
  evidenceReady: boolean; menu?: ReactNode; canManage?: boolean;
}) {
  const t = projectWords(lang), common = words(lang);
  const [expanded, setExpanded] = useReadingPlace<string | undefined>("project:expanded", undefined);
  const [rowsChanged, setRowsChanged] = useState<Record<string, { task: TaskSummary; index: number; status: ProjectTaskStatus }>>({});
  const [statusRevision, setStatusRevision] = useState(0);
  const [revision, setRevision] = useState(0);
  // Read synchronously by requests that finish later, so an answer from before a change is dropped.
  const generation = useRef(0);
  const visit = useReaderVersion();
  const activeReads = useRef<AbortController>(undefined);
  const olderPages = useRef(0);
  const loadedVisit = useRef(visit);
  const [more, setMore] = useState<ExtraPages & { visit: string }>();
  const [shownInStory, setShownInStory] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string>();
  const loadContext = useCallback(() => api.projectContext(project.id), [project.id]);
  const loadProgress = useCallback(async (signal: AbortSignal) => {
    const first = await api.timeline({ project_id: project.id });
    // Reopen the same depth, using fresh cursors. During normal polling only read the first page.
    if (loadedVisit.current !== visit) {
      const days = [];
      let cursor = first.next_cursor;
      for (let i = 0; cursor && i < olderPages.current; i++) {
        signal.throwIfAborted();
        const next = await api.timeline({ project_id: project.id }, cursor);
        days.push(...next.days);
        cursor = next.next_cursor;
      }
      signal.throwIfAborted();
      setMore({ revision, visit, days, next_cursor: cursor });
      loadedVisit.current = visit;
    }
    return first;
  }, [project.id, revision, visit]);
  // The revision is part of the key: after a change nothing read before it may stay on screen, even if re-reading fails.
  const key = project.id + ":" + revision;
  const context = useResource(key, loadContext, 30_000, ready, statusRevision);
  const { data, error } = useResource(key, loadProgress, 180_000, ready);
  const page = mergePages(data, more?.visit === visit ? more : undefined, revision);
  const days = useMemo(() => groupTimelineDays(withoutShown(page?.days ?? [], shownInStory)), [page?.days, shownInStory]);
  useEffect(() => {
    const controller = new AbortController();
    activeReads.current = controller;
    setBusy(false);
    return () => controller.abort();
  }, [visit]);

  function changed() {
    generation.current += 1;
    olderPages.current = 0;
    setMore(undefined);
    setRowsChanged({});
    setFailed(undefined);
    setRevision(generation.current);
  }

  async function loadMore() {
    if (!page?.next_cursor || busy) return;
    const started = generation.current;
    const signal = activeReads.current?.signal;
    if (!signal || signal.aborted) return;
    setFailed(undefined);
    setBusy(true);
    try {
      const next = await api.timeline({ project_id: project.id }, page.next_cursor);
      if (signal.aborted || generation.current !== started) return;
      olderPages.current += 1;
      setMore({ revision: started, visit, days: [...(more?.revision === started && more.visit === visit ? more.days : []), ...next.days], next_cursor: next.next_cursor });
    } catch (error) {
      if (!signal.aborted && generation.current === started) setFailed(requestErrorMessage(error, lang));
    } finally {
      if (!signal.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    if (context.error || !context.data) return;
    const present = new Set(context.data.map(task => task.id));
    setRowsChanged(rows => {
      const restored = Object.keys(rows).filter(id => rows[id]?.status === "active" && present.has(id));
      if (!restored.length) return rows;
      const next = { ...rows };
      for (const id of restored) delete next[id];
      return next;
    });
  }, [context.data, context.error]);

  const rows = context.error ? [] : [...(context.data ?? [])];
  for (const { task, index, status } of Object.values(rowsChanged).sort((a, b) => a.index - b.index)) {
    const current = rows.findIndex(row => row.id === task.id);
    if (status === "active" && current >= 0) continue;
    if (current >= 0) rows.splice(current, 1);
    rows.splice(index, 0, task);
  }

  async function updateStatus(task: TaskSummary, index: number, status: ProjectTaskStatus) {
    const previous = rowsChanged[task.id];
    setRowsChanged(rows => ({ ...rows, [task.id]: { task, index, status } }));
    try {
      await api.setTaskStatus(task.id, status);
      setStatusRevision(n => n + 1);
    } catch (error) {
      setRowsChanged(rows => {
        const next = { ...rows };
        if (previous) next[task.id] = previous;
        else delete next[task.id];
        return next;
      });
      throw error;
    }
  }

  if (!ready) return <Loading lang={lang} label={t.loadingProgress} />;

  const empty = context.data && !context.error && !rows.length && !error && page?.days.length === 0;
  return <section className="reading-column project-view" lang={lang} aria-label={project.name}>
    {menu && <ToolbarItems><MenuButton label={common.more} icon={<DotsThreeIcon size={20} weight="bold" aria-hidden />}>{menu}</MenuButton></ToolbarItems>}
    {collapsed && <header className="project-heading"><h1>{project.name}</h1></header>}
    {project.brief?.trim() && <p className="overview">{project.brief.trim()}</p>}
    {evidenceReady && <ProjectEvidenceLinks key={key} project={project.id} lang={lang} open={openEvidence} />}
    {empty ? <EmptyPage>{t.empty}</EmptyPage> : <>
      <section className="project-section">
        <h2>{t.inProgress}</h2>
        {context.error ? <LoadFailed lang={lang} retry={() => setStatusRevision(n => n + 1)}>{requestErrorMessage(context.error, lang)}</LoadFailed>
          : !context.data ? <Loading lang={lang} label={t.loadingTasks} />
          : !rows.length ? <EmptyNote>{t.noTasks}</EmptyNote> : null}
        {rows.map((task, index) => <ProjectTask key={task.id} task={task} status={rowsChanged[task.id]?.status} lang={lang} canManage={canManage}
          open={expanded === task.id} toggle={() => {
            setExpanded(expanded === task.id ? undefined : task.id);
            setShownInStory(new Set());
          }} update={status => updateStatus(task, index, status)}>
          <div className="project-task-story">
            <StoryUpdates id={task.id} lang={lang} version={revision} changed={changed} openRecord={openRecord} shown={setShownInStory} />
            <button type="button" className="link" onClick={() => openTaskDetail(task.id, changed)}>{t.whatAiRemembers}</button>
          </div>
        </ProjectTask>)}
        {context.data?.some(task => !rowsChanged[task.id] || rowsChanged[task.id]?.status === "active") &&
          <p className="project-context-note muted">{t.aiContext}</p>}
      </section>
      <section className="project-section">
        <h2>{t.recentProgress}</h2>
        {error ? <LoadFailed lang={lang} retry={changed}>{requestErrorMessage(error, lang)}</LoadFailed>
          : !page || !context.data && !context.error ? <Loading lang={lang} label={t.loadingProgress} /> : <>
            {page.days.length === 0 && <EmptyNote>{t.noProgress}</EmptyNote>}
            {days.map(({ date, items }) => <section key={date} className="grouped-activities">
              <DayHeading day={date} lang={lang} />
              <DayActivities scope="project" day={date} items={items} lang={lang} changed={changed} openTask={openTask} openRecord={openRecord} />
            </section>)}
            {failed && <LoadFailed lang={lang}>{failed}</LoadFailed>}
            {page.next_cursor && <button type="button" className="link project-earlier" disabled={busy} onClick={() => void loadMore()}>{t.loadEarlier}</button>}
          </>}
      </section>
    </>}
  </section>;
}

function ProjectEvidenceLinks({ project, lang, open }: {
  project: string; lang: Lang; open: (project: string, id: string) => void;
}) {
  const load = useCallback(() => api.projectEvidence(project), [project]);
  const { data, error } = useResource(project, load, 30_000);
  if (error || !data?.length) return null;
  return <section className="project-section">
    <h2>{projectWords(lang).pendingEvidence}</h2>
    {data.map(record => <div className="project-evidence-link" key={record.id}>
      <button type="button" className="link" onClick={() => open(project, record.id)}>
        {formatReadingDate(new Date(record.t_start), lang)} {formatTime(record.t_start, lang)}{lang === "zh" ? "，" : ", "}{sourceLabel(record, lang)}
      </button>
    </div>)}
  </section>;
}
