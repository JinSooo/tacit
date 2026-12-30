import { VisualUpgrade } from "./settings/Visual";
import { WeChatImport } from "./wechat-import/WeChatImport";
import "./styles/index.css";
import { setInstallationAppearance } from "./appearance";
import { pairingExpired } from "./captureStatus";
import { Activity, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { WindowTarget } from "./panel/target";
import { canDeleteRecentRecords } from "./panel/access";
import { TrayUpdateCheck, type TrayCheck } from "./panel/update";
import { CaretLeftIcon } from "@phosphor-icons/react";
import { api, native } from "./api";
import type { Project, StatusSnapshot, TimelineFocus } from "./backendTypes";
import { CaptureFooter, type CaptureActions } from "./CaptureFooter";
import { detectLang } from "./i18n";
import { useProjectActions } from "./projects/ProjectActions";
import { ProjectMissing, ProjectPage } from "./projects/ProjectPage";
import { useProjectList } from "./projects/projectList";
import { SearchPage } from "./search/SearchPage";
import { RecordOpenedFromSearch } from "./search/focus";
import { panelTitle, rememberSettingsPanel, settingsPanel, useSettingsMemory, type Panel, type SettingsScope, type Subpage } from "./settings/pages";
import { ReadingScope, ReaderState } from "./ReaderState";
import { RestoreBackupDialog, WelcomeSurface } from "./settings/AutomaticBackup";
import { Sidebar, usePreference, type Route } from "./Sidebar";
import { TaskDetailPage, TaskStory } from "./projects/TaskPage";
import type { DecisionAnchor } from "./projects/decisionEvidence";
import { RecordInspector } from "./record/RecordInspector";
import { SegmentCutProvider } from "./segment-delete/SegmentCutSheet";
import type { QuoteMarkLink } from "./search/quoteMarks";
import { RecordLiveAccess } from "./record/RecordLiveActions";
import { IssueReportProvider } from "./report/IssueReport";
import { RecentDeletionDialog } from "./RecentDeletionDialog";
import { SegmentActionsProvider } from "./timeline/SegmentActions";
import { NoteDialog } from "./timeline/NoteDialog";
import { Timeline } from "./timeline/Timeline";
import { WeekReview } from "./timeline/WeekReview";
import { CalendarWeekStart } from "./timeline/Calendar";
import { shiftDay, toDayKey } from "./dates";
import { recordTimelineFocus } from "./localTimeline";
import { changeReadingSize } from "./ui/readingSize";
import { pageModule } from "./ui/pageModule";
import { LoadFailed, Loading } from "./ui/States";
import { FrontPage, ToolbarContext, ToolbarItems, type ToolbarSlots } from "./ui/Toolbar";
import { setResourceWindowVisible, useResource } from "./useResource";
import type { LanguagePreference } from "./settingsTypes";
import { WindowToolbar } from "./WindowToolbar";
import { words } from "./words";
import { noteDiagnosticButton } from "./report/actions";
import { noteReload } from "./report/pageReloads";

const parameters = new URLSearchParams(location.search);
const mockScenario = !native ? parameters.get("mock") : null;
const directSettings = parameters.has("settings") || mockScenario?.startsWith("settings");
const directPanel = parameters.get("settings") || (mockScenario === "settings-split" || mockScenario === "settings-invalid-key" ? "ai"
  : mockScenario === "settings-offline" ? "devices" : undefined);
const directPage = parameters.get("page") as Subpage["page"] | null;
const settingsModule = pageModule(() => import("./settings/SettingsPage"));

type ReadingRoute = Exclude<Route, { page: "settings" }>;
type SettingsRoute = Extract<Route, { page: "settings" }> & { initial?: boolean; update?: TrayCheck };
const routeKey = (route: ReadingRoute) => route.page === "project" || route.page === "task" ? route.page + ":" + route.id : route.page;
const parkedLimit = 6;
const initialReaderPages = (): { route: ReadingRoute; mounted: boolean }[] => [{ route: { page: "timeline" }, mounted: true }];

interface OpenSettings {
  panel: Panel;
  path: Subpage[];
  readerDepth: number;
  initial?: boolean;
  update?: TrayCheck;
}

type DetailEntry = {
  kind: "record" | "story" | "taskDetail" | "searchDay";
  id: string;
  changed: () => void;
  key: number;
  trigger?: HTMLElement;
  evidence?: { project: string; hubGeneration: number };
  marked?: QuoteMarkLink;
  location?: TimelineFocus;
  anchor?: DecisionAnchor;
};

export default function App() {
  const [snapshot, setSnapshot] = useState<StatusSnapshot>();
  const [initialHistoryChosen, setInitialHistoryChosen] = useState(false);
  const status = useResource("status", api.status, 5_000);
  const [route, setRoute] = useState<ReadingRoute>({ page: "timeline" });
  const [visited, setVisited] = useState(initialReaderPages);
  const pageKey = routeKey(route);
  const savedPaths = useRef(new Map<string, DetailEntry[]>());
  const savedScrolls = useRef(new Map<string, Map<string, number>>());
  const [settingsTarget, setSettings] = useState<OpenSettings | undefined>(() => directSettings ? {
    initial: true, panel: settingsPanel(directPanel), path: directPage ? [{ page: directPage, id: parameters.get("id") ?? undefined }] : [], readerDepth: 0,
  } : undefined);
  const settingsUI = settingsModule.usePage(!!settingsTarget);
  const loadingSettings = !!settingsTarget && settingsUI === undefined;
  // Switch the reader, toolbar and focus together. A direct launch has no previous page to preserve.
  const settings = loadingSettings && !settingsTarget?.initial ? undefined : settingsTarget;
  const settingsNow = useRef(settings);
  settingsNow.current = settings;
  const [readerRevision, setReaderRevision] = useState(0);
  const [withdrawal, setWithdrawal] = useState(0);
  const [readerEpoch, setReaderEpoch] = useState(0);
  const activeReaderEpoch = useRef(0);
  const bindingGeneration = useRef<number>(undefined);
  const projectionGeneration = useRef(0);
  const workspace = useRef<HTMLElement>(null);
  const settingsOrigin = useRef<HTMLElement>(undefined);
  const returningProject = useRef<Project>(undefined);
  const [day, setDay] = useState(toDayKey);
  const [focus, setFocus] = useState<TimelineFocus>();
  const [searchQuery, setSearchQuery] = useState("");
  const [sourceSearch, setSourceSearch] = useState<{ source: string; visit: number }>();
  const [searchContentRevision, setSearchContentRevision] = useState(0);
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const [searchVisit, setSearchVisit] = useState(0);
  const refreshSearchContent = useCallback(() => setSearchContentRevision(value => value + 1), []);
  const [recentSearches, setRecentSearches] = useState<string[]>([]);
  const rememberSearch = useCallback((query: string) => setRecentSearches(previous =>
    [query, ...previous.filter((item, index) => item !== query && (index !== 0 || !query.startsWith(item)))].slice(0, 6)), []);
  const [navigation, setNavigation] = useState<{ entries: DetailEntry[]; restoreFocus?: HTMLElement }>({ entries: [] });
  const detailKey = useRef(0);
  const { entries, restoreFocus } = navigation;

  const [today, setToday] = useState(toDayKey);
  const [collapsed, setCollapsed] = usePreference("tacit.sidebarCollapsed", false);
  // A look at the whole day, not a setting: the next start begins with the simple timeline again.
  const [detailed, setDetailed] = useState(mockScenario === "detailed" || mockScenario === "detailed-multiple-devices");
  const [projectRevision, setProjectRevision] = useState(0);
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [error, setError] = useState(false);
  const [toolbar, setToolbar] = useState<ToolbarSlots>({ leading: null, trailing: null, settings: null });
  const [deletingRecent, setDeletingRecent] = useState(false);
  const openRecentDeletion = () => {
    if (!canDeleteRecent) return;
    noteDiagnosticButton("recent_delete.open");
    setDeletingRecent(true);
  };
  const [noteDay, setNoteDay] = useState<string>();
  const [week, setWeek] = useState<string>();
  const [deletionNotice, setDeletionNotice] = useState<{ page: string; day: string; count: number }>();
  const deletedRecords = deletionNotice?.page === pageKey && deletionNotice.day === day ? deletionNotice.count : undefined;
  if (deletionNotice && deletedRecords === undefined) setDeletionNotice(undefined);
  const local = useResource("local-settings", api.localSettings);
  const [language, setLanguage] = useState<LanguagePreference>();
  const preference = language ?? local.data?.language ?? "auto";
  const lang = preference === "auto" ? detectLang(snapshot?.lang) : preference;
  const t = words(lang);
  const hubReady = snapshot?.hub.state === "running";
  const remoteGen = snapshot?.remote?.generation ?? 0;
  const settingsMemory = useSettingsMemory(remoteGen);
  const projectResource = useProjectList(`projects:${remoteGen}:${readerEpoch}`, route.page === "project" ? route.id : undefined, hubReady && !settings, projectRevision + readerRevision);
  const projectList = projectResource.data;
  const service = useResource(`reads:${remoteGen}`, api.serviceStatus, 60_000, hubReady);
  const reads = service.data?.agent_reads_today;
  const evidenceReady = hubReady && (snapshot?.remote?.mode !== "remote" ||
    (!!snapshot.remote.channel && snapshot.remote.channel.kind !== "offline" && !snapshot.remote.frozen && snapshot.remote.role !== "collect"));
  const remote = snapshot?.remote, admin = remote?.mode !== "remote" || remote.role === "admin";
  const canManage = hubReady && admin && !remote?.binding_error && !remote?.frozen;
  const canDeleteRecent = canDeleteRecentRecords(snapshot);
  useEffect(() => { if (!canDeleteRecent) setDeletingRecent(false); }, [canDeleteRecent]);
  // Rewriting and deleting are confirmed against what is on screen, which needs a live connection.
  const canEdit = canManage && (remote?.mode !== "remote" || remote.channel?.kind === "direct");
  const recordAccess = {
    generation: remoteGen,
    revision: readerRevision,
    quote: evidenceReady && !snapshot?.remote?.binding_error,
    audit: evidenceReady && !snapshot?.remote?.binding_error && admin,
    mark: evidenceReady && !snapshot?.remote?.binding_error && admin,
    edit: canEdit,
    device: snapshot?.sourceDevice ?? undefined,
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

  const originTitle = route.page === "project" ? pageProject?.name ?? t.projects : route.page === "search" ? t.search : t.timeline;
  const pageTitle = (entry?: DetailEntry) => entry?.kind === "record" ? t.raw
    : entry?.kind === "story" ? t.taskHistory : entry?.kind === "taskDetail" ? (lang === "zh" ? "事项" : "Task")
    : entry?.kind === "searchDay" ? t.timeline : originTitle;
  const title = settings ? t.settings : pageTitle(currentDetail);
  const returnLabel = t.returnToPage(pageTitle(readerEntries.at(-1)));
  useEffect(() => {
    document.title = title;
    if (native) void invoke("set_reader_title", { title }).catch(console.error);
  }, [title]);

  const resetReader = useCallback((reason: "clear.backend" | "clear.sync_reset" = "clear.sync_reset") => {
    noteReload(reason);
    // A new scope forgets IDs and navigation, as well as the content read with those IDs.
    setReaderEpoch(++activeReaderEpoch.current);
    settingsOrigin.current = undefined;
    returningProject.current = undefined;
    const nextDay = toDayKey();
    setToday(nextDay);
    setDay(nextDay);
    setRoute({ page: "timeline" });
    setVisited(initialReaderPages());
    savedPaths.current.clear();
    savedScrolls.current.clear();
    setFocus(undefined);
    setSearchQuery("");
    setSourceSearch(undefined);
    setRecentSearches([]);
    setNavigation({ entries: [] });
    setSettings(previous => previous && { ...previous, readerDepth: 0 });
    setRemoved(new Set());
    setDeletingRecent(false);
    setNoteDay(undefined);
    setWeek(undefined);
    setDeletionNotice(undefined);
  }, []);

  const applySnapshot = useCallback((value: StatusSnapshot) => {
    const next = value.remote?.generation ?? 0;
    const previous = bindingGeneration.current;
    // Polls and command replies can complete after a newer status event.
    if (previous !== undefined && next < previous) return;
    if (previous !== undefined && next !== previous) resetReader("clear.backend");
    const projection = value.remote?.projection_generation ?? 0;
    if (next === previous && projection > projectionGeneration.current) {
      const removed = value.remote?.projection_withdrawal;
      if (removed && removed.generation > projectionGeneration.current) {
        noteReload(removed.reset ? "clear.sync_reset" : "clear.sync_removed");
        // Drop stale bodies, retaining navigation and reading choices outside Activity.
        setWithdrawal(n => n + 1);
      } else noteReload("refresh.sync");
      setReaderRevision(revision => revision + 1);
    }
    if (next !== previous || projection > projectionGeneration.current) projectionGeneration.current = projection;
    bindingGeneration.current = next;
    if (native) setInstallationAppearance(!value.newAppearanceDefault);
    setSnapshot(value);
  }, [resetReader]);

  const displayedRevision = useRef(readerRevision);
  useEffect(() => {
    if (displayedRevision.current !== readerRevision) noteReload("refresh.content");
    displayedRevision.current = readerRevision;
  }, [readerRevision]);

  useEffect(() => {
    if (projectList) returningProject.current = undefined;
  }, [projectList]);

  useLayoutEffect(() => {
    const retained = new Set(visited.map(page => routeKey(page.route)));
    for (const key of savedPaths.current.keys()) if (!retained.has(key)) savedPaths.current.delete(key);
    for (const key of savedScrolls.current.keys()) if (!retained.has(key)) savedScrolls.current.delete(key);
  }, [visited]);

  useLayoutEffect(() => {
    if (!settingsOpen) return;
    const navigation = document.querySelector<HTMLElement>(".settings-groups [aria-current], .settings-picker");
    navigation?.focus({ preventScroll: true });
  }, [settingsOpen]);

  useLayoutEffect(() => {
    const root = workspace.current;
    if (settingsOpen || !root) return;
    const trigger = settingsOrigin.current;
    const scrolls = savedScrolls.current.get(pageKey);
    settingsOrigin.current = undefined;
    if (trigger?.isConnected) trigger.focus({ preventScroll: true });
    else if (trigger) document.querySelector<HTMLElement>(".settings-entry")?.focus({ preventScroll: true });
    if (!scrolls) return;
    const observers: ResizeObserver[] = [];
    for (const layer of root.querySelectorAll<HTMLElement>("[data-reader-active] [data-reader-layer]")) {
      const top = scrolls.get(layer.dataset.readerLayer!);
      if (!top) continue;
      const restore = () => {
        const previous = layer.scrollTop;
        layer.scrollTop = top;
        if (layer.scrollTop !== previous) noteReload("position.restore");
      };
      restore();
      if (layer.scrollTop >= top || typeof ResizeObserver === "undefined") continue;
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
  }, [pageKey, settingsOpen]);

  useLayoutEffect(() => {
    if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
  }, [restoreFocus]);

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
    const id = window.setInterval(() => {
      const next = toDayKey();
      if (next !== today) {
        setToday(next);
        setDay(previous => previous === today ? next : previous);
      }
    }, 5_000);
    return () => window.clearInterval(id);
  }, [today]);

  function openSearchLocation(location: TimelineFocus) {
    openDetail("searchDay", location.day, () => {}, { location });
  }

  function openLocation(location: TimelineFocus) {
    setDay(location.day);
    setFocus(location);
    setDetailed(Boolean(location.record));
    go({ page: "timeline" }, true);
  }

  function saveScrolls() {
    const scrolls = new Map<string, number>();
    for (const layer of workspace.current?.querySelectorAll<HTMLElement>("[data-reader-active] [data-reader-layer]") ?? []) {
      scrolls.set(layer.dataset.readerLayer!, layer.scrollTop);
    }
    savedScrolls.current.set(pageKey, scrolls);
  }

  function discardSettings() {
    if (settingsTarget || settingsOrigin.current) {
      settingsOrigin.current = undefined;
      returningProject.current = undefined;
    }
    // A tray open and a later navigation can be batched before the first one renders.
    setSettings(undefined);
  }

  function go(next: ReadingRoute | SettingsRoute, resetPath = false) {
    if (next.page === "settings") {
      settingsModule.preload();
      let page = next.open;
      if (page?.page === "backup" && page.id === "started") {
        settingsMemory.setBackupKeyHint(true);
        page = { page: "backup" };
      }
      const panel = next.panel ?? settingsPanel();
      if (settingsTarget) {
        selectSettings(panel, page, next.update);
        return;
      }
      saveScrolls();
      const trigger = document.activeElement;
      settingsOrigin.current = trigger instanceof HTMLElement ? trigger : undefined;
      returningProject.current = project && { id: project.id, name: project.name };
      setSettings({ panel, path: page ? [page] : [], readerDepth: entries.length, initial: next.initial, update: next.update });
      return;
    }
    discardSettings();
    if (settings) setReaderRevision(value => value + 1);
    const key = routeKey(next);
    if (key === pageKey && !resetPath) {
      if (settings) setNavigation({ entries: readerEntries });
      return;
    }
    if (!settings) saveScrolls();
    // The page stays mounted but hidden, where effects do not run: a new visit is how a question still waiting is dropped.
    if (route.page === "search" && key !== pageKey) setSearchVisit(visit => visit + 1);
    savedPaths.current.set(pageKey, readerEntries);
    if (resetPath) {
      savedPaths.current.delete(key);
      savedScrolls.current.delete(key);
    }
    setNavigation({ entries: savedPaths.current.get(key) ?? [] });
    setVisited(previous => [...previous.filter(page => routeKey(page.route) !== key), { route: next, mounted: true }].slice(-(parkedLimit + 1)));
    setRoute(next);
  }

  function selectSettings(panel: Panel, page?: Subpage, update?: TrayCheck) {
    rememberSettingsPanel(panel);
    if (settingsEntries.length) setNavigation({ entries: readerEntries });
    // A check belongs to this visit to General, even if another page wins before General mounts.
    setSettings(previous => previous && { ...previous, panel, path: page ? [page] : [],
      update: panel === "general" ? update ?? previous.update : undefined });
  }

  function closeSettings() {
    setNavigation({ entries: readerEntries });
    setReaderRevision(value => value + 1);
    setSettings(undefined);
  }

  function openDetail(kind: DetailEntry["kind"], id: string, changed: () => void,
    context: Pick<DetailEntry, "evidence" | "marked" | "location" | "anchor"> = {}) {
    if (settingsTarget && !settings) discardSettings();
    const trigger = document.activeElement;
    const entry = { kind, id, changed, key: ++detailKey.current, trigger: trigger instanceof HTMLElement ? trigger : undefined, ...context };
    setNavigation(previous => ({ entries: [...previous.entries, entry] }));
  }

  function closeDetail(entry: DetailEntry) {
    setNavigation(previous => previous.entries.at(-1) === entry
      ? { entries: previous.entries.slice(0, -1), restoreFocus: entry.trigger }
      : previous);
  }

  const openRecord = (id: string, changed: () => void) => openDetail("record", id, changed);
  const openEvidence = (project: string, id: string) =>
    openDetail("record", id, () => {}, { evidence: { project, hubGeneration: remoteGen } });
  const openTask = (id: string, changed: () => void) => openDetail("story", id, changed);
  const openTaskDetail = (id: string, changed: () => void, anchor?: DecisionAnchor) => openDetail("taskDetail", id, changed, { anchor });

  type AgentLink =
    | { page: "day"; date: string; record: string | null }
    | { page: "task" | "project" | "record"; id: string };
  const fromCommand = useRef<(target: AgentLink) => void>(undefined);
  fromCommand.current = target => {
    if (target.page === "project") {
      go({ page: "project", id: target.id });
    } else if (target.page === "day" && target.record) {
      openLocation({ day: target.date, record: target.record });
    } else if (target.page === "day") {
      setDay(target.date);
      setFocus(undefined);
      setDetailed(false);
      go({ page: "timeline" }, true);
    } else if (target.page === "task") {
      fromTray.current?.({ page: "timeline" });
      openTask(target.id, () => setReaderRevision(n => n + 1));
    } else {
      fromTray.current?.({ page: "timeline" });
      openRecord(target.id, () => setReaderRevision(n => n + 1));
    }
  };

  const fromTray = useRef<(target: WindowTarget, initial?: boolean) => void>(undefined);
  fromTray.current = (target, initial) => {
    if (target.page === "backend") {
      go({ page: "settings", panel: "devices", open: { page: "backend" }, initial });
      return;
    }
    if (target.page === "update") {
      noteDiagnosticButton("update.check");
      go({ page: "settings", panel: "general", initial, update: { result: api.checkUpdate().catch(() => ({ status: "unreachable" })) } });
      return;
    }
    if (target.page === "settings") {
      go({ page: "settings", initial });
      return;
    }
    if (target.page === "source") {
      go({ page: "settings", panel: "sources", initial, ...(target.id && { open: { page: "source", id: target.id } }) });
      return;
    }
    if (target.page === "agentReads") {
      go({ page: "settings", panel: "privacy", open: { page: "audit" }, initial });
      return;
    }
    if (target.page === "record") {
      openLocation({ day: target.date, record: target.id });
      return;
    }
    if (target.page === "recentDeletion") {
      void api.status().then(next => {
        if ((next.remote?.generation ?? 0) !== target.generation || !canDeleteRecentRecords(next)
          || (bindingGeneration.current ?? 0) > target.generation) return;
        applySnapshot(next);
        noteDiagnosticButton("recent_delete.open");
        setDeletingRecent(true);
      }).catch(console.error);
      return;
    }
    setDay(toDayKey());
    setFocus(undefined);
    setDetailed(false);
    go({ page: "timeline" }, true);
    if (target.page === "pending") setPendingFromTray(n => n + 1);
  };
  useEffect(() => {
    if (!native) return;
    let active = true;
    const read = async (initial = false) => {
      const [target, link] = await Promise.all([
        invoke<WindowTarget | null>("take_window_target"),
        invoke<AgentLink | null>("take_agent_link"),
      ]);
      if (!active) return;
      if (target) fromTray.current?.(target, initial);
      if (link) fromCommand.current?.(link);
    };
    const subscription = listen("window-target", () => void read().catch(console.error));
    void subscription.then(() => { if (active) return read(true); }).catch(console.error);
    return () => { active = false; void subscription.then(stop => stop()).catch(() => {}); };
  }, []);
  useEffect(() => {
    if (!native) return;
    let locked = false;
    const stop = listen<{ visible: boolean; sessionLocked: boolean }>("reader-visibility", ({ payload }) => {
      if (payload.sessionLocked && !locked) {
        const changed = () => {
          setReaderRevision(value => value + 1);
          refreshSearchContent();
        };
        // Detached triggers and callbacks can keep entire hidden views alive.
        for (const [key, path] of savedPaths.current) {
          savedPaths.current.set(key, path.map(entry => ({ ...entry, trigger: undefined, changed })));
        }
        setVisited(previous => previous.map((page, index) => index === previous.length - 1 ? page : { ...page, mounted: false }));
      }
      locked = payload.sessionLocked;
      setResourceWindowVisible(payload.visible);
    });
    return () => { void stop.then(end => end()).catch(() => {}); };
  }, [refreshSearchContent]);
  const [pendingFromTray, setPendingFromTray] = useState(0);
  useEffect(() => {
    const element = workspace.current;
    if (!pendingFromTray || !element) return;
    const reveal = () => {
      const button = element.querySelector<HTMLButtonElement>("[data-reader-active] .reader-layer:not([inert]) .pending .notice-toggle");
      if (!button) return false;
      if (button.getAttribute("aria-expanded") === "false") button.click();
      button.focus();
      button.scrollIntoView({ block: "nearest" });
      setPendingFromTray(0);
      return true;
    };
    if (reveal()) return;
    const observer = new MutationObserver(() => { if (reveal()) observer.disconnect(); });
    observer.observe(element, { childList: true, subtree: true });
    const timer = window.setTimeout(() => setPendingFromTray(0), 5_000);
    return () => { observer.disconnect(); clearTimeout(timer); };
  }, [pendingFromTray]);

  const projectActions = useProjectActions({
    lang, projects: visibleProjects, enabled: canManage, changed: () => setProjectRevision(n => n + 1),
    gone: (id, into) => {
      setRemoved(previous => new Set([...previous, id]));
      if (route.page === "project" && route.id === id) go(into ? { page: "project", id: into } : { page: "timeline" });
      const key = routeKey({ page: "project", id });
      savedPaths.current.delete(key);
      savedScrolls.current.delete(key);
      setVisited(previous => previous.filter(page => routeKey(page.route) !== key));
    },
  });
  const capture: CaptureActions = {
    snapshot,
    connectionInterrupted: Boolean(status.error || service.error),
    pause: action => {
      setError(false);
      void api.setRecordingPause(action).then(applySnapshot).catch(error => {
        if (error !== "recording_pause_save_failed") setError(true);
      });
    },
    ...(canDeleteRecent && { deleteRecent: openRecentDeletion }),
  };
  const leaveSubpage = settings?.path.length ? () => setSettings(previous => previous && { ...previous, path: previous.path.slice(0, -1) }) : undefined;
  // Notes written from the timeline are about the day on screen, all others about today.
  const noteTarget = readerEntries.findLast(entry => entry.location)?.location?.day ?? (route.page === "timeline" ? day : today);
  const addNote = canManage && !settings ? () => setNoteDay(noteTarget) : undefined;
  function findRecords() {
    setSearchFocusRequest(value => value + 1);
    go({ page: "search" }, true);
  }
  const back = settingsTarget && !settings ? discardSettings
    : currentDetail ? () => closeDetail(currentDetail) : settings ? leaveSubpage ?? closeSettings
    : route.page === "timeline" && detailed ? () => { setFocus(undefined); setDetailed(false); } : undefined;

  const shortcuts = useRef<(event: KeyboardEvent) => boolean>(() => false);
  shortcuts.current = event => {
    const { key, code } = event;
    if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey && key === "ArrowLeft") {
      back?.();
      return !!back;
    }
    if (!event.ctrlKey || event.altKey || event.metaKey) return false;
    if (!event.shiftKey && code === "BracketLeft" && back) {
      back();
      return true;
    }
    if (!event.shiftKey && (code === "BracketLeft" || code === "BracketRight" || code === "KeyT")) {
      if (settings || currentDetail || route.page !== "timeline" || code !== "BracketLeft" && day === today) return false;
      setFocus(undefined);
      setDay(code === "KeyT" ? today : shiftDay(day, code === "BracketLeft" ? -1 : 1));
      return true;
    }
    if (event.shiftKey && code === "KeyS") setCollapsed(!collapsed);
    else if (key === "+" || key === "=" || code === "NumpadAdd") changeReadingSize(1);
    else if (event.shiftKey) return false;
    else if (key === "-" || code === "NumpadSubtract") changeReadingSize(-1);
    else if (key === "0" || code === "Numpad0") changeReadingSize(0);
    else if (code === "Digit1") {
      setDay(today);
      setFocus(undefined);
      setDetailed(false);
      go({ page: "timeline" }, true);
    }
    else if (code === "KeyF") findRecords();
    else if (code === "Digit2") go({ page: "search" });
    else if (code === "KeyN" && addNote) addNote();
    else if (key === ",") go({ page: "settings" });
    else return false;
    return true;
  };
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing) return;
      if (native && event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && ["KeyW", "KeyQ"].includes(event.code)) {
        event.preventDefault();
        void invoke("close_reader_window").catch(console.error);
        return;
      }
      if (document.querySelector('dialog[open], [role="dialog"]')) return;
      if (shortcuts.current(event)) event.preventDefault();
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);

  function detailLayer(entry: DetailEntry, covered: boolean) {
    if (entry.location) return <FrontPage.Provider key={entry.key} value={!covered}>
      <ReadingScope id={entry.key}>
      <RecordOpenedFromSearch.Provider value={refreshSearchContent}>
      <div className="reader-layer search-opened-day" data-reader-layer={entry.key} inert={covered}><div className="reader-content">
        <Timeline day={entry.location.day} today={today} focus={entry.location} detailed={!!entry.location.record}
          setDay={next => { setFocus(undefined); setDay(next); setDetailed(Boolean(entry.location?.record)); go({ page: "timeline" }, true); }}
          setDetailed={next => { setFocus(undefined); setDay(entry.location!.day); setDetailed(next); go({ page: "timeline" }, true); }}
          lang={lang} projects={visibleProjects} snapshot={snapshot} go={go} openTask={openTask} openTaskDetail={openTaskDetail} openRecord={openRecord}
          onProjectChange={() => setProjectRevision(n => n + 1)} statusError={Boolean(status.error)} canManage={canManage}
          place="search-day" addNote={addNote} deletedRecords={deletedRecords} />
      </div></div>
      </RecordOpenedFromSearch.Provider>
      </ReadingScope>
    </FrontPage.Provider>;
    return <FrontPage.Provider key={entry.key} value={!covered}><div className="reader-layer" data-reader-layer={entry.key} inert={covered}>
      <section className={`reading-column ${entry.kind === "record" ? "record-page" : entry.kind === "story" ? "task-page" : "task-detail-page"}`} lang={lang}>
        {entry.kind === "record" && <RecordInspector id={entry.id} lang={lang}
          key={entry.evidence ? String(evidenceReady && entry.evidence.hubGeneration === remoteGen && !covered) : undefined}
          pendingProject={entry.evidence?.project} marked={entry.marked} openRecord={id => openRecord(id, entry.changed)}
          openTask={id => openTask(id, entry.changed)} openTaskDetail={(id, anchor) => openTaskDetail(id, entry.changed, anchor)}
          evidenceReady={evidenceReady && (entry.evidence?.hubGeneration ?? entry.marked?.generation) === remoteGen && !covered} deleted={() => {
          entry.changed();
          closeDetail(entry);
        }} />}
        {entry.kind === "story" && <TaskStory id={entry.id} lang={lang} changed={entry.changed} openRecord={openRecord} />}
        {entry.kind === "taskDetail" && <TaskDetailPage id={entry.id} lang={lang} changed={entry.changed} openRecord={openRecord}
          projects={visibleProjects} currentProject={projectId} canManage={canManage} openProject={id => go({ page: "project", id })}
          anchor={entry.anchor} historyReady={recordAccess.quote} />}
      </section>
    </div></FrontPage.Provider>;
  }

  const settingsScope: SettingsScope = {
    ...settingsMemory,
    lang, snapshot, update: applySnapshot, local: local.data, preference,
    setPreference: async next => { await api.setLanguage(next); setLanguage(next); },
    ready: hubReady, remote: remote?.mode === "remote", canManage: canEdit, generation: remoteGen,
    open: page => setSettings(previous => previous && { ...previous, path: [...previous.path, page] }),
    back: () => leaveSubpage?.(),
    show: selectSettings,
    searchSource: source => {
      if (readerEpoch !== activeReaderEpoch.current) return;
      setSearchQuery("");
      setSourceSearch(previous => ({ source, visit: (previous?.visit ?? 0) + 1 }));
      findRecords();
    },
    openAuditTarget: async (kind, id) => {
      if (readerEpoch !== activeReaderEpoch.current) return;
      if (kind === "task") openTask(id, () => {});
      else if (kind === "project") go({ page: "project", id });
      else {
        const origin = settingsNow.current;
        const location = await recordTimelineFocus(id, api);
        if (readerEpoch === activeReaderEpoch.current && origin && settingsNow.current === origin) openLocation(location);
      }
    },
    resetReader: () => { if (readerEpoch === activeReaderEpoch.current) resetReader(); },
    deleteRecent: capture.deleteRecent,
  };
  const settingsNavigation = settings && {
    panel: settings.panel, select: selectSettings, back: closeSettings, returnLabel,
    title: settingsEntries.length ? undefined : settingsUI?.settingsTitle(settings.panel, settings.path.at(-1), settingsScope)
      ?? (settings.path.length ? undefined : panelTitle(settings.panel, lang)),
  };
  const firstRun = (native || mockScenario === "welcome") && snapshot?.initialHistoryChoice && !initialHistoryChosen;
  const originFront = !settings && !readerDepth;
  const showPairing = originFront && pairingExpired(remote);
  return <CalendarWeekStart.Provider value={local.data?.firstWeekday ?? 0}><IssueReportProvider lang={lang}><RecordLiveAccess.Provider value={recordAccess}><ToolbarContext.Provider value={toolbar}>
  <SegmentCutProvider generation={remoteGen} allowed={canEdit} lang={lang} refresh={refreshSearchContent}>
  <SegmentActionsProvider generation={remoteGen} allowed={canEdit} lang={lang} changed={() => setReaderRevision(n => n + 1)}>
  <div className="shell" data-sidebar={collapsed ? "collapsed" : undefined}>
    {firstRun ? <WelcomeSurface /> : <>
    <div className="toolbar-backdrop" aria-hidden />
    {!collapsed && <Sidebar key={readerEpoch} route={route} go={go} projects={visibleProjects} lang={lang} settings={settingsNavigation} projectMenu={projectActions.menu}
      footer={<CaptureFooter {...capture} lang={lang} returnLabel={settingsOpen ? returnLabel : undefined} preloadSettings={settingsModule.preload} openSettings={() => settings ? closeSettings() : go({ page: "settings" })}
        readsToday={reads} readsScope={String(remoteGen)} openReads={() => go({ page: "settings", panel: "privacy", open: { page: "audit" } })} />} />}
    <WindowToolbar lang={lang} collapsed={collapsed} toggle={() => setCollapsed(!collapsed)} go={go} findRecords={findRecords} projects={visibleProjects} capture={capture}
      settings={settingsNavigation} slots={setToolbar} preloadSettings={settingsModule.preload}
      back={(currentDetail || leaveSubpage) && <button key={currentDetail?.key ?? `settings:${settings?.path.length}`} type="button" className="icon-button back-button"
        autoFocus aria-label={t.back} title={t.back + " (Ctrl+[)"} onClick={back}>
        <CaretLeftIcon size={18} aria-hidden />
      </button>} />
    {loadingSettings && !settings && <ToolbarItems><Loading lang={lang} /></ToolbarItems>}
    <main className="workspace reader-workspace" ref={workspace} aria-busy={loadingSettings || undefined}
      aria-label={!settings && !entries.length && route.page === "search" ? t.search : undefined}>
      {showPairing && <div className="reader-layer"><section className="reading-column">
        <p className="timeline-message attention" role="status">{t.pairingExpired}</p>
        <button className="button" type="button" onClick={() => go({ page: "settings", panel: "devices", open: { page: "backend" } })}>{t.openBackend}</button>
      </section></div>}
      {visited.toSorted((a, b) => routeKey(a.route).localeCompare(routeKey(b.route))).map(({ route: page, mounted }) => {
        const key = routeKey(page), active = key === pageKey;
        const shownProject = page.page === "project"
          ? visibleProjects.find(project => project.id === page.id) ?? (active ? waitingProject : undefined) : undefined;
        const front = active && originFront;
        const stack = active ? readerEntries : savedPaths.current.get(key) ?? [];
        // A deliberate jump from a source starts a fresh search, before the first results request.
        const place = page.page === "search" && sourceSearch ? key + ":" + sourceSearch.visit : key;
        return <ReaderState key={`${readerEpoch}:${place}`} version={`${remoteGen}:${readerRevision}`} extensions={snapshot?.extensionSources?.items}>
          {mounted && <Activity key={withdrawal} mode={active && !settings && !showPairing ? "visible" : "hidden"}>
            <div className="reader-place" data-reader-active={active && !settings ? "" : undefined}>
              <FrontPage.Provider value={front}><div className="reader-layer" data-reader-layer={active ? "origin" : undefined} inert={!front}>
                <div className="reader-content">
                  {error && <div className="workspace-error attention" role="alert">{t.couldNotFinish}</div>}
                  {page.page === "timeline" && <Timeline day={day} today={today} setDay={next => { setFocus(undefined); setDay(next); }} focus={focus}
                    detailed={detailed} setDetailed={next => { setFocus(undefined); setDetailed(next); }} lang={lang} projects={visibleProjects} snapshot={snapshot} go={go}
                    openTask={openTask} openTaskDetail={openTaskDetail} openRecord={openRecord} onProjectChange={() => setProjectRevision(n => n + 1)} statusError={Boolean(status.error)}
                    canManage={canManage} addNote={addNote} openWeek={hubReady ? setWeek : undefined} deletedRecords={deletedRecords} />}
                  {page.page === "search" && <SearchPage lang={lang} projects={visibleProjects} ready={hubReady} marksActive={front} sectionActive={active} focusRequest={searchFocusRequest} askEpoch={searchVisit}
                    query={searchQuery} setQuery={setSearchQuery} initialSource={sourceSearch?.source} open={openSearchLocation} openTask={openTask} openRecord={openRecord}
                    contentVersion={`${snapshot?.remote?.projection_generation ?? 0}:${searchContentRevision}`}
                    recent={{ entries: recentSearches, remember: rememberSearch, clear: () => setRecentSearches([]) }}
                    openMarked={(record, marked) => openDetail("record", record, () => {}, { marked })} />}
                  {page.page === "project" && (shownProject ? <ProjectPage project={shownProject} lang={lang} openEvidence={openEvidence} evidenceReady={evidenceReady && front}
                    collapsed={collapsed} ready={visibleProjects.some(project => project.id === shownProject.id)} canManage={canManage} menu={projectActions.menu?.(shownProject)} openTask={openTask} openRecord={openRecord} openTaskDetail={openTaskDetail} />
                    : <ProjectMissing lang={lang} ready={hubReady && !projectResource.error} loaded={projectList !== undefined} leave={() => go({ page: "timeline" })} />)}
                </div>
              </div></FrontPage.Provider>
              {stack.map(entry => detailLayer(entry, Boolean(settings) || entry !== currentDetail))}
            </div>
          </Activity>}
        </ReaderState>;
      })}
      {settings && <>
        <TrayUpdateCheck.Provider value={settings.update}>
          {settingsUI ? <settingsUI.SettingsPage key={settings.panel} panel={settings.panel} path={settings.path} covered={settingsEntries.length > 0} scope={settingsScope} />
            : <div className="reader-layer"><section className="settings-page" aria-label={settingsNavigation?.title ?? t.settings}>
              {settingsUI === null ? <LoadFailed lang={lang} retry={settingsModule.preload}>{t.couldNotFinish}</LoadFailed> : <Loading lang={lang} page />}
            </section></div>}
        </TrayUpdateCheck.Provider>
        {settingsEntries.map(entry => detailLayer(entry, entry !== currentDetail))}
      </>}
    </main>
    </>}
    {native && hubReady && !snapshot?.initialHistoryChoice && remote?.mode !== "remote" && <VisualUpgrade key={remoteGen} lang={lang} />}
    {firstRun && <RestoreBackupDialog lang={lang} close={restored => {
      if (restored) resetReader();
    }} initial={{ hub: snapshot.hub, speechDownload: snapshot.firstSpeechModelDownload, finish: async () => {
      const next = await api.finishInitialHistoryChoice();
      setInitialHistoryChosen(true);
      applySnapshot(next);
    } }} />}
    {projectActions.dialog}
    <WeChatImport lang={lang} />
    {noteDay && canManage && <NoteDialog day={noteDay} lang={lang} close={() => setNoteDay(undefined)} saved={() => setReaderRevision(n => n + 1)} />}
    {week && <WeekReview day={week} today={today} lang={lang} remote={remote?.mode === "remote"} offline={remote?.mode === "remote" && (!remote.channel || remote.channel.kind === "offline")}
      close={() => setWeek(undefined)} pick={next => { setFocus(undefined); setDay(next); }} />}
    {deletingRecent && canDeleteRecent && <RecentDeletionDialog generation={remoteGen} lang={lang} close={() => setDeletingRecent(false)} changed={count => {
      noteReload("clear.own_edit");
      setWithdrawal(n => n + 1);
      setDeletionNotice({ page: pageKey, day, count });
      setRecentSearches([]);
      setReaderRevision(n => n + 1);
    }} />}
  </div></SegmentActionsProvider></SegmentCutProvider></ToolbarContext.Provider></RecordLiveAccess.Provider></IssueReportProvider></CalendarWeekStart.Provider>;
}
