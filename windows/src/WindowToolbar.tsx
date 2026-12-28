import { useState, type MouseEvent, type ReactNode } from "react";
import { CaretLeftIcon, FolderIcon, GearSixIcon, MagnifyingGlassIcon, SidebarSimpleIcon } from "@phosphor-icons/react";
import { EnsoMark } from "./ui/EnsoMark";
import { changeReadingSize, readingSizeLimits } from "./ui/readingSize";
import { MenuButton, MenuHeading, MenuItem, useContextMenu } from "./ui/Menu";
import type { ToolbarSlots } from "./ui/Toolbar";
import type { Project } from "./backendTypes";
import { CaptureMenu, captureNotice, type CaptureActions } from "./CaptureFooter";
import type { Lang } from "./i18n";
import { SettingsPicker } from "./settings/navigation";
import type { Panel } from "./settings/pages";
import { projectsByRecency, type Route } from "./Sidebar";
import { words } from "./words";

/**
 * The window's title bar: the sidebar button, the controls of the page in front (`ToolbarItems`) and, while the sidebar
 * is hidden, what it would offer.
 */
export function WindowToolbar({ lang, collapsed, toggle, back, go, findRecords, projects, capture, settings, slots, preloadSettings }: {
  findRecords: () => void;
  preloadSettings?: () => void;
  lang: Lang; collapsed: boolean; toggle: () => void; back?: ReactNode; go: (route: Route) => void; projects: Project[];
  capture: CaptureActions; settings?: { panel: Panel; title?: string; returnLabel: string; select: (panel: Panel) => void; back: () => void };
  slots: (slots: ToolbarSlots) => void;
}) {
  const t = words(lang);
  const sidebarLabel = collapsed ? t.showSidebar : t.hideSidebar;
  const [found, setFound] = useState<ToolbarSlots>({ leading: null, trailing: null, settings: null });
  const slot = (place: keyof ToolbarSlots) => (element: HTMLDivElement | null) => {
    if (!element || found[place] === element) return;
    found[place] = element;
    setFound({ ...found });
    slots({ ...found });
  };
  const notice = captureNotice(capture, lang);
  const { recent, older } = projectsByRecency(projects);
  const projectItem = (project: Project) => <MenuItem key={project.id} onSelect={() => go({ page: "project", id: project.id })}>{project.name}</MenuItem>;

  const zoom = useContextMenu(lang === "zh" ? "阅读字号" : "Reading size");
  const openZoom = (event: MouseEvent<HTMLElement>) => {
    if (settings || event.defaultPrevented) return;
    if (event.currentTarget.tagName === "BUTTON" || (event.target as Element).hasAttribute("data-tauri-drag-region")) {
      zoom.open(event, <ReadingSizeItems lang={lang} />);
    }
  };

  return <header className="window-toolbar" data-tauri-drag-region onContextMenu={openZoom}>
    {!collapsed && <div className="toolbar-brand" aria-hidden><EnsoMark size={20} />Tacit</div>}
    <div className="toolbar-main" data-tauri-drag-region>
      <div className="toolbar-side" data-tauri-drag-region>
        <button type="button" className="icon-button sidebar-toggle" aria-label={sidebarLabel} aria-expanded={!collapsed} aria-keyshortcuts="Control+Shift+S"
          title={sidebarLabel + " (Ctrl+Shift+S)"} onClick={toggle} onContextMenu={openZoom}>
          <SidebarSimpleIcon size={18} aria-hidden />
        </button>
        {!settings && zoom.menu}
      </div>
      {back}
      {settings && (collapsed && !back ? <>
        <button type="button" className="icon-button settings-back" aria-label={settings.returnLabel} title={settings.returnLabel} onClick={settings.back}>
          <CaretLeftIcon size={18} aria-hidden />
        </button>
      </> : settings.title && <h1 className="toolbar-title">{settings.title}</h1>)}
      {collapsed && (!settings || capture.snapshot?.pauseSaveWarning) && notice && <CaptureMenu {...capture} lang={lang} label={notice.text} className="capture-notice" icon={<>
        <i className="capture-dot" data-tone={notice.attention ? "attention" : undefined} aria-hidden />{notice.text}</>} />}
      <div className="toolbar-slot" ref={slot("leading")} hidden={!!settings} data-tauri-drag-region />
      <span className="toolbar-space" data-tauri-drag-region aria-hidden />
      <div className="toolbar-slot" ref={slot("trailing")} hidden={!!settings} data-tauri-drag-region />
      <div className="toolbar-slot" ref={slot("settings")} hidden={!settings} data-tauri-drag-region />
      {collapsed && settings && <SettingsPicker lang={lang} panel={settings.panel} select={settings.select} />}
      {collapsed && !settings && <div className="toolbar-slot">
        <button type="button" className="icon-button" aria-label={t.search} aria-keyshortcuts="Control+F" title={t.search + " (Ctrl+F)"} onClick={findRecords}>
          <MagnifyingGlassIcon size={18} aria-hidden />
        </button>
        {projects.length > 0 && <MenuButton label={t.projects} icon={<FolderIcon size={18} aria-hidden />}>
          {recent.map(projectItem)}
          {older.length > 0 && <><MenuHeading>{t.earlier}</MenuHeading>{older.map(projectItem)}</>}
        </MenuButton>}
        <button type="button" className="icon-button settings-entry" aria-label={t.settings} title={t.settings}
          onPointerEnter={preloadSettings} onFocus={preloadSettings} onClick={() => go({ page: "settings" })}>
          <GearSixIcon size={18} aria-hidden />
        </button>
      </div>}
    </div>
  </header>;
}

function ReadingSizeItems({ lang }: { lang: Lang }) {
  const { smallest, largest } = readingSizeLimits();
  const zh = lang === "zh";
  return <>
    <MenuItem hint="Ctrl++" disabled={largest} onSelect={() => changeReadingSize(1)}>{zh ? "放大" : "Zoom in"}</MenuItem>
    <MenuItem hint="Ctrl+−" disabled={smallest} onSelect={() => changeReadingSize(-1)}>{zh ? "缩小" : "Zoom out"}</MenuItem>
    <MenuItem hint="Ctrl+0" disabled={smallest} onSelect={() => changeReadingSize(0)}>{zh ? "实际大小" : "Actual size"}</MenuItem>
  </>;
}
