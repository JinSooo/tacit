import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { byText, click, installDom, removeDom, render, settle } from "../testing";
import { api } from "../api";
import { applyAppearance } from "../appearance";
import type { StatusSnapshot } from "../backendTypes";
import { CaptureFooter } from "../CaptureFooter";
import type { DeviceSettings } from "../settingsTypes";
import { AddDevice } from "../settings/AddDevice";
import { RestoreBackupDialog } from "../settings/AutomaticBackup";
import { SettingsStage } from "../settings/testing";
import { FoldRow, SegmentRow } from "../timeline/SegmentRow";
import { EnsoMark } from "./EnsoMark";
import { canAnimate, trackInputMode } from "./motion";

beforeAll(installDom);
afterAll(removeDom);
let stop: () => void;
beforeEach(() => { stop = trackInputMode(); });
afterEach(() => {
  stop();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.accent;
});

const tab = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
const pointer = () => window.dispatchEvent(new Event("pointerdown"));

test("switching input finishes a pending keyframe once, without forcing transitions or replaying on each key", () => {
  const previous = Object.getOwnPropertyDescriptor(document, "getAnimations");
  const finished: string[] = [];
  const pending = {
    animationName: "stroke", playState: "running",
    finish() { finished.push(this.animationName); this.playState = "finished"; },
  };
  Object.defineProperty(document, "getAnimations", { configurable: true, value: () => [
    pending, { playState: "running", transitionProperty: "color", finish: () => finished.push("color") },
  ] });
  try {
    tab();
    expect(canAnimate()).toBe(false);
    expect(finished).toEqual(["stroke"]);
    tab();
    pointer();
    expect(canAnimate()).toBe(true);
    expect(finished).toEqual(["stroke"]);
    stop();
    tab();
    expect(canAnimate()).toBe(true);
  } finally {
    if (previous) Object.defineProperty(document, "getAnimations", previous);
    else Reflect.deleteProperty(document, "getAnimations");
  }
});

test("a mark created during keyboard navigation stays finished, and two visible marks never share a filter or mask", async () => {
  const mark = <EnsoMark size={48} duration={.9} delay={.26} join />;
  tab();
  const view = await render(mark);
  try {
    expect(view.container.querySelector(".enso-brush, .enso-drops")).toBeNull();
    pointer();
    await act(async () => view.rerender(<EnsoMark size={48} duration={.9} delay={.26} join />));
    expect(view.container.querySelector(".enso-brush, .enso-drops")).toBeNull();
    await act(async () => view.rerender(<div>{mark}{mark}</div>));
    const ids = [...view.container.querySelectorAll("filter, mask")].map(node => node.id);
    expect(new Set(ids).size).toBe(4);
    expect(view.container.querySelectorAll('.enso[aria-hidden="true"]')).toHaveLength(2);
  } finally { await view.unmount(); }
});

test("a failed first start is immediately retryable without replaying the welcome stroke or the border", async () => {
  let attempts = 0;
  const view = await render(<RestoreBackupDialog lang="en" initial={{ hub: { state: "running" }, finish: async () => {
    attempts++;
    throw new Error("unavailable");
  } }} close={() => {}} />);
  const submit = () => act(async () => {
    view.container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  try {
    expect(view.container.querySelectorAll(".enso-brush, .welcome-trace")).toHaveLength(2);
    await submit();
    expect(view.container.querySelector('[role="alert"]')).not.toBeNull();
    expect(view.container.querySelector<HTMLButtonElement>('[type="submit"]')!.disabled).toBe(false);
    expect(view.container.querySelector(".enso-drops, .enso-brush, .welcome-trace")).toBeNull();
    await submit();
    expect(attempts).toBe(2);
    expect(view.container.querySelector(".enso-drops, .enso-brush, .welcome-trace")).toBeNull();
  } finally { await view.unmount(); }
});

test("a manual appearance change applies immediately, interrupts the last mirror and keeps the saved accent", async () => {
  const spies = [
    spyOn(api, "autostart").mockResolvedValue(false),
    spyOn(api, "incrementalBackupStatus").mockResolvedValue(null),
    spyOn(api, "settingsUpdateNotice").mockResolvedValue(null),
  ];
  localStorage.setItem("tacit.appearance", "light");
  localStorage.setItem("tacit.accent", "plum");
  applyAppearance();
  const view = await render(<SettingsStage panel="general" />);
  try {
    const [system, light, dark] = view.container.querySelectorAll<HTMLInputElement>(".appearance-choices input");
    const mirrors = () => [...view.container.querySelectorAll(".appearance-mirror")];
    expect(mirrors()).toHaveLength(0);
    await click(dark);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("tacit.appearance")).toBe("dark");
    expect(dark.checked).toBe(true);
    expect(mirrors()).toHaveLength(1);
    const palettes = (radio: HTMLInputElement) => [...radio.parentElement!.querySelectorAll<SVGSVGElement>("svg")].map(s => s.dataset.theme);
    expect(palettes(dark)).toEqual(["dark"]);
    expect(palettes(light)).toEqual(["light"]);
    await click(light);
    expect(mirrors()).toHaveLength(1);
    expect(palettes(light)).toEqual(["light"]);
    expect(palettes(dark)).toEqual(["dark"]);
    expect(palettes(system)).toEqual(["light", "dark"]);
    await click(system);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(mirrors()).toHaveLength(0);
    tab();
    await click(dark);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(mirrors()).toHaveLength(0);
    expect(localStorage.getItem("tacit.accent")).toBe("plum");
  } finally {
    await view.unmount();
    for (const spy of spies) spy.mockRestore();
  }
});

test("only a visible draft settling gets specks, and the page can change before the effect ends", async () => {
  const day = "2026-10-12";
  const item = { id: "draft", title: "Tended the seedlings", t_start: day + "T10:00:00", t_end: day + "T10:03:00",
    active_seconds: 180, sources: ["manual.note"] };
  const row = (draft: boolean, date = day) =>
    <SegmentRow item={item} day={date} lang="en" draft={draft} open={false} toggle={() => {}} />;
  const view = await render(row(false));
  const dots = () => view.container.querySelectorAll(".activity-dot .ink-specks i");
  try {
    expect(dots()).toHaveLength(0);
    await act(async () => view.rerender(row(true)));
    expect(dots()).toHaveLength(0);
    await act(async () => view.rerender(row(false)));
    expect(dots()).toHaveLength(3);
    expect(view.container.querySelector(".ink-specks")?.textContent).toBe("");
    await act(async () => view.rerender(row(false, "2026-10-13")));
    expect(dots()).toHaveLength(0);
    expect(view.container.querySelector("button")?.textContent).toContain(item.title);
  } finally { await view.unmount(); }
});

test("one folded item has no paper stack and a multi-item stack is silent and leaves its button usable", async () => {
  let opens = 0;
  const row = (count: number) => <FoldRow lang="zh" day="2026-10-12" count={count} open={false} toggle={() => { opens++; }} />;
  const view = await render(row(1));
  try {
    expect(view.container.querySelector(".paper-stack")).toBeNull();
    await act(async () => view.rerender(row(3)));
    const stack = view.container.querySelector(".paper-stack");
    expect(stack?.getAttribute("aria-hidden")).toBe("true");
    await click(stack?.closest("button"));
    expect(opens).toBe(1);
  } finally { await view.unmount(); }
});

test("pause and resume keep the focused action in place, without taking focus back from settings", async () => {
  const snapshot: StatusSnapshot = {
    lang: "en", paused: false, hub: { state: "running" }, delivery: { waiting: 0 },
    settings: { agentSessions: true, browser: false, screen: false, ocr: false, audio: false, wechat: false, wechatAdded: false },
    screen: { acceptedTotal: 0, ocrLanguage: "english" }, browser: { running: false }, agentSessions: { running: false },
    audio: { state: "off", today: 0, pending: 0, unreadable: 0 }, wechat: { added: 0 },
  };
  const footer = (paused: boolean) => <CaptureFooter snapshot={{ ...snapshot, paused }} lang="en"
    pause={() => {}} openSettings={() => {}} openReads={() => {}} />;
  const view = await render(footer(false));
  const pause = () => view.container.querySelector<HTMLButtonElement>("[aria-haspopup]")!;
  const mark = view.container.querySelector(".recording-dot")!;
  try {
    pause().focus();
    await act(async () => view.rerender(footer(true)));
    expect(document.activeElement).toBe(view.container.querySelector(".resume"));
    expect(view.container.querySelector("[role=status]")?.textContent).toBe("Paused");
    expect(mark.getAttribute("data-paused")).toBe("true");
    await act(async () => view.rerender(footer(false)));
    expect(document.activeElement).toBe(pause());
    expect(mark.hasAttribute("data-paused")).toBe(false);
    const settings = view.container.querySelector<HTMLButtonElement>(".settings-entry")!;
    settings.focus();
    await act(async () => view.rerender(footer(true)));
    expect(document.activeElement).toBe(settings);
  } finally { await view.unmount(); }
});

test("creating a phone invite does not signal success until a new paired phone is confirmed", async () => {
  const now = Date.now(), at = new Date(now).toISOString();
  const expires_at = new Date(now + 600_000).toISOString();
  const status: DeviceSettings = { current_device_id: null, hub_id: null,
    lan: { open: false, port: null, addrs: [] }, devices: [], pairing: null };
  const timers = spyOn(window, "setInterval");
  const spies = [
    timers,
    spyOn(api, "deviceSettings").mockImplementation(async () => status),
    spyOn(api, "createDevicePairing").mockResolvedValue({ uri: "tacit://example", expires_at }),
    spyOn(api, "refreshDeviceDiscovery").mockResolvedValue(undefined),
  ];
  let changes = 0;
  const view = await render(<AddDevice lang="en" local={false} close={() => {}} changed={() => { changes++; }} />);
  try {
    await click(byText(view.container, "button", "Phone"));
    await settle();
    expect(view.container.querySelector(".qr-code")).not.toBeNull();
    expect(view.container.querySelector(".pair-result")).toBeNull();
    // Advance the invitation countdown and the status poll without a wall-clock wait.
    const tick = () => act(async () => {
      for (const [refresh] of timers.mock.calls) if (typeof refresh === "function") await refresh();
    });
    status.pairing = { expires_at, role: "view" };
    status.devices.push({ id: "new-phone", platform: "android", name: "Garden phone", role: "view", paired_at: at, last_seen: at, records: 0, pending_changes: 0 });
    await tick();
    expect(changes).toBe(0);
    expect(view.container.querySelector(".pair-result")).toBeNull();
    status.pairing = null;
    await tick();
    expect(changes).toBe(1);
    const result = view.container.querySelector('.pair-result[role="status"]');
    expect(result?.textContent).toContain("Connected to Garden phone");
    expect(result?.querySelectorAll(".enso-drops circle")).toHaveLength(2);
    expect(result?.querySelectorAll(".ink-specks i")).toHaveLength(3);
  } finally {
    await view.unmount();
    for (const spy of spies) spy.mockRestore();
  }
});
