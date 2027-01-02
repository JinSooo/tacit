import { batch, cleanup, computed, effect, signal, untracked } from "nsh";
import { timelinePlace, type TimelinePlace } from "./day/place";
import type { JSX, Signal } from "nsh";
import { api } from "./api";
import {
  applyAppearance,
  loadPreferences,
  preference,
  remember,
  setInstallationAppearance,
  watchPreferences,
} from "./appearance";
import type { StatusSnapshot, TimelineFocus } from "./backendTypes";
import { invoke, listen, onMac } from "./bridge";
import { toDayKey } from "./dates";
import { detectLang } from "./i18n";
import { canDeleteRecentRecords } from "./panel/access";
import type { WindowTarget } from "./panel/target";
import type { DecisionAnchor } from "./projects/decisionEvidence";
import { noteReload } from "./report/pageReloads";
import type { AskTurn } from "./search/AskAnswer";
import type { PassageFocus } from "./search/focus";
import type { QuoteMarkLink } from "./search/quoteMarks";
import {
  clearCutResources,
  confirmCutWithdrawal,
  withdrawCutOwners,
  type CutWithdrawal,
} from "./segment-delete/withdrawal";
import { rememberSettingsPanel, settingsPanel, type Panel, type Subpage } from "./settings/pages";
import type { LanguagePreference, LocalSettings } from "./settingsTypes";
import { readerFocused, visible } from "./useResource";

export type Primary =
  | { page: "timeline"; linked?: TimelinePlace }
  | { page: "search" }
  | { page: "project"; id: string };
export type Route =
  | Primary
  | { page: "settings"; panel: Panel; sub?: Subpage; update?: boolean }
  | { page: "task"; id: string; facts?: boolean; anchor?: DecisionAnchor }
  | { page: "record"; id: string; passage?: PassageFocus; mark?: QuoteMarkLink; saved?: { id: string; generation: number }; project?: string; origin?: string }
  | { page: "week"; day: string }
  | { page: "pending" }
  | { page: "recentDeletion"; generation: number }
  | { page: "note"; day: string };

export type Link = { page: "day"; date: string; record: string | null } | { page: "task" | "project" | "record"; id: string };
const stack = signal<Route[]>([{ page: "timeline" }]);
export const route = computed(() => stack().at(-1)!);
export const content = computed(
  () => stack().findLast((value) => value.page !== "recentDeletion" && value.page !== "week" && value.page !== "note")!,
);
export const primary = computed(() => stack()[0] as Primary);
// Keep the name next to the back arrow in sync with closeSettings,
// including when the user entered settings from an open original.
export const settingsOrigin = computed(() => {
  const routes = stack();
  const first = routes.findIndex((value) => value.page === "settings");
  return first > 0 ? routes[first - 1] : primary();
});
export const settingsLayers = computed(() => stack().filter((item) => item.page === "settings"));
export const settingsRoute = computed(() => settingsLayers().at(-1));
export const canBack = computed(() => stack().length > 1);
const rootDay = timelinePlace();
// A search hit opens a separate day. Back returns to the exact previous
// result, leaving the day, filters and inspector in the timeline alone.
export const timeline = computed(() => {
  const entry = stack().findLast((v) => v.page === "timeline");
  return (entry?.page === "timeline" && entry.linked) || rootDay;
});
export const noteDay = () => (timeline() !== rootDay || content().page === "timeline" ? day() : toDayKey());
function field<T>(get: (view: TimelinePlace) => Signal<T>): Signal<T> {
  return Object.assign(
    computed(() => get(timeline())()),
    {
      set: (value: T) => get(timeline()).set(value),
      update: (change: (before: T) => T) => get(timeline()).update(change),
    },
  );
}
export const day = field((view) => view.date);
export const detailed = field((view) => view.detailed);
export const focus = field((view) => view.focus);
export const dayDevice = field((view) => view.device);
export function changeDay(date: string) {
  batch(() => timeline().change(date));
}
export const todayKey = signal(toDayKey());
// Only the day that was following today advances. A search hit or an
// earlier day chosen for reading stays on the requested date.
export function refreshDay(next = toDayKey()) {
  const prev = todayKey();
  if (next === prev) return;
  batch(() => {
    todayKey.set(next);
    if (rootDay.date() === prev) rootDay.change(next);
  });
}
export const local = signal<LocalSettings & { firstWeekday?: number | null }>();
export const status = signal<StatusSnapshot>();
export const failed = signal(false);
export const locked = signal(false);
export const ready = computed(() => status()?.hub.state === "running");
export const generation = computed(() => status()?.remote?.generation ?? 0);
export const remote = computed(() => status()?.remote?.mode === "remote");
export const offline = computed(
  () => remote() && (!status()?.remote?.channel || status()?.remote?.channel?.kind === "offline"),
);
export const admin = computed(() => !remote() || status()?.remote?.role === "admin");
export const canManage = computed(
  () =>
    ready() && admin() && !status()?.remote?.binding_error && !status()?.remote?.frozen && !status()?.remote?.switching,
);
export const canEdit = computed(() => canManage() && (!remote() || status()?.remote?.channel?.kind === "direct"));
export const canQuote = computed(
  () =>
    ready() &&
    !offline() &&
    !status()?.remote?.binding_error &&
    !status()?.remote?.frozen &&
    status()?.remote?.role !== "collect",
);
export const canForget = computed(() => canDeleteRecentRecords(status()));
export const lang = computed(() => {
  const stored = local()?.language;
  return stored && stored !== "auto" ? stored : detectLang(status()?.lang);
});
export const t = (zh: string, en: string) => (lang() === "zh" ? zh : en);
export const collapsed = computed(() => preference("tacit.sidebarCollapsed") === "true");
export const toggleSidebar = () => remember("tacit.sidebarCollapsed", String(!collapsed()));
export const revision = signal(0);
export const withdrawal = signal(0);
export const searchFocus = signal(0);
export const notice = signal("");
export const positions = new Map<string, number>();
// The embedded Mac window is destroyed on close. Notify its in-memory
// bookmark at most once per 100 ms, never on every scroll callback.
export const scrollMark = signal(0);
let pendingMark = false;
export function movedReader() {
  if (!onMac() || pendingMark) return;
  pendingMark = true;
  setTimeout(() => {
    pendingMark = false;
    scrollMark.update(n => n + 1);
  }, 100);
}
export function rememberOffset(key: string, y: number) {
  movedReader();
  positions.delete(key);
  if (y > 0) positions.set(key, y);
  if (positions.size > 128) positions.delete(positions.keys().next().value!);
}
function newProjectPlace() {
  return { active: signal<string>(), story: signal<string>(), progress: signal<string>(), depth: 0 };
}
const projects = new Map<string, ReturnType<typeof newProjectPlace>>();
export function projectPosition(id: string) {
  const place = projects.get(id) ?? newProjectPlace();
  projects.delete(id);
  projects.set(id, place);
  if (projects.size > 24) projects.delete(projects.keys().next().value!);
  return place;
}

const blankSearch = { query: "", source: "", from: "", to: "", project: "", marked: false, excerpts: false };
export const search = signal(blankSearch);
// One in-memory position, for the current search only. Keep identifiers and
// pagination depth, never old pages, snippets or answers, in this bookmark.
let searchBookmark: { key: string; depth: number; offset: number; preferLive: boolean; selected?: string } | undefined;
export function searchPosition(key: string) {
  if (searchBookmark?.key !== key) searchBookmark = { key, depth: 1, offset: 0, preferLive: false };
  return searchBookmark;
}
export const searchExpansion = signal<{ key: string; item: string; matches: Set<string> }>();
export const recentSearches = signal<string[]>([]);
export const answers = signal<{ key: string; turns: AskTurn[] }>();
export function searchSource(source: string) {
  batch(() => {
    search.set({ ...blankSearch, source });
    select({ page: "search" });
    searchFocus.update((n) => n + 1);
  });
}
export function rememberSearch(query: string) {
  if (query)
    recentSearches.update((previous) =>
      [query, ...previous.filter((text, i) => text !== query && (i !== 0 || !query.startsWith(text)))].slice(0, 6),
    );
}
export function openSearchResult(value: TimelineFocus) {
  push({ page: "timeline", linked: timelinePlace(value) });
}
type Overlay = { render: () => JSX.Element; allowed?: () => boolean };
export const overlays = signal<Overlay[]>([]);
export function present(render: () => JSX.Element, allowed?: () => boolean) {
  if (locked() || (allowed && !allowed())) return;
  overlays.update((list) => [...list, { render, allowed }]);
}
export function dismiss() {
  overlays.update((list) => list.slice(0, -1));
}
export function back() {
  if (overlays().length) return dismiss();
  if (canBack()) stack.update((list) => list.slice(0, -1));
}
export function select(page: Primary) {
  batch(() => {
    overlays.set([]);
    if (page.page === "timeline") {
      rootDay.detailed.set(false);
      rootDay.focus.set(undefined);
    }
    stack.set([page]);
    notice.set("");
  });
}
export function push(page: Route) {
  batch(() => {
    overlays.set([]);
    stack.update((list) => [...list, page]);
    notice.set("");
  });
}
export function closeSettings() {
  const index = stack().findIndex((value) => value.page === "settings");
  if (index > 0)
    batch(() => {
      overlays.set([]);
      stack.set(stack().slice(0, index));
      notice.set("");
    });
}
export function settings(panel = settingsPanel(), sub?: Subpage, update = false) {
  const list = stack(),
    index = list.findIndex((item) => item.page === "settings");
  const base = index === -1 ? list : list.slice(0, index);
  const root = { page: "settings", panel, update } as const;
  batch(() => {
    rememberSettingsPanel(panel);
    overlays.set([]);
    stack.set([...base, root, ...(sub ? [{ ...root, sub }] : [])]);
  });
}
export function subpage(sub: Subpage) {
  const current = settingsRoute();
  if (current) push({ page: "settings", panel: current.panel, sub });
}
export function location(target: TimelineFocus) {
  batch(() => {
    select({ page: "timeline" });
    changeDay(target.day);
    if (target.record || target.segment) rootDay.reset();
    focus.set(target);
    detailed.set(!!target.record);
  });
}
export async function setLanguage(value: LanguagePreference) {
  await api.setLanguage(value);
  local.update((prev) => prev && { ...prev, language: value });
}

function discard(reset = false, keepPosition = false) {
  overlays.set([]);
  notice.set("");
  search.set(blankSearch);
  searchBookmark = undefined;
  searchExpansion.set(undefined);
  recentSearches.set([]);
  answers.set(undefined);
  rootDay.reset(keepPosition);
  for (const page of stack()) if (page.page === "timeline") page.linked?.reset(keepPosition);
  if (!keepPosition) {
    positions.clear();
    projects.clear();
  }
  withdrawal.update((n) => n + 1);
  clearCutResources();
  if (reset) {
    stack.set([{ page: "timeline" }]);
    changeDay(toDayKey());
    detailed.set(false);
  }
}
export function changed(remove = false) {
  batch(() => {
    if (remove) discard();
    revision.update((n) => n + 1);
  });
  noteReload(remove ? "clear.own_edit" : "refresh.content");
}
export function applyStatus(value: StatusSnapshot) {
  const previous = status();
  const current = value.remote?.generation ?? 0,
    last = previous?.remote?.generation ?? 0;
  const projection = value.remote?.projection_generation ?? 0,
    before = previous?.remote?.projection_generation ?? 0;
  if (previous && (current < last || (current === last && projection < before))) return;
  batch(() => {
    if (previous && current !== last) {
      discard(true);
      noteReload("clear.backend");
    } else if (previous && projection > before) {
      const removed = value.remote?.projection_withdrawal;
      if (removed && removed.generation > before) {
        discard();
        noteReload(removed.reset ? "clear.sync_reset" : "clear.sync_removed");
      } else noteReload("refresh.sync");
      revision.update((n) => n + 1);
      noteReload("refresh.content");
    }
    setInstallationAppearance(!value.newAppearanceDefault);
    status.set(value);
    failed.set(false);
  });
}

export async function refreshStatus() {
  const before = status();
  try {
    const next = await api.status();
    if (before === status()) applyStatus(next);
  } catch {
    if (before === status()) failed.set(true);
  }
}

export function target(value: WindowTarget) {
  switch (value.page) {
    case "settings":
      return settings();
    case "backend":
      return settings("devices", { page: "backend" });
    case "source":
      return settings("sources", value.id ? { page: "source", id: value.id } : undefined);
    case "agentReads":
      return settings("privacy", { page: "audit" });
    case "update":
      return settings("general", undefined, true);
    case "record":
      return location({ day: value.date, record: value.id });
    case "pending":
      return push({ page: "pending" });
    case "recentDeletion":
      if (value.generation === generation() && canForget()) {
        void api.noteDiagnosticButton("recent_delete.open");
        push(value);
      }
      return;
    case "timeline":
      return location({ day: toDayKey() });
  }
}
/** A native URL or menu opened a destination above the current reading day. */
export function openFromDesktop(page: "task" | "record", id: string) {
  batch(() => {
    overlays.set([]);
    notice.set("");
    stack.set([{ page: "timeline" }, { page, id }]);
  });
}
export function link(value: Link) {
  if (value.page === "project") select({ page: "project", id: value.id });
  else if (value.page === "day") {
    if (!value.record) detailed.set(false);
    location({ day: value.date, record: value.record ?? undefined });
  } else {
    select({ page: "timeline" });
    push({ page: value.page, id: value.id });
  }
}

export type ReaderStartup = {
  status: StatusSnapshot;
  local: LocalSettings & { firstWeekday: number };
  locked: boolean;
  openingDay?: boolean;
};

export function initialize(panel: boolean, startup?: ReaderStartup, openInitial?: () => void) {
  const started = signal(false);
  const openingDay = !panel && !!startup?.openingDay && !startup.locked;
  let active = true,
    pending = false,
    taking = false;
  async function targets() {
    if (onMac()) return; // AppKit delivers these as mac-location events.
    pending = true;
    if (taking || !started() || locked()) return;
    taking = true;
    try {
      while (active && pending) {
        pending = false;
        const [tray, agent] = await Promise.all([
          invoke<WindowTarget | null>("take_window_target"),
          invoke<Link | null>("take_agent_link"),
        ]);
        if (!active || locked()) return;
        if (tray) target(tray);
        if (agent) link(agent);
      }
    } catch {
      if (active) failed.set(true);
    } finally {
      taking = false;
    }
  }
  cleanup(() => {
    active = false;
  });
  // Dialogs outlive the control that opened them. A lost permission also
  // retires nested prompts, even if the connection comes back later.
  effect(() => {
    const list = overlays();
    const revoked = list.findIndex((dialog) => dialog.allowed && !dialog.allowed());
    if (revoked >= 0) overlays.set(list.slice(0, revoked));
  });
  cleanup(watchPreferences());
  cleanup(api.onStatus(applyStatus));
  if (!panel) {
    let presenting = openingDay;
    let occlusion: ReturnType<typeof setTimeout> | undefined;
    cleanup(() => clearTimeout(occlusion));
    cleanup(listen("window-target", () => void targets()));
    cleanup(
      listen<{ visible: boolean; sessionLocked: boolean; gainedFocus: boolean }>("reader-visibility", (event) => {
        // AppKit can report the newly ordered window as occluded until
        // its first frame. Coalesce only that provisional hide for up to
        // three 60 Hz frames. Lock and every later hide remain immediate.
        if (presenting && !event.visible && !event.sessionLocked) {
          occlusion ??= setTimeout(() => {
            presenting = false;
            visible.set(false);
          }, 50);
          return;
        }
        clearTimeout(occlusion);
        const focused = !presenting && event.gainedFocus;
        presenting = false;
        const revealed = event.visible && !visible();
        batch(() => {
          visible.set(event.visible);
          if (event.sessionLocked && !locked()) discard(false, true);
          locked.set(event.sessionLocked);
        });
        if (revealed || (event.visible && focused)) {
          refreshDay();
          if (!revealed) readerFocused();
          void refreshStatus();
          void targets();
        }
      }),
    );
    cleanup(
      listen<CutWithdrawal & { ticket?: string }>("segment-cut-withdraw", (value) => {
        void confirmCutWithdrawal(value.ticket, () => {
          withdrawCutOwners(value);
          if (!value.playback_only) batch(() => discard());
        }).catch(() => {});
      }),
    );
  }
  effect(() => {
    if (started()) applyAppearance();
  });
  effect(() => {
    if (!visible()) return;
    if (!panel) untracked(() => refreshDay());
    const timer = setInterval(
      () => {
        if (!panel) refreshDay();
        void refreshStatus();
      },
      panel ? 5_000 : 15_000,
    );
    return () => clearInterval(timer);
  });
  if (startup) {
    // The Mac host has already read these values. Mount the requested
    // destination directly, without mounting an intermediate timeline.
    untracked(() => batch(() => {
      void loadPreferences();
      // Only the day's local, already requested projection can start with
      // the window. Other roots wait for the host to confirm visibility.
      if (!panel) visible.set(openingDay);
      locked.set(startup.locked);
      local.set(startup.local);
      applyStatus(startup.status);
      openInitial?.();
      started.set(true);
    }));
    return started;
  }
  untracked(
    () =>
      void Promise.all([
        loadPreferences().catch(() => {}),
        api
          .localSettings()
          .then((value) => local.set(value))
          .catch(() => {}),
        refreshStatus(),
      ]).then(() => {
        if (!active) return;
        openInitial?.();
        started.set(true);
        if (!panel) void targets();
      }),
  );
  return started;
}
