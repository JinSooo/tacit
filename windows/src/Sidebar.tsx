import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeftIcon, CaretRightIcon, ClockCounterClockwiseIcon, DotsThreeIcon, FolderIcon, FolderDashedIcon, GearSixIcon, MagnifyingGlassIcon, PauseCircleIcon, PlayCircleIcon, SidebarSimpleIcon } from "@phosphor-icons/react";
import type { Project, StatusSnapshot } from "./backendTypes";
import { enabledSourceCount } from "./captureSources";
import { formatTime, type Lang } from "./i18n";
import type { RecordingPauseAction } from "./settingsTypes";
import { SettingsNavigation, SettingsPicker, type Panel } from "./SettingsLayout";
import { settingsWords, words } from "./words";

export type Route =
  | { page: "timeline" | "search" }
  | { page: "settings"; panel?: Panel }
  | { page: "project"; id: string }
  | { page: "task"; id: string };

export function usePreference(key: string, fallback: boolean) {
  const [value, setValue] = useState(() => {
    const stored = localStorage.getItem(key);
    return stored === null ? fallback : stored === "true";
  });
  function set(next: boolean) {
    localStorage.setItem(key, String(next));
    setValue(next);
  }
  return [value, set] as const;
}

export function Sidebar({ route, go, projects, lang, snapshot, collapsed, toggle, pause, remove, backButton, settings: settingsNav }: {
  route: Route; go: (route: Route) => void; projects: Project[]; lang: Lang; snapshot?: StatusSnapshot;
  settings?: { panel: Panel; select: (panel: Panel) => void; back: () => void };
  backButton?: ReactNode; collapsed: boolean; toggle: () => void; pause: (action: RecordingPauseAction) => void; remove: (project: Project) => void;
}) {
  const t = words(lang);
  const settings = settingsWords(lang);
  const activeProject = !settingsNav && !backButton && route.page === "project" ? projects.find(project => project.id === route.id) : undefined;
  const pauseMenu = useRef<HTMLDivElement>(null);
  const [open, setOpen] = usePreference("tacit.projects", true);
  const [earlierExpanded, setEarlierOpen] = useState(false);
  const [menu, setMenu] = useState<{ project: Project; x: number; y: number }>();
  const menuRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.focus();
    const dismiss = () => setMenu(undefined);
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [menu]);

  const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const recent = projects.filter(project => (project.last_ms ?? 0) >= since);
  const older = projects.filter(project => (project.last_ms ?? 0) < since);
  const earlierOpen = earlierExpanded || older.some(project => route.page === "project" && project.id === route.id);
  const sourceCount = enabledSourceCount(snapshot?.settings, snapshot?.extensionSources);
  const allOff = sourceCount === 0;
  const statusDetail = snapshot?.hub.state === "failed" ? t.hubUnavailable
    : snapshot?.paused ? undefined : t.enabledSources(sourceCount);
  const until = formatTime(snapshot?.pausedUntil, lang);
  const recording = snapshot?.paused ? (until ? settings.pausedUntil(until) : t.paused) : allOff ? t.notRecording : t.recording;
  function choosePause(action: RecordingPauseAction) {
    pauseMenu.current?.hidePopover();
    pause(action);
  }
  const projectButton = (project: Project) => {
    const provisional = project.confirmed === false || project.confirmed === 0;
    const Folder = provisional ? FolderDashedIcon : FolderIcon;
    return <button
      key={project.id} type="button" className="nav-row project-nav"
      aria-current={route.page === "project" && route.id === project.id ? "page" : undefined}
      title={provisional ? t.unconfirmedProject(project.name) : project.name}
      onClick={() => go({ page: "project", id: project.id })}
      onContextMenu={event => {
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        const keyboard = event.clientX === 0 && event.clientY === 0;
        setMenu({
          project,
          x: Math.min(keyboard ? rect.left : event.clientX, window.innerWidth - 200),
          y: Math.min(keyboard ? rect.bottom : event.clientY, window.innerHeight - 48),
        });
      }}
    ><Folder size={16} aria-hidden /><span>{project.name}</span></button>;
  };

  return <>
    <header className="window-toolbar" data-tauri-drag-region>
      <button className="icon-button sidebar-toggle" aria-label={t.sidebar} aria-expanded={!collapsed} title={t.sidebar} onClick={toggle}>
        <SidebarSimpleIcon size={18} aria-hidden />
      </button>
      {backButton}
      {settingsNav && collapsed && <>
        {!backButton && <button type="button" className="icon-button settings-back" aria-label={t.back} title={t.back} onClick={settingsNav.back}>
          <ArrowLeftIcon size={16} aria-hidden />
        </button>}
        <SettingsPicker lang={lang} {...settingsNav} />
      </>}
      {collapsed && !settingsNav && <button className="icon-button settings-entry" title={t.settings} aria-label={t.settings} onClick={() => go({ page: "settings" })}>
        <GearSixIcon size={18} aria-hidden />
      </button>}
      <span className="toolbar-drag-space" data-tauri-drag-region aria-hidden />
      {activeProject && <details className="project-menu" key={activeProject.id}>
        <summary className="icon-button" aria-label={t.more}><DotsThreeIcon size={20} aria-hidden /></summary>
        <div className="context-menu"><button className="nav-row attention" onClick={event => {
          event.currentTarget.closest("details")?.removeAttribute("open");
          remove(activeProject);
        }}>{t.removeProject}</button></div>
      </details>}
    </header>
    <aside className={collapsed ? "sidebar sidebar-collapsed" : "sidebar"}>
    {!collapsed && <>
      {settingsNav ? <SettingsNavigation lang={lang} {...settingsNav} /> : <nav className="navigation" aria-label={t.navigation}>
        <button className="nav-row" aria-current={route.page === "timeline" ? "page" : undefined} onClick={() => go({ page: "timeline" })}>
          <ClockCounterClockwiseIcon size={16} aria-hidden />{t.timeline}
        </button>
        <button className="nav-row" aria-current={route.page === "search" ? "page" : undefined} onClick={() => go({ page: "search" })}>
          <MagnifyingGlassIcon size={16} aria-hidden />{t.search}
        </button>
        {projects.length > 0 && <div className="project-group">
          <button className="nav-row sidebar-group" aria-expanded={open} onClick={() => setOpen(!open)}>
            <CaretRightIcon size={12} className={open ? "down" : ""} aria-hidden />{t.projects}
          </button>
          {open && <>
            {recent.map(projectButton)}
            {older.length > 0 && <>
              <button className="nav-row sidebar-group" aria-expanded={earlierOpen} onClick={() => setEarlierOpen(!earlierOpen)}>
                <CaretRightIcon size={12} className={earlierOpen ? "down" : ""} aria-hidden />{t.earlier}
              </button>
              {earlierOpen && older.map(projectButton)}
            </>}
          </>}
        </div>}
      </nav>}
      <div className="sidebar-footer">
        {snapshot && <div className="capture-status">
          <i aria-hidden className={!snapshot.paused && !allOff ? "recording-dot active" : "recording-dot"} />
          <div><span>{recording}</span>{statusDetail && <small className={snapshot.hub.state === "failed" ? "attention" : undefined}>{statusDetail}</small>}</div>
        </div>}
        <div className="sidebar-actions">
          {snapshot && (snapshot.paused
            ? <button className="icon-button" title={t.resume} aria-label={t.resume} onClick={() => pause("resume")}><PlayCircleIcon size={18} /></button>
            : <>
              <button className="icon-button" title={t.pause} aria-label={t.pause} popoverTarget="capture-pause-options"
                onClick={event => {
                  const menu = pauseMenu.current;
                  if (!menu) return;
                  const rect = event.currentTarget.getBoundingClientRect();
                  menu.style.left = Math.max(4, rect.left) + "px";
                  menu.style.bottom = (window.innerHeight - rect.top + 4) + "px";
                }}><PauseCircleIcon size={18} /></button>
              <div className="pause-options" ref={pauseMenu} id="capture-pause-options" popover="auto">
                <button className="nav-row" onClick={() => choosePause("hour")}>{settings.pauseHour}</button>
                <button className="nav-row" onClick={() => choosePause("tomorrow")}>{settings.pauseTomorrow}</button>
              </div>
            </>)}
          {!settingsNav && <button className="icon-button settings-entry" title={t.settings} aria-label={t.settings} onClick={() => go({ page: "settings" })}>
            <GearSixIcon size={18} aria-hidden />
          </button>}
        </div>
      </div>
    </>}
    {menu && !collapsed && !settingsNav && <div className="context-menu" style={{ left: menu.x, top: menu.y }} onPointerDown={event => event.stopPropagation()}>
      <button ref={menuRef} className="nav-row attention" onClick={() => { setMenu(undefined); remove(menu.project); }}>{t.removeProject}</button>
    </div>}
  </aside>
  </>;
}
