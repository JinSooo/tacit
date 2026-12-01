import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { CaretLeftIcon } from "@phosphor-icons/react";
import { api, native } from "./api";
import type { Project, StatusSnapshot, TimelineFocus } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { detectLang } from "./i18n";
import { ProjectMissing, ProjectPage } from "./ProjectPage";
import { SearchPage } from "./SearchPage";
import { SettingsPage } from "./SettingsPage";
import { Sidebar, usePreference, type Route } from "./Sidebar";
import { TaskDetailPage, TaskStory } from "./TaskPage";
import { RecordInspector } from "./RecordInspector";
import "./detail-navigation.css";
import { Timeline } from "./Timeline";
import { toDayKey } from "./dates";
import { useResource } from "./useResource";
import type { LanguagePreference } from "./settingsTypes";
import { words } from "./words";

const mockScenario = !native ? new URLSearchParams(location.search).get("mock") : null;

type DetailEntry = {
  kind: "record" | "story" | "taskDetail";
  id: string;
  changed: () => void;
  key: number;
  trigger?: HTMLElement;
  evidence?: { project: string; hubGeneration: number };
};

export default function App() {
  const [snapshot, setSnapshot] = useState<StatusSnapshot>();
  const status = useResource("status", api.status, 5_000);
  const [route, setRoute] = useState<Route>({ page: mockScenario?.startsWith("settings") ? "settings" : "timeline" });
  const [day, setDay] = useState(toDayKey);
  const [focus, setFocus] = useState<TimelineFocus>();
  const [searchQuery, setSearchQuery] = useState("");
  const [navigation, setNavigation] = useState<{ entries: DetailEntry[]; restoreFocus?: HTMLElement }>({ entries: [] });
  const detailKey = useRef(0);
  const { entries, restoreFocus } = navigation;

  const [today, setToday] = useState(toDayKey);
  const [collapsed, setCollapsed] = usePreference("tacit.sidebarCollapsed", false);
  const [storedDetailed, setStoredDetailed] = usePreference("tacit.detailedTimeline", false);
  const [initialDetailed, setInitialDetailed] = useState(mockScenario === "detailed" || mockScenario === "detailed-multiple-devices");
  const detailed = initialDetailed || storedDetailed;
  function setDetailed(next: boolean) {
    setInitialDetailed(false);
    setStoredDetailed(next);
  }
  const [projectRevision, setProjectRevision] = useState(0);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [projectToRemove, setProjectToRemove] = useState<Project>();
  const [isRemoving, setIsRemoving] = useState(false);
  const [error, setError] = useState(false);
  const [removeError, setRemoveError] = useState(false);
  const local = useResource("local-settings", api.localSettings);
  const [language, setLanguage] = useState<LanguagePreference>();
  const preference = language ?? local.data?.language ?? "auto";
  const lang = preference === "auto" ? detectLang(snapshot?.lang) : preference;
  const t = words(lang);
  const hubReady = snapshot?.hub.state === "running";
  const remoteGen = snapshot?.remote?.generation ?? 0;
  const evidenceReady = hubReady && (snapshot?.remote?.mode !== "remote" ||
    (!!snapshot.remote.channel && snapshot.remote.channel.kind !== "offline" && !snapshot.remote.frozen && snapshot.remote.role !== "collect"));
  const projectList = useResource(`projects:${remoteGen}:${projectRevision}`, api.projects, 15_000, hubReady).data;
  const projects = projectList ?? [];
  const visibleProjects = projects.filter(project => !removed.has(project.id));
  const project = route.page === "project" ? visibleProjects.find(project => project.id === route.id) : undefined;

  useLayoutEffect(() => {
    if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
  }, [restoreFocus]);

  useEffect(() => {
    if (!native || !hubReady || !local.data) return;
    let active = true;
    let retry: number | undefined;
    function apply() {
      void api.saveGeneral({ language: lang }).catch(() => {
        if (active) retry = window.setTimeout(apply, 5_000);
      });
    }
    apply();
    return () => {
      active = false;
      window.clearTimeout(retry);
    };
  }, [lang, hubReady, local.data]);

  useEffect(() => {
    document.documentElement.lang = lang === "zh" ? "zh-CN" : (navigator.language.startsWith("en") ? navigator.language : "en");
    document.documentElement.classList.toggle("native", native);
  }, [lang]);

  useEffect(() => {
    if (status.data) setSnapshot(status.data);
  }, [status.data]);

  useEffect(() => {
    let active = true;
    const stop = api.onStatus(value => { if (active) setSnapshot(value); });
    return () => {
      active = false;
      void stop.then(unlisten => unlisten()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && !event.altKey && event.code === "KeyS" && !event.repeat) {
        event.preventDefault();
        setCollapsed(!collapsed);
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [collapsed, setCollapsed]);

  useEffect(() => {
    const id = window.setInterval(() => {
      const next = toDayKey();
      if (next !== today) {
        setToday(next);
        setDay(previous => previous === today ? next : previous);
      }
    }, 5_000);
    return () => window.clearInterval(id);
  }, [today]);

  async function removeProject() {
    if (!projectToRemove || isRemoving) return;
    const id = projectToRemove.id;
    setIsRemoving(true);
    setRemoveError(false);
    try {
      await api.removeProject(id);
      setRemoved(previous => new Set([...previous, id]));
      if (route.page === "project" && route.id === id) go({ page: "timeline" });
      setProjectToRemove(undefined);
    } catch {
      setRemoveError(true);
    } finally {
      setIsRemoving(false);
    }
  }

  function openLocation(location: TimelineFocus) {
    setDay(location.day);
    setFocus(location);
    setDetailed(Boolean(location.record));
    go({ page: "timeline" });
  }

  function go(next: Route) {
    setNavigation({ entries: [] });
    setRoute(next);
  }

  function openDetail(kind: DetailEntry["kind"], id: string, changed: () => void, evidence?: DetailEntry["evidence"]) {
    const trigger = document.activeElement;
    const entry = { kind, id, changed, key: ++detailKey.current, trigger: trigger instanceof HTMLElement ? trigger : undefined, evidence };
    setNavigation(previous => ({ entries: [...previous.entries, entry] }));
  }

  function closeDetail(entry: DetailEntry) {
    setNavigation(previous => previous.entries.at(-1) === entry
      ? { entries: previous.entries.slice(0, -1), restoreFocus: entry.trigger }
      : previous);
  }

  const openRecord = (id: string, changed: () => void) => openDetail("record", id, changed);
  const openEvidence = (project: string, id: string) =>
    openDetail("record", id, () => {}, { project, hubGeneration: remoteGen });
  const openTask = (id: string, changed: () => void) => openDetail("story", id, changed);
  const openTaskDetail = (id: string, changed: () => void) => openDetail("taskDetail", id, changed);

  function confirmRemove(project: Project) {
    setRemoveError(false);
    setProjectToRemove(project);
  }

  const currentDetail = entries.at(-1);
  return <div className="shell">
    <Sidebar route={route} go={go} projects={visibleProjects} lang={lang} snapshot={snapshot}
      backButton={currentDetail && <button key={currentDetail.key} type="button" className="icon-button"
        autoFocus aria-label={t.back} title={t.back} onClick={() => closeDetail(currentDetail)}>
        <CaretLeftIcon size={18} aria-hidden />
      </button>} collapsed={collapsed} toggle={() => setCollapsed(!collapsed)} remove={confirmRemove}
      pause={action => {
        setError(false);
        void api.setRecordingPause(action).then(setSnapshot).catch(() => setError(true));
      }} />
    <main className="workspace reader-workspace" key={route.page} aria-label={!entries.length && route.page === "search" ? t.search : undefined}>
      <div className="reader-layer" inert={entries.length > 0}>
        {error && <div className="workspace-error attention" role="alert">{t.couldNotFinish}</div>}
        {route.page === "timeline" && <Timeline day={day} today={today} setDay={next => { setFocus(undefined); setDay(next); }} focus={focus} detailed={detailed} setDetailed={next => { setFocus(undefined); setDetailed(next); }}
          lang={lang} projects={visibleProjects} snapshot={snapshot} go={go} openTask={openTask} openRecord={openRecord} onProjectChange={() => setProjectRevision(n => n + 1)} statusError={Boolean(status.error)} />}
        {route.page === "search" && <SearchPage lang={lang} projects={visibleProjects} ready={hubReady}
          query={searchQuery} setQuery={setSearchQuery} open={openLocation} openTask={openTask} openRecord={openRecord} />}
        {route.page === "settings" && <SettingsPage snapshot={snapshot} lang={lang} local={local.data} preference={preference}
          onViewerCacheCleared={() => {
            setFocus(undefined);
            setNavigation({ entries: [] });
            setProjectRevision(n => n + 1);
          }}
          setPreference={async next => { await api.setLanguage(next); setLanguage(next); }} update={setSnapshot}
          openAuditTarget={async (kind, id) => {
            if (kind === "task") openTask(id, () => {});
            else if (kind === "project") go({ page: "project", id });
            else {
              const location = await api.timelineLocation(id);
              openLocation({ day: location.date, record: id, segment: location.segment_id ?? undefined });
            }
          }}
          initialPanel={route.panel ?? (mockScenario === "settings-split" || mockScenario === "settings-invalid-key" ? "models"
            : mockScenario === "settings-offline" ? "background" : undefined)} />}
        {route.page === "project" && (project ? <ProjectPage key={`${remoteGen}:${project.id}`} project={project} lang={lang}
          collapsed={collapsed} openTask={openTask} openRecord={openRecord} openTaskDetail={openTaskDetail}
          openEvidence={openEvidence} evidenceReady={evidenceReady} />
          : <ProjectMissing lang={lang} ready={hubReady} loaded={projectList !== undefined} leave={() => go({ page: "timeline" })} />)}
      </div>
      {entries.map(entry => <div className="reader-layer" key={entry.key} inert={entry !== entries.at(-1)}>
        <section className={`reading-column ${entry.kind === "record" ? "record-page" : entry.kind === "story" ? "task-page" : "task-detail-page"}`} lang={lang}>
          {entry.kind === "record" && <RecordInspector id={entry.id} lang={lang}
            key={entry.evidence ? String(evidenceReady && entry.evidence.hubGeneration === remoteGen) : undefined}
            pendingProject={entry.evidence?.project}
            evidenceReady={evidenceReady && entry.evidence?.hubGeneration === remoteGen} deleted={() => {
            entry.changed();
            closeDetail(entry);
          }} />}
          {entry.kind === "story" && <TaskStory id={entry.id} lang={lang} changed={entry.changed} openRecord={openRecord} openTaskDetail={openTaskDetail} />}
          {entry.kind === "taskDetail" && <TaskDetailPage id={entry.id} lang={lang} changed={entry.changed} openRecord={openRecord}
            projects={visibleProjects} openProject={id => go({ page: "project", id })} />}
        </section>
      </div>)}
    </main>
    {projectToRemove && <ConfirmDialog title={t.removeProject} close={() => { if (!isRemoving) setProjectToRemove(undefined); }}>
      <p><strong>{projectToRemove.name}</strong></p>
      <p>{t.removeExplanation}</p>
      {removeError && <p role="alert" className="attention">{t.couldNotFinish}</p>}
      <div className="dialog-actions">
        <button className="text-button neutral" autoFocus disabled={isRemoving} onClick={() => setProjectToRemove(undefined)}>{t.cancel}</button>
        <button className="text-button attention" disabled={isRemoving} onClick={() => void removeProject()}>{t.removeProject}</button>
      </div>
    </ConfirmDialog>}
  </div>;
}
