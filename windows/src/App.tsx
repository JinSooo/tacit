import { useEffect, useState } from "react";
import { api, native } from "./api";
import type { Project, StatusSnapshot, TimelineFocus } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { detectLang } from "./i18n";
import { ProjectMissing, ProjectPage } from "./ProjectPage";
import { SearchPage } from "./SearchPage";
import { SettingsPage } from "./SettingsPage";
import { Sidebar, usePreference, type Route } from "./Sidebar";
import { TaskPage } from "./TaskPage";
import { Timeline } from "./Timeline";
import { toDayKey } from "./dates";
import { useResource } from "./useResource";
import type { LanguagePreference } from "./settingsTypes";
import { words } from "./words";

const mockScenario = !native ? new URLSearchParams(location.search).get("mock") : null;

export default function App() {
  const [snapshot, setSnapshot] = useState<StatusSnapshot>();
  const status = useResource("status", api.status, 5_000);
  const [route, go] = useState<Route>({ page: mockScenario?.startsWith("settings") ? "settings" : "timeline" });
  const [day, setDay] = useState(toDayKey);
  const [focus, setFocus] = useState<TimelineFocus>();
  const [searchQuery, setSearchQuery] = useState("");
  const [taskOrigin, setTaskOrigin] = useState<Route>({ page: "timeline" });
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
  const projectList = useResource(`projects:${remoteGen}:${projectRevision}`, api.projects, 15_000, hubReady).data;
  const projects = projectList ?? [];
  const visibleProjects = projects.filter(project => !removed.has(project.id));
  const project = route.page === "project" ? visibleProjects.find(project => project.id === route.id) : undefined;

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

  function openTask(id: string, returnFocus?: TimelineFocus) {
    setTaskOrigin(route);
    if (returnFocus) setFocus(returnFocus);
    go({ page: "task", id });
  }

  function confirmRemove(project: Project) {
    setRemoveError(false);
    setProjectToRemove(project);
  }

  return <div className="shell">
    <Sidebar route={route} go={go} projects={visibleProjects} lang={lang} snapshot={snapshot}
      collapsed={collapsed} toggle={() => setCollapsed(!collapsed)} remove={confirmRemove}
      pause={() => {
        setError(false);
        void api.setRecordingPause(snapshot?.paused ? "resume" : "hour").then(setSnapshot).catch(() => setError(true));
      }} />
    <main className="workspace" key={route.page} aria-label={route.page === "search" ? t.search : undefined}>
      {error && <div className="workspace-error attention" role="alert">{t.couldNotFinish}</div>}
      {route.page === "timeline" && <Timeline day={day} today={today} setDay={next => { setFocus(undefined); setDay(next); }} focus={focus} detailed={detailed} setDetailed={next => { setFocus(undefined); setDetailed(next); }}
        lang={lang} projects={visibleProjects} snapshot={snapshot} go={go} openTask={openTask} onProjectChange={() => setProjectRevision(n => n + 1)} statusError={Boolean(status.error)} />}
      {route.page === "search" && <SearchPage lang={lang} projects={visibleProjects} ready={hubReady}
        query={searchQuery} setQuery={setSearchQuery} open={openLocation} openTask={openTask} />}
      {route.page === "settings" && <SettingsPage snapshot={snapshot} lang={lang} local={local.data} preference={preference}
        setPreference={async next => { await api.setLanguage(next); setLanguage(next); }} update={setSnapshot}
        openAuditTarget={async (kind, id) => {
          if (kind === "task") openTask(id);
          else if (kind === "project") go({ page: "project", id });
          else {
            const location = await api.timelineLocation(id);
            openLocation({ day: location.date, record: id, segment: location.segment_id ?? undefined });
          }
        }}
        initialPanel={mockScenario === "settings-split" || mockScenario === "settings-invalid-key" ? "models"
          : mockScenario === "settings-offline" ? "background" : undefined} />}
      {route.page === "project" && (project ? <ProjectPage key={project.id} project={project} lang={lang}
        collapsed={collapsed} remove={confirmRemove} openTask={openTask} />
        : <ProjectMissing lang={lang} ready={hubReady} loaded={projectList !== undefined} leave={() => go({ page: "timeline" })} />)}
      {route.page === "task" && <TaskPage key={route.id} id={route.id} lang={lang} back={() => go(taskOrigin)} />}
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
