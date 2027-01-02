import { computed, Scroll, signal, View } from "nsh";
import { sidebarStyle } from "../../packages/tacit-ui/components/Chrome";
import { palette as c, preference, remember } from "./appearance";
import type { Project } from "./backendTypes";
import { CaptureFooter } from "./CaptureFooter";
import { projectMenu } from "./projects/ProjectActions";
import { closeSettings, lang, primary, select, settings, settingsOrigin, settingsRoute, t } from "./session";
import { panels, panelTitle, type Panel } from "./settings/pages";
import { Icon, Label, popup, Row, Stack, Tip, type Glyph, type Items } from "./ui/Controls";
import { words } from "./words";
import { sidebarWidth } from "./ui/layout";
const symbols: Record<Panel, Glyph> = {
  general: "sliders-horizontal",
  sources: "database",
  ai: "sparkle",
  devices: "globe",
  privacy: "shield-check",
  advanced: "wrench",
};
/** Projects without activity for a week go under "Earlier" and come back with new activity. */
export function projectsByRecency(projects: Project[], now = Date.now()) {
  const since = now - 7 * 24 * 60 * 60 * 1000;
  return {
    recent: projects.filter((project) => (project.last_ms ?? now) >= since),
    older: projects.filter((project) => (project.last_ms ?? now) < since),
  };
}

function Nav(p: {
  label: string;
  id: string;
  icon: Glyph;
  selected?: boolean;
  muted?: boolean;
  press: () => void;
  tip?: string;
  items?: () => Items;
}) {
  return (
    <View
      testID={p.id}
      role="button"
      focusable
      accessibilityLabel={p.label}
      accessibilityState={{ selected: p.selected }}
      tooltip={p.tip ? <Tip label={p.tip} /> : undefined}
      onPress={p.press}
      onContextMenu={(event) => {
        if (p.items) popup(p.items(), event);
      }}
      style={{
        paddingHorizontal: 9,
        height: 34,
        borderRadius: 8,
        flexDirection: "row",
        alignItems: "center",
        gap: 9,
        backgroundColor: p.selected ? c().selected : "transparent",
      }}
      hoverStyle={{ backgroundColor: p.selected ? c().selected : c().wash }}
      pressedStyle={{ backgroundColor: c().pressed }}
      focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2 }}
    >
      <Icon name={p.icon} size={16} color={p.selected ? c().accent : c().muted} />
      <Label flex={1} size={13} tone={p.muted ? "muted" : "ink"} lines={1} bold={p.selected}>
        {p.label}
      </Label>
    </View>
  );
}
export function Sidebar(p: { projects: Project[]; reads?: number; report: () => void }) {
  const common = words(lang()),
    earlier = signal(false);
  const overGroup = signal(false);
  const groups = computed(() => projectsByRecency(p.projects));
  const open = computed(() => preference("tacit.projects") !== "false");
  const selected = computed(() => {
    const page = primary();
    return page.page === "project" ? page.id : undefined;
  });
  const returnLabel = computed(() => {
    const page = settingsOrigin();
    switch (page.page) {
      case "timeline": return common.timeline;
      case "search": return common.search;
      case "project": return p.projects.find((project) => project.id === page.id)?.name ?? t("项目", "Project");
      case "task": return t("事项", "Task");
      case "record": return t("原始记录", "Original");
      case "pending": return t("待确认", "To confirm");
      default: return "Tacit";
    }
  });
  const expanded = () => earlier() || groups().older.some((project) => project.id === selected());
  function Section(q: { list: Project[] }) {
    return (
      <View style={{ gap: 2 }}>
        <Each of={q.list} key={(project) => project.id}>
          {(project) => (
            <Nav
              id={"nav-" + project().id}
              label={project().name}
              icon={project().confirmed === false || project().confirmed === 0 ? "folder-dashed" : "folder"}
              selected={project().id === selected()}
              tip={
                project().confirmed === false || project().confirmed === 0
                  ? common.unconfirmedProject(project().name)
                  : project().name
              }
              items={() => projectMenu(project(), p.projects)}
              press={() => select({ page: "project", id: project().id })}
            />
          )}
        </Each>
      </View>
    );
  }
  return (
    <View
      testID="sidebar"
      style={{
        width: sidebarWidth(),
        ...sidebarStyle(),
        paddingHorizontal: 16,
        paddingTop: 1,
        paddingBottom: 8,
        gap: 8,
      }}
    >
      <Scroll style={{ flex: 1 }} contentStyle={{ gap: 2, paddingBottom: 4 }}>
        {settingsRoute() ? (
          <Stack gap={2}>
            <View style={{ paddingBottom: 13 }}>
              <Nav
                id="leave-settings"
                icon="caret-left"
                label={common.returnToPage(returnLabel())}
                tip={common.returnToPage(returnLabel())}
                press={closeSettings}
              />
            </View>
            <Each of={panels}>
              {(id) => (
                <Nav
                  id={"nav-" + id()}
                  label={panelTitle(id(), lang())}
                  icon={symbols[id()]}
                  selected={settingsRoute()?.panel === id()}
                  press={() => settings(id())}
                />
              )}
            </Each>
          </Stack>
        ) : (
          <Stack gap={2}>
            <Nav
              id="nav-timeline"
              label={common.timeline}
              icon="clock-counter-clockwise"
              selected={primary().page === "timeline"}
              press={() => select({ page: "timeline" })}
            />
            <Nav
              id="nav-search"
              label={common.search}
              icon="magnifying-glass"
              selected={primary().page === "search"}
              press={() => select({ page: "search" })}
            />
            {p.projects.length ? (
              <View style={{ paddingTop: 8 }}>
                <View
                  testID="nav-projects"
                  role="button"
                  focusable
                  accessibilityLabel={common.projects}
                  accessibilityState={{ expanded: open() }}
                  onMouseEnter={() => overGroup.set(true)}
                  onMouseLeave={() => overGroup.set(false)}
                  onPress={() => remember("tacit.projects", String(!open()))}
                  style={{ marginHorizontal: -2, height: 24, justifyContent: "center", borderRadius: 8 }}
                  focusVisibleStyle={{ outlineColor: c().accent, outlineWidth: 2 }}
                >
                  <Row gap={8}>
                    <Label size={12} bold tone={overGroup() ? "ink" : "muted"}>
                      {common.projects}
                    </Label>
                    <View style={{ opacity: !open() || overGroup() ? 1 : 0 }}>
                      <Icon name={open() ? "caret-down" : "caret-right"} size={12} color={c().muted} />
                    </View>
                  </Row>
                </View>
                {open() ? <Section list={groups().recent} /> : null}
                {open() && groups().older.length ? (
                  <Stack gap={2}>
                    <Nav
                      id="nav-earlier"
                      muted
                      label={common.earlier}
                      icon={expanded() ? "caret-down" : "caret-right"}
                      press={() => earlier.set(!expanded())}
                    />
                    {expanded() ? <Section list={groups().older} /> : null}
                  </Stack>
                ) : null}
              </View>
            ) : null}
          </Stack>
        )}
      </Scroll>
      <CaptureFooter reads={p.reads} report={p.report} />
    </View>
  );
}
