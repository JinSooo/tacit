import { useEffect, useRef, useState } from "react";
import { CaretRightIcon, ClockCounterClockwiseIcon, FolderIcon, FolderDashedIcon, GearSixIcon, MagnifyingGlassIcon, PauseIcon, PlayIcon, SidebarSimpleIcon } from "@phosphor-icons/react";
import type { Project, StatusSnapshot } from "./backendTypes";
import type { Lang } from "./i18n";
import { words } from "./words";

export type Route =
  | { page: "timeline" | "search" | "settings" }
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

export function Sidebar({ route, go, projects, lang, snapshot, collapsed, toggle, pause, remove }: {
  route: Route; go: (route: Route) => void; projects: Project[]; lang: Lang; snapshot?: StatusSnapshot;
  collapsed: boolean; toggle: () => void; pause: () => void; remove: (project: Project) => void;
}) {
  const t = words(lang);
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
  const sourceCount = snapshot ? Object.values(snapshot.settings).filter(Boolean).length : 0;
  const allOff = sourceCount === 0;
  const statusDetail = snapshot?.hub.state === "failed" ? t.hubUnavailable
    : snapshot?.paused ? undefined : t.enabledSources(sourceCount);
  const recording = snapshot?.paused ? t.paused : allOff ? t.notRecording : snapshot ? t.recording : undefined;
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

  return <aside className={collapsed ? "sidebar sidebar-collapsed" : "sidebar"}>
    <div className="sidebar-head">
      <button className="icon-button" aria-label={t.sidebar} aria-expanded={!collapsed} title={t.sidebar} onClick={toggle}>
        <SidebarSimpleIcon size={18} aria-hidden />
      </button>
    </div>
    {!collapsed && <>
      <nav className="navigation" aria-label={t.navigation}>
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
      </nav>
      <div className="sidebar-footer">
        {snapshot && <div className="capture-status">
          <i aria-hidden className={!snapshot.paused && !allOff ? "recording-dot active" : "recording-dot"} />
          <div><span>{recording}</span>{statusDetail && <small className={snapshot.hub.state === "failed" ? "attention" : undefined}>{statusDetail}</small>}</div>
        </div>}
        <div className="sidebar-actions">
          {snapshot && <button className="icon-button" title={snapshot.paused ? t.resume : t.pause} aria-label={snapshot.paused ? t.resume : t.pause} onClick={pause}>
            {snapshot.paused ? <PlayIcon size={16} /> : <PauseIcon size={16} />}
          </button>}
          <button className="icon-button" title={t.settings} aria-label={t.settings} aria-current={route.page === "settings" ? "page" : undefined} onClick={() => go({ page: "settings" })}>
            <GearSixIcon size={18} />
          </button>
        </div>
      </div>
    </>}
    {menu && !collapsed && <div className="context-menu" style={{ left: menu.x, top: menu.y }} onPointerDown={event => event.stopPropagation()}>
      <button ref={menuRef} className="nav-row attention" onClick={() => { setMenu(undefined); remove(menu.project); }}>{t.removeProject}</button>
    </div>}
  </aside>;
}
