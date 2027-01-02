import "unicode-segmenter/intl-polyfill";
import { batch, cleanup, effect, host, mount, signal } from "nsh";
import { connect, invoke, listen } from "./src/bridge";
import { observeImports } from "./src/media/MacMedia";
import { Root } from "./src/main";
import type { ReaderStartup } from "./src/session";
import { ServiceDialog } from "./src/MacDialogs";
import {
  back, canBack, changed, changeDay, closeSettings, content, day, detailed, focus,
  generation, lang, link, noteDay, overlays, primary, push, route, search, searchFocus,
  select, settings, settingsRoute, target, timeline, positions, scrollMark,
  toggleSidebar, searchSource, openFromDesktop,
} from "./src/session";
import { shiftDay, toDayKey } from "./src/dates";
import type { Lane } from "./src/day/lanes";
import type { Panel, Subpage } from "./src/settings/pages";

type Location = {
  page: "timeline" | "search" | "settings" | "project" | "record" | "task" | "pending" | "back";
  id?: string; date?: string; detailed?: boolean; record?: string;
  group?: Panel; sub?: Subpage; query?: string; find?: boolean; source?: string;
  sequence?: number;
};

type Place = {
  day: string; detailed: boolean; simpleY: number; detailY: number; device?: string; source?: Lane;
  open?: string; block?: string; selected?: string; id?: string; recordY?: number; conversationY?: number;
};

function bookmark(): Place {
  scrollMark();
  const active = content(), view = timeline(), detail = view.detail(), simple = view.simple();
  const id = active.page === "record" && !active.mark && !active.project && !active.origin ? active.id : undefined;
  return {
    day: day(), detailed: detailed(), simpleY: simple.offset, detailY: detail.offset,
    device: view.device(), source: detail.source(), open: simple.open(),
    block: detail.picked()?.block, selected: detail.picked()?.record, id,
    recordY: id ? positions.get("record/" + id) : undefined,
    conversationY: id ? positions.get("conversation/" + id) : undefined,
  };
}

function restore(place: Place, initial: Location) {
  if (initial.page === "record" && initial.id === place.id) {
    changeDay(place.day);
    detailed.set(place.detailed);
  }
  if (initial.page === "timeline" || initial.page === "record") {
    if (day() !== place.day) return;
    const view = timeline(), detail = view.detail(), simple = view.simple();
    view.device.set(place.device);
    simple.offset = place.simpleY;
    simple.open.set(place.open);
    detail.offset = place.detailY;
    detail.source.set(place.source);
    if (place.block) detail.picked.set({ block: place.block, record: place.selected });
  }
  if (place.id && initial.id === place.id) {
    if (place.recordY) positions.set("record/" + place.id, place.recordY);
    if (place.conversationY) positions.set("conversation/" + place.id, place.conversationY);
  }
}

let sequence = 0;
function open(value: Location) {
  if (value.sequence != null) sequence = value.sequence;
  batch(() => {
    switch (value.page) {
      case "timeline":
        select({ page: "timeline" });
        changeDay(value.date ?? toDayKey());
        detailed.set(!!value.detailed);
        focus.set(value.record ? { day: day(), record: value.record } : undefined);
        break;
      case "project":
        if (value.id) link({ page: value.page, id: value.id });
        break;
      case "record":
      case "task":
        if (value.id) {
          openFromDesktop(value.page, value.id);
          if (value.date) { changeDay(value.date); detailed.set(!!value.detailed); }
        }
        break;
      case "settings": settings(value.group, value.sub); break;
      case "search":
        select({ page: "search" });
        if (value.source) return searchSource(value.source);
        if (value.query != null) search.update(previous => ({ ...previous, query: value.query! }));
        if (value.find) searchFocus.update(n => n + 1);
        break;
      case "pending": target({ page: "pending" }); break;
      case "back": if (canBack()) back(); else closeSettings(); break;
    }
  });
}

function Desktop() {
  if (host.params.form) return ServiceDialog(host.params);
  const panel = host.params.panel === true;
  const root = Root({
    panel,
    startup: host.params.startup as unknown as ReaderStartup,
    openInitial: panel ? undefined : () => {
      const initial = host.params.location as unknown as Location | undefined;
      if (!initial) return;
      open(initial);
      if (host.params.place) restore(host.params.place as unknown as Place, initial);
    },
  });
  if (!panel) {
    observeImports();
    cleanup(listen<Location>("mac-location", open));
    const epoch = signal(0);
    cleanup(listen<{ remove: boolean; epoch: number }>("mac-refresh", update =>
      batch(() => { epoch.set(update.epoch); changed(update.remove); })));
    cleanup(listen<number>("mac-delete-recent", generation => {
      if (!overlays().length && route() === content()) target({ page: "recentDeletion", generation });
    }));
    cleanup(listen<number>("mac-turn-day", step => {
      if (overlays().length) return;
      if (step < 0 && canBack()) return back();
      if (route().page === "timeline") {
        const date = step ? shiftDay(day(), step) : toDayKey();
        if (date <= toDayKey()) changeDay(date);
      }
    }));
    cleanup(listen("mac-sidebar", toggleSidebar));
    cleanup(listen("mac-note", () => {
      if (!settingsRoute() && !overlays().length) push({ page: "note", day: noteDay() });
    }));
    void invoke("mac_ready").catch(() => {});
    effect(() => {
      const base = primary(), active = content(), prefs = settingsRoute();
      const state = {
        base: base.page, project: base.page === "project" ? base.id : undefined,
        page: active.page, group: prefs?.panel, sub: prefs?.sub,
        date: day(), detailed: detailed(), modal: !!overlays().length || route() !== active,
        id: active.page === "record" || active.page === "task" ? active.id : undefined,
        place: bookmark(), sequence, epoch: epoch(), generation: generation(), language: lang(),
      };
      void invoke("reader_state", state).catch(() => {});
    });
  }
  return root;
}
connect(host);
mount(Desktop);
