import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, useState } from "react";
import { byText, click, installDom, removeDom, render, settle } from "../testing";
import { SettingsNavigation } from "./navigation";
import { rememberSettingsPanel, settingsPanel, type Panel } from "./pages";
import { frontPage, SettingsStage } from "./testing";

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => localStorage.clear());

test("a revoked pairing replaces both AI errors with one route to the original backend", async () => {
  const snapshot = { hub: { state: "failed", message: "unavailable" },
    remote: { mode: "remote", frozen: true, channel: { kind: "offline" }, retained: [], generation: 2 } };
  const view = await render(<SettingsStage panel="ai" lang="zh" ready={false} canManage={false} remote snapshot={snapshot as never} />);
  try {
    const page = frontPage(view.container);
    expect(page.textContent?.match(/配对已失效/g)).toHaveLength(1);
    expect(page.textContent).not.toContain("后台服务暂时不可用");
    await click(page.querySelector("button.row-link"));
    await click(byText(frontPage(view.container), "button", "重新配对"));
    expect(frontPage(view.container).querySelector("input[type=password]")).toBeTruthy();
  } finally { await view.unmount(); }
});

test("settings list the Mac's six pages and reopen the last one, also under the names of earlier versions", async () => {
  function List({ initial }: { initial?: string }) {
    const [panel, select] = useState<Panel>(() => settingsPanel(initial));
    return <SettingsNavigation lang="en" panel={panel} back={() => {}} returnLabel="Back to Timeline"
      select={next => { rememberSettingsPanel(next); select(next); }} />;
  }
  const view = await render(<List initial="privacy" />);
  const buttons = [...view.container.querySelectorAll(".settings-groups button")];
  expect(buttons.map(button => button.textContent)).toEqual(["Back to Timeline", "General", "Sources", "AI", "Devices", "Privacy", "Data & Maintenance"]);
  await click(buttons[3]);
  expect(buttons[3].getAttribute("aria-current")).toBe("page");
  await view.unmount();

  const reopened = await render(<List />);
  expect(reopened.container.querySelector("[aria-current=page]")?.textContent).toBe("AI");
  await reopened.unmount();
  expect(["models", "agents", "background", "maintenance", "nonsense"].map(settingsPanel)).toEqual(["ai", "ai", "devices", "advanced", "general"]);
});

test("a page opened from settings covers the first one, which is as it was after going back", async () => {
  const view = await render(<SettingsStage panel="privacy" />);
  try {
    const origin = frontPage(view.container);
    const row = byText(origin, "button", "Passwords and private content") as HTMLButtonElement;
    row.focus();
    await click(row);
    expect(frontPage(view.container)).not.toBe(origin);
    expect(frontPage(view.container).querySelector("section")?.getAttribute("aria-label")).toBe("Passwords and private content");
    expect(frontPage(view.container).textContent).toContain("Connected AI tools can’t read private records");
    await click(byText(view.container, "button", "Toolbar back"));
    expect(frontPage(view.container)).toBe(origin);
    expect(document.activeElement).toBe(row);
  } finally { await view.unmount(); }
});

test("deleting recent records is the last thing on the privacy page, and only where it is allowed", async () => {
  let asked = 0;
  const view = await render(<SettingsStage panel="privacy" deleteRecent={() => { asked += 1; }} />);
  const buttons = [...frontPage(view.container).querySelectorAll("button")];
  expect(buttons.at(-1)?.textContent).toBe("Delete recent records…");
  await click(buttons.at(-1));
  expect(asked).toBe(1);
  await view.unmount();

  const viewer = await render(<SettingsStage panel="privacy" />);
  expect(viewer.container.textContent).not.toContain("Delete recent records");
  await viewer.unmount();
});

test("catch-up says what each action reads and keeps the date range to the one it belongs to", async () => {
  const view = await render(<SettingsStage panel="sources" page={{ page: "catchUp" }} />);
  try {
    await settle();
    const rows = [...frontPage(view.container).querySelectorAll(".row")];
    expect(rows.map(row => row.querySelector(".row-text")?.firstChild?.textContent)).toEqual([
      "Read enabled sources again", "Reimport the past 7 days", "Import all history", "Summarize earlier history",
    ]);
    expect(rows.map(row => row.querySelectorAll("input[type=date]").length)).toEqual([0, 0, 0, 2]);
  } finally { await view.unmount(); }
});

test("setting help opens on hover, focus or click and closes when dismissed", async () => {
  const view = await render(<SettingsStage panel="general" />);
  const help = view.container.querySelector<HTMLButtonElement>('button[aria-label="About Start at sign-in"]')!;
  const tooltip = document.getElementById(help.getAttribute("aria-describedby")!)!.parentElement!;
  expect(tooltip.hidden).toBe(true);
  await act(async () => help.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  expect(tooltip.hidden).toBe(true);
  await settle(410);
  expect(tooltip.hidden).toBe(false);
  expect(Boolean(tooltip.querySelector('button[aria-label="Close"]'))).toBe(true);
  await act(async () => help.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" })));
  expect(tooltip.hidden).toBe(true);
  await act(async () => help.focus());
  expect(tooltip.hidden).toBe(false);
  expect(Boolean(tooltip.querySelector('button[aria-label="Close"]'))).toBe(true);
  const close = tooltip.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
  await act(async () => close.focus());
  expect(document.activeElement === close).toBe(true);
  expect(tooltip.hidden).toBe(false);
  await act(async () => close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(tooltip.hidden).toBe(true);
  await click(help);
  expect(tooltip.hidden).toBe(false);
  await click(tooltip.querySelector('button[aria-label="Close"]'));
  expect(tooltip.hidden).toBe(true);
  expect(document.activeElement).toBe(help);
  await view.unmount();
});

test("a long settings explanation fits above the last row and follows it on scroll", async () => {
  const view = await render(<SettingsStage panel="general" lang="en" />);
  try {
    const button = view.container.querySelector<HTMLButtonElement>('.settings-help-button')!;
    const bubble = button.parentElement!.querySelector<HTMLElement>(".settings-help-text")!;
    let bottom = window.innerHeight - 4;
    button.getBoundingClientRect = () => ({ left: window.innerWidth - 32, top: bottom - 24, bottom } as DOMRect);
    Object.defineProperties(bubble, { scrollHeight: { value: 136 }, offsetWidth: { value: 240 } });
    await click(button);
    expect(bubble.hidden).toBe(false);
    expect(parseFloat(bubble.style.bottom)).toBeGreaterThanOrEqual(28);
    expect(parseFloat(bubble.style.left) + bubble.offsetWidth).toBeLessThan(window.innerWidth);
    bottom = 64;
    window.dispatchEvent(new Event("scroll"));
    expect(parseFloat(bubble.style.top)).toBeGreaterThan(bottom);
    expect(parseFloat(bubble.style.maxHeight) + parseFloat(bubble.style.top)).toBeLessThan(window.innerHeight);
  } finally { await view.unmount(); }
});

test("background recovery hides Report a problem while leaving diagnostics preview available", async () => {
  const view = await render(<SettingsStage panel="advanced" snapshot={{ hub: { state: "running" }, remote: { recovery: "switch" } } as never} />);
  try {
    expect(byText(view.container, "button", "Report a problem")).toBeUndefined();
    expect(byText(view.container, "button", "Preview and copy…")).toBeDefined();
  } finally { await view.unmount(); }
});
