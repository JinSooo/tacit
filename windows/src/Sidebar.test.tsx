import { afterAll, beforeAll, expect, test } from "bun:test";
import { act } from "react";
import type { StatusSnapshot } from "./backendTypes";
import { CaptureFooter, captureNotice } from "./CaptureFooter";
import { captureStatus } from "./captureStatus";
import { PanelContent } from "./panel/PanelApp";
import { byText, click, installDom, readStyles, removeDom, render } from "./testing";
import { Sidebar } from "./Sidebar";
import { WindowToolbar } from "./WindowToolbar";

beforeAll(installDom);
afterAll(removeDom);

const snapshot = (over: Partial<StatusSnapshot> = {}, sources: Partial<StatusSnapshot["settings"]> = {}): StatusSnapshot => ({
  lang: "en", paused: false, pausedUntil: null, hub: { state: "running" },
  settings: { agentSessions: false, browser: false, screen: false, ocr: false, audio: false, wechat: false, wechatAdded: true, ...sources },
  agentSessions: { running: false }, browser: { running: false }, wechat: { added: 0 },
  screen: { acceptedTotal: 0, ocrLanguage: "chinese" },
  delivery: { waiting: 0 },
  audio: { state: "off", today: 0, pending: 0, unreadable: 0 }, ...over,
});

test("the first history choice precedes capture status and controls", async () => {
  const before = snapshot({ initialHistoryChoice: true, paused: true }, { screen: true });
  const footer = (state: StatusSnapshot) => <CaptureFooter lang="en" snapshot={state} pause={() => {}}
    openSettings={() => {}} openReads={() => {}} />;
  const ui = await render(footer(before));
  try {
    expect(captureNotice({ snapshot: before, pause: () => {} }, "en")).toBeUndefined();
    expect(ui.container.querySelector(".capture-status") === null).toBe(true);
    await act(async () => ui.rerender(footer(snapshot({}, { screen: true }))));
    expect(ui.container.querySelector('[aria-label="Pause recording"]') !== null).toBe(true);
  } finally { await ui.unmount(); }
});

test.each([
  { name: "WeChat was added but every source is off", sources: {}, paused: false, label: "Not recording", detail: "All sources are off", active: false },
  { name: "only OCR is enabled", sources: { ocr: true }, paused: false, label: "Not recording", detail: "All sources are off", active: false },
  { name: "screen and OCR are enabled", sources: { screen: true, ocr: true }, paused: false, label: "Recording", detail: undefined, active: true },
  { name: "all sources are off while paused", sources: {}, paused: true, label: "Paused", detail: undefined, active: false },
])("the sidebar reports capture status when $name", async ({ sources, paused, label, detail, active }) => {
  const ui = await render(<CaptureFooter lang="en" snapshot={snapshot({ paused }, sources)} pause={() => {}} settingsOpen={false} openSettings={() => {}} openReads={() => {}} />);
  try {
    const status = ui.container.querySelector(".capture-status");
    expect(status?.querySelector("span")?.textContent).toBe(label);
    expect(status?.querySelector("small")?.textContent).toBe(detail);
    expect(status?.querySelector(".recording-dot")?.classList.contains("active")).toBe(active);
  } finally {
    await ui.unmount();
  }
});

test.each([
  ["encrypted_on_disk", "等待送达", "记录已加密暂存到磁盘，等待送达", false],
  ["refused_on_disk", "保存遇到问题", "记录已加密暂存到磁盘，后台服务没有收下", true],
  ["retrying_in_memory", "保存遇到问题", "有记录暂存在内存中，正在重试保存", true],
  ["save_failed", "保存遇到问题", "有记录未能保存", true],
  ["unavailable", "保存遇到问题", "暂时无法保存记录", true],
] as const)("the sidebar, the toolbar and the panel explain %s with the same words as the Mac", async (issue, title, detail, attention) => {
  const state = snapshot({ delivery: { waiting: 12, issue } }, { screen: true });
  const ui = await render(<><CaptureFooter lang="zh" snapshot={state} pause={() => {}} settingsOpen={false} openSettings={() => {}} readsToday={3} openReads={() => {}} />
    <PanelContent lang="zh" status={state} data={{ now: 0, reads: 3, pending: 0 }} canDelete={false} pause={() => {}} open={() => {}} /></>);
  try {
    const line = ui.container.querySelector(".capture-status small");
    expect([ui.container.querySelector(".capture-status span")?.textContent, line?.textContent, line?.classList.contains("attention")]).toEqual([title, detail, attention]);
    expect(ui.container.querySelector(".panel-status-text")?.textContent).toBe(title + detail);
    expect(captureNotice({ snapshot: state, pause: () => {} }, "zh")).toEqual({ text: title, attention });
    // A paused recording still says what happens to the records made before.
    const paused = snapshot({ paused: true, pausedUntil: "2026-12-17T21:30:00", delivery: { waiting: 12, issue } }, { screen: true });
    expect(captureStatus(paused, "zh")).toMatchObject({ title: "已暂停", detail });
  } finally { await ui.unmount(); }
});

test("records on their way are counted until they arrive", () => {
  const state = (waiting: number) => captureStatus(snapshot({ delivery: { waiting } }, { screen: true }), "en");
  expect([state(1), state(2)].map(({ title, detail, settled }) => [title, detail, settled])).toEqual([
    ["Recording", "1 record waiting to be saved", false], ["Recording", "2 records waiting to be saved", false]]);
  expect(state(0)).toMatchObject({ detail: undefined, settled: true });
});

test("pausing and deleting recent records share one menu, and a paused recording resumes with one click", async () => {
  const actions: string[] = [];
  const footer = (paused: boolean) => <CaptureFooter lang="en" snapshot={snapshot({ paused, pausedUntil: paused ? "2026-12-17T21:30:00" : null }, { screen: true })}
    pause={action => actions.push(action)} deleteRecent={() => actions.push("delete")} settingsOpen={false} openSettings={() => {}} readsToday={2} openReads={() => actions.push("reads")} />;
  const ui = await render(footer(false));
  try {
    await click(ui.container.querySelector('[aria-label="Pause recording"]'));
    expect([...document.querySelectorAll(".menu [role=menuitem]")].map(item => item.textContent)).toEqual(
      ["Pause for 1 hour", "Pause until tomorrow", "Delete recent records…"]);
    await click(byText(document, ".menu-item", "Delete recent"));
    expect(document.querySelector(".menu")).toBeNull();
    await click(byText(ui.container, "button", "2 AI reads today"));
    await act(async () => ui.rerender(footer(true)));
    await click(ui.container.querySelector('[aria-label="Resume recording"]'));
    expect(actions).toEqual(["delete", "reads", "resume"]);
    expect(ui.container.querySelector("small")?.textContent).toContain("Until ");
  } finally {
    await ui.unmount();
  }
});

test("the selected older project stays in view and exposes its pending confirmation", async () => {
  const ui = await render(<Sidebar route={{ page: "project", id: "old" }} lang="zh" go={() => {}}
    projects={[{ id: "old", name: "种子图书馆", confirmed: 0, last_ms: 1 }]} />);
  try {
    const project = ui.container.querySelector(".project-nav[aria-current='page']");
    expect(project?.textContent).toBe("种子图书馆");
    expect(project?.getAttribute("title")).toContain("还没确认");
    expect(project?.getAttribute("aria-description")).toBe("项目还没确认");
  } finally {
    await ui.unmount();
  }
});

test("the settings toolbar leaves space above and below its full-size sidebar button", async () => {
  const styles = document.createElement("style");
  styles.textContent = await readStyles();
  document.head.append(styles);
  const settings = { panel: "sources" as const, select() {}, back() {} };
  const ui = await render(<div className="shell"><Sidebar route={{ page: "timeline" }} projects={[]} settings={settings} lang="zh" go={() => {}} />
    <WindowToolbar lang="zh" collapsed={false} toggle={() => {}} go={() => {}} projects={[]} capture={{ pause: () => {} }} settings={settings} slots={() => {}} /></div>);
  try {
    const button = getComputedStyle(ui.container.querySelector(".window-toolbar button")!);
    const toolbarHeight = parseFloat(getComputedStyle(ui.container.querySelector(".shell")!).getPropertyValue("--toolbar-height"));
    expect(ui.container.querySelector("aside .settings-groups [aria-current]")?.textContent).toBe("记录");
    expect(ui.container.querySelectorAll("nav")).toHaveLength(1);
    expect(parseFloat(button.blockSize)).toBeGreaterThanOrEqual(32);
    expect(toolbarHeight - parseFloat(button.blockSize)).toBeGreaterThanOrEqual(12);
  } finally {
    styles.remove();
    await ui.unmount();
  }
});

test("a new project without activity stays visible above Earlier", async () => {
  const ui = await render(<Sidebar route={{ page: "timeline" }} lang="en" go={() => {}}
    projects={[{ id: "recent", name: "Seed Library", last_ms: Date.now() }, { id: "new", name: "Garden Archive" },
      { id: "old", name: "Ceramics Walk", last_ms: 1 }]} />);
  try {
    const names = () => [...ui.container.querySelectorAll(".project-nav")].map(row => row.textContent);
    expect(names()).toEqual(["Seed Library", "Garden Archive"]);
    await click(byText(ui.container, "button", "Earlier"));
    expect(names()).toEqual(["Seed Library", "Garden Archive", "Ceramics Walk"]);
  } finally { await ui.unmount(); }
});
