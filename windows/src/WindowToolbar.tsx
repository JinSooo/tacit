import { sidebarStyle } from "../../packages/tacit-ui/components/Chrome";
import { computed, View } from "nsh";
import { palette as c } from "./appearance";
import type { Project } from "./backendTypes";
import { invoke, onMac } from "./bridge";
import { captureMenu, captureNotice, changePause } from "./CaptureFooter";
import {
  back,
  canBack,
  collapsed,
  lang,
  select,
  settings,
  settingsRoute,
  status,
  t,
  target,
  toggleSidebar,
} from "./session";
import type { PageTools } from "./ui/pageTools";
import { titleHeight, captionWidth, sidebarWidth } from "./ui/layout";
import { panels, panelTitle } from "./settings/pages";
import { projectsByRecency } from "./Sidebar";
import { Button, Label, More, popup, Row, ServiceIcon, Tool, ToolbarGroup, type Items } from "./ui/Controls";
import { atMinimum, atMaximum, changeReadingSize } from "./ui/readingSize";
import { words } from "./words";

export function WindowToolbar(p: {
  projects: Project[];
  report: () => void;
  find: () => void;
  interrupted: boolean;
  title?: string;
  tools?: PageTools;
}) {
  const common = words(lang()),
    pause = changePause();
  const warning = computed(() => captureNotice(p.interrupted));
  function menu(): Items {
    if (settingsRoute()) return panels.map((id) => ({ label: panelTitle(id, lang()), onSelect: () => settings(id) }));
    return [
      { label: common.timeline, onSelect: () => select({ page: "timeline" }) },
      { type: "separator" },
      ...captureMenu(pause.run, target),
      { type: "separator" },
      { label: t("反馈问题", "Report an issue"), onSelect: p.report },
    ];
  }
  function projectMenu(): Items {
    const { recent, older } = projectsByRecency(p.projects);
    const item = (project: Project) => ({
      label: project.name,
      onSelect: () => select({ page: "project", id: project.id }),
    });
    return [...recent.map(item), older.length > 0 && { label: common.earlier, submenu: older.map(item) }];
  }
  const zoom = (): Items => [
    { label: t("放大文字", "Larger text"), disabled: atMaximum(), onSelect: () => changeReadingSize(1) },
    { label: t("缩小文字", "Smaller text"), disabled: atMinimum(), onSelect: () => changeReadingSize(-1) },
    { label: t("默认大小", "Default size"), disabled: atMinimum(), onSelect: () => changeReadingSize(0) },
  ];
  // Keep room for the three caption buttons provided by the parent HWND.
  return (
    <View
      testID="toolbar"
      style={{
        height: titleHeight(),
        flexDirection: "row",
        alignItems: "center",
        paddingLeft: onMac() && collapsed() ? 88 : 0,
        backgroundColor: collapsed() ? c().bg : "transparent",
      }}
    >
      {!collapsed() ? (
        <View
          style={{
            height: titleHeight(),
            width: sidebarWidth(),
            justifyContent: "center",
            ...sidebarStyle(),
          }}
          onPanStart={() => void invoke("drag_reader").catch(() => {})}
        >
          {!onMac() ? (
            <Row gap={8} style={{ paddingLeft: 24 }}>
              <ServiceIcon id="tacit" size={18} />
              <Label size={13} bold>Tacit</Label>
            </Row>
          ) : null}
        </View>
      ) : null}
      <View
        style={{
          flex: 1,
          height: titleHeight(),
          flexDirection: "row",
          alignItems: "center",
          paddingLeft: 8,
          paddingRight: onMac() ? 8 : captionWidth + 8,
          backgroundColor: c().bg,
        }}
      >
        <ToolbarGroup id="navigation-group">
          <Tool
            id="sidebar-toggle"
            icon="sidebar-simple"
            label={collapsed() ? common.showSidebar : common.hideSidebar}
            tip={(collapsed() ? common.showSidebar : common.hideSidebar) + (onMac() ? " (⌃⌘S)" : " (Ctrl+Shift+S)")}
            onPress={toggleSidebar}
            onMenu={() => {
              if (!settingsRoute()) popup(zoom());
            }}
          />
          {collapsed() && (!onMac() || settingsRoute()) ? (
            <More
              id="toolbar-menu"
              icon="list"
              items={menu}
              label={settingsRoute() ? common.settings : common.timeline}
            />
          ) : null}
          {canBack() && (!p.title || settingsRoute()?.sub || collapsed()) ? (
            <Tool icon="caret-left" id="back" label={common.back} onPress={back} />
          ) : null}
          {p.tools?.leading?.()}
        </ToolbarGroup>
        {p.title ? (
          <View style={{ marginLeft: 12, flexShrink: 1 }}>
            <Label bold size={14} lines={1}>
              {p.title}
            </Label>
          </View>
        ) : null}
        {collapsed() && (!settingsRoute() || status()?.pauseSaveWarning) && warning() ? (
          <Button
            id="toolbar-status"
            icon={warning()?.attention ? "warning" : "pause-circle"}
            label={warning()!.text}
            kind="quiet"
            disabled={pause.busy()}
            onPress={(event) => popup(captureMenu(pause.run, target), event)}
          />
        ) : null}
        <View
          style={{ flex: 1, minWidth: 16, height: titleHeight() }}
          onPanStart={() => void invoke("drag_reader").catch(() => {})}
          onContextMenu={(event) => {
            if (!settingsRoute()) popup(zoom(), event);
          }}
          onPress={(event) => {
            if (event.clickCount === 2) void invoke("maximize_reader").catch(() => {});
          }}
        />
        <Row gap={8}>
          {collapsed() && !settingsRoute() ? (
            <ToolbarGroup id="destinations">
              <Tool
                id="toolbar-search"
                icon="magnifying-glass"
                label={common.search}
                tip={common.search + (onMac() ? " (⌘F)" : " (Ctrl+F)")}
                onPress={p.find}
              />
              {p.projects.length ? (
                <More id="toolbar-projects" icon="folder" label={common.projects} items={projectMenu} />
              ) : null}
              <Tool id="toolbar-settings" icon="gear-six" label={common.settings} onPress={() => settings()} />
            </ToolbarGroup>
          ) : null}
          {p.tools?.trailing?.()}
        </Row>
      </View>
    </View>
  );
}
