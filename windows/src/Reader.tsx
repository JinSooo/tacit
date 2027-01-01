import { importing } from "./wechat-import/WeChatImport";
import { cutting } from "./segment-delete/SegmentCutSheet";
import { batch, cleanup, computed, effect, keymap, signal, View, type JSX } from "nsh";
import { api } from "./api";
import { palette as c } from "./appearance";
import type { Project } from "./backendTypes";
import { invoke } from "./bridge";
import { pairingExpired } from "./captureStatus";
import { shiftDay, toDayKey } from "./dates";
import { projectList } from "./projects/projectList";
import { RecentDeletionDialog } from "./RecentDeletionDialog";
import {
  changed,
  noteDay,
  timeline,
  toggleSidebar,
  back,
  canBack,
  canManage,
  collapsed,
  content,
  day,
  detailed,
  focus,
  generation,
  lang,
  notice,
  overlays,
  push,
  ready,
  route,
  searchFocus,
  select,
  settings,
  settingsRoute,
  status,
  t,
  withdrawal,
  type Route,
} from "./session";
import { SettingsPage, settingsTitle } from "./settings/SettingsPage";
import { Sidebar } from "./Sidebar";
import { selectDate } from "./timeline/Calendar";
import { NoteDialog } from "./timeline/NoteDialog";
import { WeekReview } from "./timeline/WeekReview";
import { Button, Failure, Hint, Label, Row, Tool } from "./ui/Controls";
import { changeReadingSize } from "./ui/readingSize";
import { read } from "./useResource";
import { toolbar, type PageTools } from "./ui/pageTools";
import { WindowToolbar } from "./WindowToolbar";
import { words } from "./words";

export type PageRoute = Exclude<Route, { page: "note" | "week" | "recentDeletion" }>;
function findRecords() {
  batch(() => {
    select({ page: "search" });
    searchFocus.update((value) => value + 1);
  });
}

function shortcuts() {
  const enabled = () => !cutting() && !importing() && !overlays().length && route() === content();
  const home = () => {
    select({ page: "timeline" });
    selectDate(toDayKey());
  };
  const previous = () => {
    if (canBack()) back();
    else if (detailed() && route().page === "timeline") {
      focus.set(undefined);
      detailed.set(false);
    }
  };
  const bindings: Record<string, () => void> = {
    "mod+shift+s": toggleSidebar,
    "mod+=": () => changeReadingSize(1),
    "mod+shift+=": () => changeReadingSize(1),
    "mod+-": () => changeReadingSize(-1),
    "mod+0": () => changeReadingSize(0),
    "mod+1": home,
    "mod+r": () => {
      if (route().page === "timeline") changed();
    },
    "mod+2": () => select({ page: "search" }),
    "mod+f": findRecords,
    "mod+n": () => {
      if (canManage() && !settingsRoute()) push({ page: "note", day: noteDay() });
    },
    "mod+,": () => settings(),
    "alt+left": previous,
    "mod+[": () => {
      if (canBack() || (detailed() && route().page === "timeline")) previous();
      else if (route().page === "timeline") selectDate(shiftDay(day(), -1));
    },
    "mod+]": () => {
      if (route().page === "timeline") selectDate(shiftDay(day(), 1));
    },
    "mod+t": () => {
      if (route().page === "timeline") selectDate(toDayKey());
    },
  };
  // Keep window shortcuts active while a field owns focus. Escape belongs
  // to the field first (e.g. search selection and input composition).
  const guarded = (run: () => void) => () => {
    if (enabled()) run();
  };
  cleanup(keymap.bind(Object.fromEntries(Object.entries(bindings).map(([key, run]) => [key, guarded(run)]))));
  function escape() {
    if (route().page === "timeline" && !detailed() && timeline().simple().escape()) return;
    if (detailed() && route().page === "timeline") {
      const view = timeline().detail();
      if (view.picked()) return view.picked.set(undefined);
      if (view.keyboard()) return view.keyboard.set(undefined);
      if (view.brush()) return view.brush.set(undefined);
    }
    previous();
  }
  effect(() => (enabled() ? keymap.bind({ escape }, { when: "notEditing" }) : undefined));
  const close = () => void invoke("close_reader_window").catch(() => {});
  cleanup(keymap.bind({ "mod+w": close }));
}

export function Reader(p: { render: (page: PageRoute, projects: () => Project[]) => JSX.Element; report: () => void }) {
  const tools = signal<PageTools>();
  const projectData = projectList(),
    projects = computed(() => projectData.value() ?? []);
  effect(() => {
    const current = route(),
      items = projectData.value();
    if (
      current.page === "project" &&
      ready() &&
      items &&
      !projectData.busy() &&
      !projectData.error() &&
      !items.some((p) => p.id === current.id)
    )
      select({ page: "timeline" });
  });
  const service = read(api.serviceStatus, { enabled: ready, key: () => String(generation()), interval: 60000 });
  const count = computed(() => service.value()?.agent_reads_today);
  effect(() => {
    const current = count();
    if (current && !collapsed()) void api.readsShown(toDayKey(), String(generation()), current).catch(() => {});
  });
  const title = computed(() => {
    const page = content(),
      common = words(lang());
    const name =
      page.page === "project"
        ? projects().find((project) => project.id === page.id)?.name
        : page.page === "settings"
          ? settingsTitle(page)
          : page.page === "search"
            ? common.search
            : page.page === "timeline"
              ? common.timeline
              : page.page === "task"
                ? t("事项", "Task")
                : page.page === "pending"
                  ? t("待确认", "To confirm")
                  : t("原始记录", "Original");
    return name ? name + " · Tacit" : "Tacit";
  });
  effect(() => {
    void invoke("set_reader_title", { title: title() }).catch(() => {});
  });
  shortcuts();
  function dialog(value: Route) {
    if (value.page === "note") return <NoteDialog day={value.day} />;
    if (value.page === "week") return <WeekReview day={value.day} />;
    if (value.page === "recentDeletion") return <RecentDeletionDialog generation={value.generation} />;
    return null;
  }
  const expired = computed(() => pairingExpired(status()?.remote));
  const inSettings = computed(() => !!settingsRoute());
  const settingsFront = computed(() => content().page === "settings");
  function page(value: PageRoute) {
    withdrawal();
    lang();
    if (value.page !== "settings" && expired())
      return (
        <View style={{ padding: 32, gap: 12 }}>
          <Hint danger>{words(lang()).pairingExpired}</Hint>
          <Button label={words(lang()).openBackend} onPress={() => settings("devices", { page: "backend" })} />
        </View>
      );
    return p.render(value, projects);
  }
  return (
    <View style={{ flex: 1, backgroundColor: c().bg }}>
      <WindowToolbar
        projects={projects()}
        report={p.report}
        find={findRecords}
        interrupted={!!service.error()}
        tools={tools()}
        title={settingsFront() ? settingsTitle(settingsRoute()!) : undefined}
      />
      <View style={{ flex: 1, flexDirection: "row" }}>
        {!collapsed() ? <Sidebar projects={projects()} reads={count()} report={p.report} /> : null}
        <View style={{ flex: 1 }}>
          {notice() ? (
            <Row style={{ paddingHorizontal: 22, paddingBottom: 8 }}>
              <Label tone="accent" flex={1}>
                {notice()}
              </Label>
              <Tool icon="x" label={t("关闭", "Dismiss")} onPress={() => notice.set("")} />
            </Row>
          ) : null}
          {content().page === "project" && projectData.error() ? (
            <Failure error={projectData.error()} retry={projectData.reload} />
          ) : null}
          {inSettings() ? <SettingsPage /> : null}
          <toolbar.Provider value={tools}>{!settingsFront() ? page(content() as PageRoute) : null}</toolbar.Provider>
        </View>
      </View>
      {dialog(route())}
    </View>
  );
}
