import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import type { Provider, ServiceStatus } from "./settingsTypes";
import type { Panel } from "./SettingsLayout";
import { byText, click, installDom, removeDom, render, settle } from "./testing";

const state = {
  distill: { last_ok_at: null, config_error: null } as ServiceStatus["distill"],
  provider: "claude-cli" as Provider,
  tested: null as string | null,
  tools: [{ id: "claude-code", connected: false }] as { id: string; connected: boolean; installed?: boolean }[],
  pending: [] as unknown[],
  logs: 0,
};

mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    backendStatus: async () => ({ distill: state.distill }),
    models: async () => ({ tiers: { minute: { provider: state.provider } }, tested_at: { minute: state.tested } }),
    agents: async () => state.tools,
    pending: async () => state.pending,
    updateNotice: async () => null,
    logs: async () => { state.logs += 1; },
    icon: async () => null,
  },
}));
const { TimelineNotice } = await import("./TimelineNotice");

const running = { hub: { state: "running" } } as never;
const mount = (snapshot = running, statusError = false, openSettings: (panel: Panel) => void = () => {}) => render(
  <TimelineNotice snapshot={snapshot} statusError={statusError} projects={[]} lang="en" openSettings={openSettings} onProjectChange={() => {}} />);
const checklist = (container: HTMLElement) => [...container.querySelectorAll("details")].find(item => item.textContent?.includes("Setup checklist"));

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  localStorage.clear();
  state.distill = { last_ok_at: null, config_error: null };
  state.provider = "claude-cli";
  state.tested = null;
  state.tools = [{ id: "claude-code", connected: false }];
  state.pending = [];
  state.logs = 0;
});

test("the checklist opens by itself while something is unfinished, and a manual collapse is remembered", async () => {
  let view = await mount();
  await settle();
  expect(checklist(view.container)?.open).toBe(true);
  await click(checklist(view.container)!.querySelector("summary"));
  expect(checklist(view.container)?.open).toBe(false);
  await view.unmount();

  view = await mount();
  await settle();
  expect(checklist(view.container)?.open).toBe(false);
  await view.unmount();

  // Everything gets finished: the list goes away and its memory is cleared with it.
  state.tools = [{ id: "claude-code", connected: true }];
  state.tested = "2026-01-12T09:00:00.000Z";
  view = await mount();
  await settle();
  expect(checklist(view.container)).toBeUndefined();
  await view.unmount();

  // Something needs attention again: the list opens by itself.
  state.tools = [{ id: "claude-code", connected: false }];
  view = await mount();
  await settle();
  expect(checklist(view.container)?.open).toBe(true);
  await view.unmount();
});

test("each unfinished setup item opens its own settings category", async () => {
  const opened: Panel[] = [];
  const view = await mount(running, false, panel => opened.push(panel));
  try {
    await click(byText(view.container, "button", "Connect a summary model"));
    await click(byText(view.container, "button", "Connect an AI tool"));
    expect(opened).toEqual(["models", "agents"]);
  } finally { await view.unmount(); }
});

test("a saved model that passed a connection test counts as connected, without a finished summarizing round", async () => {
  state.tools = [{ id: "claude-code", connected: true }];
  let view = await mount();
  await settle();
  expect(view.container.textContent).toContain("Connect a summary model");
  await view.unmount();

  state.tested = "2026-01-12T09:00:00.000Z";
  state.pending = [{ id: "voice-1", kind: "voice", payload: {} }];
  view = await mount();
  await settle();
  expect(checklist(view.container)).toBeUndefined();
  expect(view.container.textContent).toContain("Is this your voice?");
  await view.unmount();
});

test("questions waiting for the user are not hidden by an unfinished checklist", async () => {
  state.pending = [{ id: "voice-1", kind: "voice", payload: {} }];
  const view = await mount();
  await settle();
  expect(checklist(view.container)).toBeDefined();
  expect(view.container.textContent).toContain("1 to confirm");
  await view.unmount();
});

test("a background that did not start says why and offers the log folder", async () => {
  const failed = { hub: { state: "failed", message: "An existing database is missing its key. Restore your key backup." } } as never;
  const view = await mount(failed);
  await settle();
  expect(view.container.textContent).toContain("missing its key");
  expect(view.container.textContent).not.toContain("isn’t running");
  await click([...view.container.querySelectorAll("button")].find(button => button.textContent === "Open log folder"));
  expect(state.logs).toBe(1);
  await view.unmount();
});

test("the checklist identifies the selected missing CLI before a first summary", async () => {
  state.tools = [{ id: "claude-code", installed: true, connected: false }, { id: "codex", installed: false, connected: false }];
  state.provider = "codex-cli";
  const local = await mount();
  try { expect(local.container.querySelector(".setup-model-reason")?.textContent).toContain("Install and sign in to Codex"); }
  finally { await local.unmount(); }
  const remote = await mount({ hub: { state: "running" }, remote: { mode: "remote" } } as never);
  try { expect(remote.container.querySelector(".setup-model-reason")).toBeNull(); }
  finally { await remote.unmount(); }
});

test("current model failures include the next step and disappear on recovery", async () => {
  for (const [code, message] of [["cli_not_logged_in", "in your terminal"], ["quota", "ran out of quota"]]) {
    state.distill.last_error = { at: new Date().toISOString(), tier: "minute", error: code, recovered: false };
    const view = await mount();
    try { expect(view.container.querySelector(".setup-model-reason")?.textContent).toContain(message); }
    finally { await view.unmount(); }
  }
  state.distill.last_error!.recovered = true;
  state.distill.last_ok_at = new Date().toISOString();
  const view = await mount();
  try { expect(view.container.querySelector(".setup-model-reason")).toBeNull(); }
  finally { await view.unmount(); }
});
