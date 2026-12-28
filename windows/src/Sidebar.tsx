import { useState, type ReactNode } from "react";
import { CaretRightIcon, ClockCounterClockwiseIcon, FolderDashedIcon, FolderIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { useContextMenu } from "./ui/Menu";
import type { Project } from "./backendTypes";
import type { Lang } from "./i18n";
import { SettingsNavigation } from "./settings/navigation";
import type { Panel, Subpage } from "./settings/pages";
import { words } from "./words";

export type Route =
  | { page: "timeline" | "search" }
  | { page: "settings"; panel?: Panel; open?: Subpage }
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

/** Projects without activity for a week go under "Earlier" and come back with new activity. */
export function projectsByRecency(projects: Project[], now = Date.now()) {
  const since = now - 7 * 24 * 60 * 60 * 1000;
  return {
    recent: projects.filter(project => (project.last_ms ?? now) >= since),
    older: projects.filter(project => (project.last_ms ?? now) < since),
  };
}

export function Sidebar({ route, go, projects, lang, settings, projectMenu, footer }: {
  route: Route; go: (route: Route) => void; projects: Project[]; lang: Lang; footer?: ReactNode;
  settings?: { panel: Panel; select: (panel: Panel) => void; back: () => void; returnLabel: string };
  /** The menu items for a project, shown on right-click. */
  projectMenu?: (project: Project) => ReactNode;
}) {
  const t = words(lang);
  const [open, setOpen] = usePreference("tacit.projects", true);
  const [earlierExpanded, setEarlierOpen] = useState(false);
  const context = useContextMenu(t.more);
  const { recent, older } = projectsByRecency(projects);
  const earlierOpen = earlierExpanded || older.some(project => route.page === "project" && project.id === route.id);
  const projectRow = (project: Project) => {
    const provisional = project.confirmed === false || project.confirmed === 0;
    const Folder = provisional ? FolderDashedIcon : FolderIcon;
    return <button key={project.id} type="button" className="nav-row project-nav"
      aria-current={route.page === "project" && route.id === project.id ? "page" : undefined}
      aria-description={provisional ? t.unconfirmedProjectStatus : undefined}
      title={provisional ? t.unconfirmedProject(project.name) : project.name}
      onClick={() => go({ page: "project", id: project.id })}
      onContextMenu={event => { if (projectMenu) context.open(event, projectMenu(project)); }}>
      <Folder size={16} aria-hidden /><span>{project.name}</span>
    </button>;
  };

  return <aside className="sidebar">
    {settings ? <SettingsNavigation lang={lang} {...settings} /> : <nav className="navigation" aria-label={t.navigation}>
      <button type="button" className="nav-row" aria-current={route.page === "timeline" ? "page" : undefined} onClick={() => go({ page: "timeline" })}>
        <ClockCounterClockwiseIcon size={16} aria-hidden />{t.timeline}
      </button>
      <button type="button" className="nav-row" aria-current={route.page === "search" ? "page" : undefined} onClick={() => go({ page: "search" })}>
        <MagnifyingGlassIcon size={16} aria-hidden />{t.search}
      </button>
      {projects.length > 0 && <div className="project-group">
        <button type="button" className="nav-row sidebar-group" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span>{t.projects}</span><CaretRightIcon size={12} className={open ? "down" : ""} aria-hidden />
          {projects.length > 1 && <i className="paper-stack" aria-hidden />}
        </button>
        {open && <>
          {recent.map(projectRow)}
          {older.length > 0 && <button type="button" className="nav-row sidebar-earlier" aria-expanded={earlierOpen} onClick={() => setEarlierOpen(!earlierExpanded)}>
            <CaretRightIcon size={16} className={earlierOpen ? "down" : ""} aria-hidden /><span>{t.earlier}</span>
            {older.length > 1 && <i className="paper-stack" aria-hidden />}
          </button>}
          {earlierOpen && older.map(projectRow)}
        </>}
      </div>}
    </nav>}
    {footer}
    {context.menu}
  </aside>;
}
