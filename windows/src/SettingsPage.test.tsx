import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { act, useState } from "react";
import type { StatusSnapshot } from "./backendTypes";
import { rememberSettingsPanel, SettingsNavigation, settingsPanel, type Panel } from "./SettingsLayout";
import { SettingsPrivacy } from "./SettingsPrivacy";
import type { RecordingPauseAction } from "./settingsTypes";
import { byText, click, installDom, removeDom, render } from "./testing";

const active: StatusSnapshot = {
  lang: "en", paused: false, pausedUntil: null, hub: { state: "running" },
  settings: { agentSessions: true, browser: false, screen: false, ocr: true, audio: false, wechat: false, wechatAdded: false },
  agentSessions: { running: false }, browser: { running: false }, wechat: { added: 0 },
  screen: { acceptedTotal: 0, outboxFiles: 0, ocrLanguage: "chinese" },
  audio: { state: "off", today: 0, pending: 0, unreadable: 0 },
};
const calls: RecordingPauseAction[] = [];
const hour = new Date(2026, 3, 19, 11, 0).toISOString();
const tomorrow = new Date(2026, 3, 20, 0, 0).toISOString();

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  localStorage.clear();
  calls.length = 0;
});

test("settings uses Mac group order and reopens the selected group", async () => {
  function Categories({ initial }: { initial?: Panel }) {
    const [panel, select] = useState(() => settingsPanel(initial));
    return <SettingsNavigation lang="en" panel={panel} back={() => {}} select={next => {
      rememberSettingsPanel(next);
      select(next);
    }} />;
  }
  const view = await render(<Categories initial="privacy" />);
  const buttons = [...view.container.querySelectorAll(".settings-groups button")];
  expect(buttons.map(button => button.textContent)).toEqual([
    "Back", "General", "Sources", "AI models", "AI tools", "Background service and connection", "Privacy", "Maintenance",
  ]);
  expect(buttons.every(button => button.querySelector('svg[aria-hidden="true"]'))).toBe(true);
  await click(buttons[3]);
  expect(buttons[3].getAttribute("aria-current")).toBe("page");
  await view.unmount();

  const reopened = await render(<Categories />);
  expect(reopened.container.querySelector(".settings-groups [aria-current=page]")?.textContent).toBe("AI models");
  await reopened.unmount();
});

test("privacy pauses for either duration, resumes, and renders the deadline from capture status", async () => {
  function Privacy() {
    const [snapshot, update] = useState(active);
    return <SettingsPrivacy lang="en" snapshot={snapshot} setPause={async action => {
      calls.push(action);
      update({ ...active, paused: action !== "resume", pausedUntil: { resume: null, hour, tomorrow }[action] });
    }} />;
  }
  const view = await render(<Privacy />);
  const button = (label: string) => byText(view.container, "button", label);
  expect(view.container.textContent).toContain("Passwords and keys");
  expect(view.container.textContent).toContain("Private content");
  expect(view.container.textContent).toContain("Deleted records");
  expect(view.container.textContent).toContain("every query appears in the Run log");
  expect(view.container.textContent).toContain("Recording");

  await click(button("Pause for 1 hour"));
  expect(view.container.textContent).toContain("Paused until 11:00");
  expect(button("Pause until tomorrow")).toBeUndefined();
  await click(button("Resume recording"));
  await click(button("Pause until tomorrow"));
  expect(view.container.textContent).toContain("Paused until 12:00");
  expect(calls).toEqual(["hour", "resume", "tomorrow"]);
  await view.unmount();
});

test("privacy follows a background resume and offers no pause when only OCR is enabled", async () => {
  const page = (snapshot: StatusSnapshot) => <SettingsPrivacy lang="en" snapshot={snapshot} setPause={async () => {}} />;
  const view = await render(page({ ...active, paused: true, pausedUntil: hour }));
  expect(byText(view.container, "button", "Resume recording")).toBeDefined();
  await act(async () => view.rerender(page(active)));
  expect(byText(view.container, "button", "Resume recording")).toBeUndefined();
  expect(byText(view.container, "button", "Pause for 1 hour")).toBeDefined();
  await act(async () => view.rerender(page({ ...active, settings: { ...active.settings, agentSessions: false } })));
  expect(view.container.textContent).toContain("Not recording");
  expect(byText(view.container, "button", "Pause for 1 hour")).toBeUndefined();
  await view.unmount();
});
