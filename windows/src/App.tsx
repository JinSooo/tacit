import { Activity, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CaretLeftIcon } from "@phosphor-icons/react";
import { api, native } from "./api";
import type { Project, StatusSnapshot, TimelineFocus } from "./backendTypes";
import { ConfirmDialog } from "./ConfirmDialog";
import { detectLang } from "./i18n";
import { ProjectMissing, ProjectPage } from "./ProjectPage";
import { SearchPage } from "./SearchPage";
import { rememberSettingsPanel, settingsPanel, type Panel } from "./SettingsLayout";
import { ReaderState } from "./ReaderState";
import { RestoreBackupDialog } from "./SettingsIncrementalBackup";
import { SettingsPage } from "./SettingsPage";
import { Sidebar, usePreference, type Route } from "./Sidebar";
import { TaskDetailPage, TaskStory } from "./TaskPage";
import { RecordInspector } from "./RecordInspector";
import type { QuoteMarkLink } from "./quoteMarks";
import { RecordLiveAccess } from "./RecordLiveActions";
import "./detail-navigation.css";
import { Timeline } from "./Timeline";
import { toDayKey } from "./dates";
import { recordTimelineFocus } from "./localTimeline";
import { useResource } from "./useResource";
import type { LanguagePreference } from "./settingsTypes";
import { words } from "./words";

const parameters = new URLSearchParams(location.search);
const mockScenario = !native ? parameters.get("mock") : null;
const directSettings = parameters.has("settings") || mockScenario?.startsWith("settings");
const directPanel = parameters.get("settings") || (mockScenario === "settings-split" || mockScenario === "settings-invalid-key" ? "models"
  : mockScenario === "settings-offline" ? "background" : undefined);

type DetailEntry = {
  kind: "record" | "story" | "taskDetail";
  id: string;
  changed: () => void;
  key: number;
  trigger?: HTMLElement;
  evidence?: { project: string; hubGeneration: number };
  marked?: QuoteMarkLink;
};

export default function App() {
  const [snapshot, setSnapshot] = useState<StatusSnapshot>();
  const [initialHistoryChosen, setInitialHistoryChosen] = useState(false);
  const status = useResource("status", api.status, 5_000);
  const [route, setRoute] = useState<Route>({ page: "timeline" });
  const [settings, setSettings] = useState<{ panel: Panel; readerDepth: number } | undefined>(
    () => directSettings ? { panel: settingsPanel(directPanel), readerDepth: 0 } : undefined,
  );
  const [readerRevision, setReaderRevision] = useState(0);
  const [readerEpoch, setReaderEpoch] = useState(0);
  const activeReaderEpoch = useRef(0);
  const bindingGeneration = useRef<number>(undefined);
  const projectionGeneration = useRef(0);
  const workspace = useRef<HTMLElement>(null);
  const settingsLayer = useRef<HTMLDivElement>(null);
  const settingsOrigin = useRef<{ trigger?: HTMLElement; scrolls: Map<string, number> }>(undefined);
  const returningProject = useRef<Project>(undefined);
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
  const projectResource = useResource(`projects:${remoteGen}:${readerEpoch}:${projectRevision}:${readerRevision}`, api.projects, 15_000, hubReady && !settings);
  const projectList = projectResource.data;
  const evidenceReady = hubReady && (snapshot?.remote?.mode !== "remote" ||
    (!!snapshot.remote.channel && snapshot.remote.channel.kind !== "offline" && !snapshot.remote.frozen && snapshot.remote.role !== "collect"));
  const admin = snapshot?.remote?.mode !== "remote" || snapshot.remote.role === "admin";
  const recordAccess = {
    generation: remoteGen,
    revision: readerRevision,
    quote: evidenceReady && !snapshot?.remote?.binding_error,
    audit: evidenceReady && !snapshot?.remote?.binding_error && admin,
    mark: evidenceReady && !snapshot?.remote?.binding_error && admin,
  };
  const projects = projectList ?? [];
  const visibleProjects = projects.filter(project => !removed.has(project.id));
  const projectId = route.page === "project" ? route.id : undefined;
  const project = visibleProjects.find(project => project.id === projectId);
  const waitingProject = !projectList && !projectResource.error && hubReady && returningProject.current?.id === projectId ? returningProject.current : undefined;
  const pageProject = project ?? waitingProject;
  const settingsOpen = Boolean(settings);
  const readerDepth = settings?.readerDepth ?? entries.length;
  const readerEntries = entries.slice(0, readerDepth);
  const settingsEntries = entries.slice(readerDepth);
  const currentDetail = (settings ? settingsEntries : readerEntries).at(-1);

  const resetReader = useCallback(() => {
    // A new scope forgets IDs and navigation, as well as the content read with those IDs.
    setReaderEpoch(++activeReaderEpoch.current);
    settingsOrigin.current = undefined;
    returningProject.current = undefined;
    const nextDay = toDayKey();
    setToday(nextDay);
    setDay(nextDay);
    setRoute({ page: "timeline" });
    setFocus(undefined);
    setSearchQuery("");
    setNavigation({ entries: [] });
    setSettings(previous => previous && { ...previous, readerDepth: 0 });
    setRemoved(new Set());
    setProjectToRemove(undefined);
    setIsRemoving(false);
    setRemoveError(false);
  }, []);

  const applySnapshot = useCallback((value: StatusSnapshot) => {
    const next = value.remote?.generation ?? 0;
    const previous = bindingGeneration.current;
    // Polls and command replies can complete after a newer status event.
    if (previous !== undefined && next < previous) return;
    if (previous !== undefined && next !== previous) resetReader();
    const projection = value.remote?.projection_generation ?? 0;
    if (next === previous && projection > projectionGeneration.current) setReaderRevision(revision => revision + 1);
    if (next !== previous || projection > projectionGeneration.current) projectionGeneration.current = projection;
    bindingGeneration.current = next;
    setSnapshot(value);
  }, [resetReader]);

  useEffect(() => {
    if (projectList) returningProject.current = undefined;
  }, [projectList]);

  useLayoutEffect(() => {
    if (!settingsOpen) return;
    const navigation = document.querySelector<HTMLElement>(".settings-groups [aria-current], .settings-picker");
    navigation?.focus({ preventScroll: true });
  }, [settingsOpen]);

  useLayoutEffect(() => {
    const root = workspace.current;
    if (settingsOpen || !root || !settingsOrigin.current) return;
    const { trigger, scrolls } = settingsOrigin.current;
    settingsOrigin.current = undefined;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    else document.querySelector<HTMLElement>(".settings-entry")?.focus({ preventScroll: true });
    const observers: ResizeObserver[] = [];
    for (const layer of root.querySelectorAll<HTMLElement>("[data-reader-layer]")) {
      const top = scrolls.get(layer.dataset.readerLayer!);
      if (!top) continue;
      const restore = () => { layer.scrollTop = top; };
      restore();
      if (layer.scrollTop >= top) continue;
      const observer = new ResizeObserver(() => {
        restore();
        if (layer.scrollTop >= top) observer.disconnect();
      });
      for (const child of layer.children) observer.observe(child);
      observers.push(observer);
    }
    if (!observers.length) return;
    const stop = () => observers.forEach(observer => observer.disconnect());
    window.addEventListener("pointerdown", stop, { once: true });
    window.addEventListener("wheel", stop, { once: true });
    window.addEventListener("keydown", stop, { once: true });
    return () => {
      stop();
      window.removeEventListener("pointerdown", stop);
      window.removeEventListener("wheel", stop);
      window.removeEventListener("keydown", stop);
    };
  }, [readerRevision, route, settingsOpen]);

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
    if (status.data) applySnapshot(status.data);
  }, [status.data, applySnapshot]);

  useEffect(() => {
    let active = true;
    const stop = api.onStatus(value => { if (active) applySnapshot(value); });
    return () => {
      active = false;
      void stop.then(unlisten => unlisten()).catch(() => {});
    };
  }, [applySnapshot]);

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
    const epoch = activeReaderEpoch.current;
    setIsRemoving(true);
    setRemoveError(false);
    try {
      await api.removeProject(id);
      if (epoch !== activeReaderEpoch.current) return;
      setRemoved(previous => new Set([...previous, id]));
      if (route.page === "project" && route.id === id) go({ page: "timeline" });
      setProjectToRemove(undefined);
    } catch {
      if (epoch === activeReaderEpoch.current) setRemoveError(true);
    } finally {
      if (epoch === activeReaderEpoch.current) setIsRemoving(false);
    }
  }

  function openLocation(location: TimelineFocus) {
    setDay(location.day);
    setFocus(location);
    setDetailed(Boolean(location.record));
    go({ page: "timeline" });
  }

  function go(next: Route) {
    if (next.page === "settings") {
      const panel = next.panel ?? settingsPanel();
      if (settings) {
        selectSettings(panel);
        return;
      }
      const scrolls = new Map<string, number>();
      for (const layer of workspace.current?.querySelectorAll<HTMLElement>("[data-reader-layer]") ?? []) {
        scrolls.set(layer.dataset.readerLayer!, layer.scrollTop);
      }
      const trigger = document.activeElement;
      settingsOrigin.current = { trigger: trigger instanceof HTMLElement ? trigger : undefined, scrolls };
      returningProject.current = project && { id: project.id, name: project.name };
      setSettings({ panel, readerDepth: entries.length });
      return;
    }
    if (settings) {
      settingsOrigin.current = undefined;
      returningProject.current = undefined;
      setSettings(undefined);
      setReaderRevision(value => value + 1);
    }
    setNavigation({ entries: [] });
    setRoute(next);
  }

  function selectSettings(panel: Panel) {
    rememberSettingsPanel(panel);
    if (settingsEntries.length) setNavigation({ entries: readerEntries });
    setSettings(previous => previous && { ...previous, panel });
  }

  function closeSettings() {
    setNavigation({ entries: readerEntries });
    setReaderRevision(value => value + 1);
    setSettings(undefined);
  }

  function openDetail(kind: DetailEntry["kind"], id: string, changed: () => void, evidence?: DetailEntry["evidence"], marked?: QuoteMarkLink) {
    const trigger = document.activeElement;
    const entry = { kind, id, changed, key: ++detailKey.current, trigger: trigger instanceof HTMLElement ? trigger : undefined, evidence, marked };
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

  function detailLayer(entry: DetailEntry, covered: boolean) {
    return <div className="reader-layer" key={entry.key} data-reader-layer={entry.key} inert={covered}>
      <section className={`reading-column ${entry.kind === "record" ? "record-page" : entry.kind === "story" ? "task-page" : "task-detail-page"}`} lang={lang}>
        {entry.kind === "record" && <RecordInspector id={entry.id} lang={lang}
          key={entry.evidence ? String(evidenceReady && entry.evidence.hubGeneration === remoteGen && !covered) : undefined}
          pendingProject={entry.evidence?.project} marked={entry.marked}
          evidenceReady={evidenceReady && (entry.evidence?.hubGeneration ?? entry.marked?.generation) === remoteGen && !covered} deleted={() => {
          entry.changed();
          closeDetail(entry);
        }} />}
        {entry.kind === "story" && <TaskStory id={entry.id} lang={lang} changed={entry.changed} openRecord={openRecord} openTaskDetail={openTaskDetail} />}
        {entry.kind === "taskDetail" && <TaskDetailPage id={entry.id} lang={lang} changed={entry.changed} openRecord={openRecord}
          projects={visibleProjects} openProject={id => go({ page: "project", id })} historyReady={evidenceReady && !covered} />}
      </section>
    </div>;
  }

  return <RecordLiveAccess.Provider value={recordAccess}><div className="shell">
    <Sidebar key={readerEpoch} route={route} go={go} projects={visibleProjects} lang={lang} snapshot={snapshot}
      settings={settings && { panel: settings.panel, select: selectSettings, back: closeSettings }}
      backButton={currentDetail && <button key={currentDetail.key} type="button" className="icon-button"
        autoFocus aria-label={t.back} title={t.back} onClick={() => closeDetail(currentDetail)}>
        <CaretLeftIcon size={18} aria-hidden />
      </button>} collapsed={collapsed} toggle={() => setCollapsed(!collapsed)} remove={confirmRemove}
      pause={action => {
        setError(false);
        void api.setRecordingPause(action).then(applySnapshot).catch(() => setError(true));
      }} />
    <main className="workspace reader-workspace" ref={workspace} aria-label={!settings && !entries.length && route.page === "search" ? t.search : undefined}>
      <ReaderState key={`${readerEpoch}:${route.page}:${projectId ?? ""}`} version={`${remoteGen}:${readerRevision}`}>
        <Activity mode={settings ? "hidden" : "visible"}>
          <div className="reader-layer" data-reader-layer="origin" inert={Boolean(settings || readerDepth)}>
            <div className="reader-content">
              {error && <div className="workspace-error attention" role="alert">{t.couldNotFinish}</div>}
              {route.page === "timeline" && <Timeline day={day} today={today} setDay={next => { setFocus(undefined); setDay(next); }} focus={focus} detailed={detailed} setDetailed={next => { setFocus(undefined); setDetailed(next); }}
                lang={lang} projects={visibleProjects} snapshot={snapshot} go={go} openTask={openTask} openRecord={openRecord} onProjectChange={() => setProjectRevision(n => n + 1)}
                onRecordsDeleted={() => setReaderRevision(n => n + 1)} statusError={Boolean(status.error)} />}
              {route.page === "search" && <SearchPage lang={lang} projects={visibleProjects} ready={hubReady} marksActive={!settings && !readerDepth}
                query={searchQuery} setQuery={setSearchQuery} open={openLocation} openTask={openTask} openRecord={openRecord}
                openMarked={(record, mark) => openDetail("record", record, () => {}, undefined, mark)} />}
              {route.page === "project" && (pageProject ? <ProjectPage project={pageProject} lang={lang} openEvidence={openEvidence} evidenceReady={evidenceReady && !settings && !readerDepth}
                collapsed={collapsed} ready={Boolean(project)} openTask={openTask} openRecord={openRecord} openTaskDetail={openTaskDetail} />
                : <ProjectMissing lang={lang} ready={hubReady && !projectResource.error} loaded={projectList !== undefined} leave={() => go({ page: "timeline" })} />)}
            </div>
          </div>
          {readerEntries.map(entry => detailLayer(entry, Boolean(settings) || entry !== currentDetail))}
        </Activity>
      </ReaderState>
      {settings && <>
        <div className="reader-layer" key={settings.panel === "maintenance" ? `maintenance:${remoteGen}` : settings.panel} ref={settingsLayer} inert={settingsEntries.length > 0}>
          <SettingsPage snapshot={snapshot} lang={lang} local={local.data} preference={preference}
            panel={settings.panel} select={selectSettings} viewerEpoch={readerEpoch}
            onViewerCacheCleared={() => {
              if (readerEpoch === activeReaderEpoch.current) resetReader();
            }}
            setPreference={async next => { await api.setLanguage(next); setLanguage(next); }} update={applySnapshot}
            openAuditTarget={async (kind, id) => {
              if (readerEpoch !== activeReaderEpoch.current) return;
              if (kind === "task") openTask(id, () => {});
              else if (kind === "project") go({ page: "project", id });
              else {
                const origin = settingsLayer.current;
                const location = await recordTimelineFocus(id, api);
                if (readerEpoch === activeReaderEpoch.current && origin?.isConnected) openLocation(location);
              }
            }} />
        </div>
        {settingsEntries.map(entry => detailLayer(entry, entry !== currentDetail))}
      </>}
    </main>
    {native && snapshot?.initialHistoryChoice && !initialHistoryChosen && <RestoreBackupDialog lang={lang} close={restored => {
      if (restored) resetReader();
    }} initial={{ ready: hubReady, finish: async () => {
      const next = await api.finishInitialHistoryChoice();
      setInitialHistoryChosen(true);
      applySnapshot(next);
    } }} />}
    {projectToRemove && <ConfirmDialog title={t.removeProject} close={() => { if (!isRemoving) setProjectToRemove(undefined); }}>
      <p><strong>{projectToRemove.name}</strong></p>
      <p>{t.removeExplanation}</p>
      {removeError && <p role="alert" className="attention">{t.couldNotFinish}</p>}
      <div className="dialog-actions">
        <button className="text-button neutral" autoFocus disabled={isRemoving} onClick={() => setProjectToRemove(undefined)}>{t.cancel}</button>
        <button className="text-button attention" disabled={isRemoving} onClick={() => void removeProject()}>{t.removeProject}</button>
      </div>
    </ConfirmDialog>}
  </div></RecordLiveAccess.Provider>;
}
