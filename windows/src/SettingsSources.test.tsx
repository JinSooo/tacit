import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { useState } from "react";
import { enabledSourceCount } from "./captureSources";
import type { ExtensionRequest, ExtensionResponse, InstalledPlugin } from "./extensionTypes";
import type { StatusSnapshot } from "./backendTypes";
import { byText, click, installDom, removeDom, render, settle } from "./testing";

let applyMockSource = false;
let extensionRequest: ((request: ExtensionRequest) => ExtensionResponse | undefined) | undefined;
let picker: ((directory: boolean) => string | null) | undefined;
let currentExtensionSnapshot: (() => StatusSnapshot) | undefined;
let extensionRun: ((id: string) => StatusSnapshot) | undefined;
const calls = { sources: [] as [string, boolean][], language: 0 };
mock.module("./api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    source: async (source: string, enabled: boolean) => { calls.sources.push([source, enabled]); return applyMockSource
      ? (await import("./mock")).mockCommand("set_source_enabled", { source, enabled })
      : snapshot();
    },
    openLanguageSettings: async () => { calls.language += 1; },
    runSource: async () => { throw "background_unavailable"; },
    pickExtensionPath: async (directory: boolean) => picker?.(directory),
    manageExtension: async (request: ExtensionRequest) => extensionRequest?.(request),
    runExtension: async (id: string) => extensionRun?.(id),
    status: async () => currentExtensionSnapshot?.() ?? snapshot(),
  },
}));
const { Sources } = await import("./SettingsSources");

type Overrides = { screen?: boolean; ocr?: boolean; language?: StatusSnapshot["screen"]["ocrLanguage"]; paused?: boolean; wechat?: boolean; wechatAdded?: boolean };
let overrides: Overrides = {};
const snapshot = (): StatusSnapshot => ({
  lang: "en", paused: overrides.paused ?? false, hub: { state: "running" },
  settings: {
    agentSessions: true, browser: true, screen: overrides.screen ?? true, ocr: overrides.ocr ?? true, audio: true,
    wechat: overrides.wechat ?? false, wechatAdded: overrides.wechatAdded ?? false,
  },
  wechat: { added: 0 },
  agentSessions: { running: false }, browser: { running: false },
  screen: { acceptedTotal: 0, outboxFiles: 0, ocrLanguage: overrides.language ?? "chinese" },
  audio: { state: "recording", today: 0, pending: 0, unreadable: 0 },
});

test("a built-in source explains when the backend became unavailable during a manual run", async () => {
  const view = await mount();
  await click(view.container.querySelector('button[aria-label="Browser"]')!);
  await click(byText(view.container, "button", "Run"));
  expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("background service isn’t ready");
  await view.unmount();
});

test("Manual plugin runs show a starting backend and adopt the status of a run already in progress", async () => {
  const id = "ext-paper-kite";
  const state = (running: boolean): StatusSnapshot => ({
    ...snapshot(),
    extensionSources: { available: true, items: [{ id, name: "Paper Kite", enabled: true, running }] },
  });
  extensionRequest = () => ({});
  let attempts = 0;
  extensionRun = source => {
    expect(source).toBe(id);
    if (++attempts === 1) throw "background_unavailable";
    return state(true);
  };
  function Fixture() {
    const [current, update] = useState(() => state(false));
    return <Sources lang="en" snapshot={current} update={update} />;
  }
  const view = await render(<Fixture />);
  try {
    await click(view.container.querySelector('button[aria-label="Paper Kite"]'));
    await click(byText(view.container, "button", "Run"));
    expect(view.container.querySelector('[role="alert"]')?.textContent)
      .toBe("The background service isn’t ready yet. Try again shortly.");
    await click(byText(view.container, "button", "Run"));
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    const working = byText(view.container, "button", "Syncing…") as HTMLButtonElement;
    expect(working.disabled).toBe(true);
    await click(working);
    expect(attempts).toBe(2);
  } finally {
    await view.unmount();
    extensionRequest = undefined;
    extensionRun = undefined;
  }
});
const mount = () => render(<Sources lang="en" snapshot={snapshot()} update={() => {}} />);
const row = (container: HTMLElement, title: string) => [...container.querySelectorAll(".row")].find(item => item.textContent?.includes(title)) as HTMLElement;

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => { calls.sources = []; calls.language = 0; overrides = {}; });

test("Screen text sits under Active apps and windows, is on by default and switches off by itself", async () => {
  const view = await mount();
  const group = [...view.container.querySelectorAll("section")].find(item => item.textContent?.includes("Active apps and windows"))!;
  const titles = [...group.querySelectorAll(".row .settings-source-link")].map(item => item.getAttribute("aria-label"));
  expect(titles).toEqual(["Browser", "Active apps and windows", "Screen text"]);
  const toggle = row(view.container, "Screen text").querySelector("[role=switch]")!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(row(view.container, "Screen text").textContent).toContain("Recording");
  await click(toggle);
  expect(calls.sources).toEqual([["ocr", false]]);
  await view.unmount();
});

test("Screen text says what it needs: Active apps and windows first, or a Chinese language pack", async () => {
  overrides = { screen: false };
  let view = await mount();
  expect(row(view.container, "Screen text").textContent).toContain("Turn on Active apps and windows first");
  await view.unmount();

  overrides = { ocr: false };
  view = await mount();
  expect(row(view.container, "Screen text").textContent).toContain("Off");
  await view.unmount();

  overrides = { language: "english" };
  view = await mount();
  expect(row(view.container, "Screen text").textContent).toContain("English only");
  await click(view.container.querySelector('button[aria-label="Screen text"]:not([role="switch"])'));
  await settle();
  expect(view.container.textContent).toContain("Recognizes on-screen text locally and discards each screenshot after use.");
  expect(view.container.textContent).toContain("To recognize Chinese, add Simplified Chinese in the system language settings.");
  await click(byText(view.container, "button", "Open language settings"));
  expect(calls.language).toBe(1);
  await view.unmount();

  overrides = { language: "none" };
  view = await mount();
  await click(view.container.querySelector('button[aria-label="Screen text"]:not([role="switch"])'));
  expect(view.container.textContent).toContain("No text-recognition language is installed.");
  await view.unmount();

  // With Chinese available there is nothing to add: no hint and no button.
  overrides = {};
  view = await mount();
  await click(view.container.querySelector('button[aria-label="Screen text"]:not([role="switch"])'));
  expect(byText(view.container, "button", "Open language settings")).toBeUndefined();
  expect(view.container.querySelector(".settings-source-heading h2")?.textContent).toBe("Screen text");
  expect(view.container.querySelector('[aria-label="Conversations"]')).toBeNull();
  await click(byText(view.container, "button", "All sources"));
  expect(view.container.querySelector('[aria-label="Conversations"]')).not.toBeNull();
  await view.unmount();
});

test("Screen text with another recognizer reports missing Chinese and opens language settings", async () => {
  overrides = { language: "other" };
  const view = await mount();
  expect(row(view.container, "Screen text").textContent).toContain("No Chinese recognition");
  await click(view.container.querySelector('button[aria-label="Screen text"]:not([role="switch"])'));
  expect(view.container.textContent).toContain("To recognize Chinese, add Simplified Chinese in the system language settings.");
  expect(view.container.textContent).not.toMatch(/only English|English only/i);
  await click(byText(view.container, "button", "Open language settings"));
  expect(calls.language).toBe(1);
  await view.unmount();
});


test("WeChat is added and enabled on demand and stays in Sources after turning it off and reopening", async () => {
  const { mockCommand } = await import("./mock");
  applyMockSource = true;
  function MockSources() {
    const [current, update] = useState(() => mockCommand("get_status") as StatusSnapshot);
    return <Sources lang="en" snapshot={current} update={update} />;
  }

  let view = await render(<MockSources />);
  try {
    const title = "WeChat conversations";
    expect(row(view.container, title)).toBeUndefined();
    await click(byText(view.container, "button", "Add data source"));
    expect(view.container.querySelector(".settings-source-heading h2")?.textContent).toBe("Add data source");
    expect([...view.container.querySelectorAll(".row")].map(item => item.querySelector(".row-text")?.firstChild?.textContent)).toEqual([title]);
    await click(byText(view.container, "button", "All sources"));
    expect(calls.sources).toEqual([]);
    expect(row(view.container, title)).toBeUndefined();
    await click(byText(view.container, "button", "Add data source"));
    await click(byText(view.container, "button", "Add and turn on"));
    await settle();
    expect(calls.sources).toEqual([["wechat", true]]);

    let wechatRow = row(view.container, title);
    expect(wechatRow.closest("section")?.querySelector("h2")?.textContent).toBe("Conversations");
    expect(wechatRow.querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("true");
    expect(wechatRow.textContent).toContain("2 new messages read");
    expect(byText(view.container, "button", "Add data source")).toBeUndefined();

    await click(wechatRow.querySelector("[role=switch]"));
    await view.unmount();
    view = await render(<MockSources />);
    wechatRow = row(view.container, title);
    expect(wechatRow.textContent).toContain("Off");
    expect(wechatRow.querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("false");
    expect(byText(view.container, "button", "Add data source")).toBeUndefined();
    await click(wechatRow.querySelector(".settings-source-link"));
    await click(row(view.container, title).querySelector("[role=switch]"));
    await settle();
    expect(calls.sources).toEqual([["wechat", true], ["wechat", false], ["wechat", true]]);
    expect(view.container.textContent).toContain("Last read");
    expect(view.container.querySelector("[role=status]")?.textContent).toBe("2 new messages read");
  } finally {
    mockCommand("set_source_enabled", { source: "wechat", enabled: false });
    applyMockSource = false;
    await view.unmount();
  }
});

test("an enabled WeChat source is shown directly in the Chinese list", async () => {
  overrides = { wechat: true, wechatAdded: true };
  const view = await render(<Sources lang="zh" snapshot={snapshot()} update={() => {}} />);
  expect(row(view.container, "微信对话").querySelector("[role=switch]")?.getAttribute("aria-checked")).toBe("true");
  expect(view.container.textContent).toContain("等待在微信中打开聊天");
  expect(byText(view.container, "button", "添加数据源")).toBeUndefined();
  await view.unmount();
});


test("Windows preview shows the chosen input before installing off, and extensions count only while enabled", async () => {
  const plugin: InstalledPlugin = {
    manifest: {
      id: "ext-paper-kite", name: "Paper Kite Import", version: "1.0", description: "Reads fictional notes",
      permissions: ["Read one file"], access: { readFiles: ["path"] },
      config: [{ key: "path", label: "Input file", type: "string", required: true }],
    },
    origin: "C:\\Synthetic\\plugin",
    values: {},
  };
  const input = "C:\\Synthetic\\paper-kite.txt";
  let installed = false, enabled = false;
  const extensions = (): NonNullable<StatusSnapshot["extensionSources"]> => ({
    available: true,
    items: installed ? [{ id: plugin.manifest.id, name: plugin.manifest.name, enabled, running: false }] : [],
  });
  currentExtensionSnapshot = () => ({
    ...snapshot(),
    settings: { ...snapshot().settings, wechatAdded: true, wechat: true },
    extensionSources: extensions(),
  });
  picker = directory => directory ? plugin.origin : input;
  extensionRequest = request => {
    if (request.action === "prepare") return { preview: { ...plugin, ticket: "fake-preview-ticket", updating: false } };
    if (request.action === "install") {
      expect(request.values).toEqual({ path: input });
      installed = true;
      plugin.values = request.values;
      return { plugin };
    }
    if (request.action === "enable") { enabled = request.enabled; return { plugin }; }
    return { plugin };
  };
  function Fixture() {
    const [state, update] = useState(currentExtensionSnapshot!);
    return <Sources lang="en" snapshot={state} update={update} />;
  }
  const view = await render(<Fixture />);
  try {
    await click(byText(view.container, "button", "Add data source"));
    await click(byText(view.container, "button", "Choose plugin folder…"));
    const install = byText(view.container, "button", "Confirm install") as HTMLButtonElement;
    expect(install.disabled).toBe(true);
    expect(view.container.textContent).toContain("Read-only access");
    expect(view.container.textContent).toContain("Read one file");
    await click(byText(view.container, "button", "Choose file…"));
    expect(view.container.textContent).toContain(input);
    expect(install.disabled).toBe(false);
    await click(install);
    const toggle = view.container.querySelector('button[role="switch"][aria-label="Paper Kite Import"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    expect(enabledSourceCount(currentExtensionSnapshot().settings, extensions())).toBe(6);
    await click(toggle);
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    expect(enabledSourceCount(currentExtensionSnapshot().settings, extensions())).toBe(7);
    expect(enabledSourceCount(currentExtensionSnapshot().settings)).toBe(6);
  } finally {
    await view.unmount();
    picker = undefined;
    extensionRequest = undefined;
    currentExtensionSnapshot = undefined;
  }
});
