import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { act } from "react";
import sessionHealth from "../../../schema/fixtures/session-scan-health.json";
import sessionSource from "../../../schema/fixtures/session-source.json";
import initialAppearances from "../../../schema/fixtures/initial-appearance.json";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { enabledSourceCount } from "../captureSources";
import type { ExtensionRequest, ExtensionResponse, InstalledPlugin } from "../extensionTypes";
import type { MicrophoneChoices, StatusSnapshot } from "../backendTypes";
import type { Lang } from "../i18n";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";
import type { Panel, Subpage } from "./pages";

let applyMockSource = false;
let extensionRequest: ((request: ExtensionRequest) => ExtensionResponse | Promise<ExtensionResponse> | undefined) | undefined;
let picker: ((directory: boolean) => string | null) | undefined;
let currentExtensionSnapshot: (() => StatusSnapshot) | undefined;
let extensionRun: ((id: string) => StatusSnapshot) | undefined;
let exclusions: import("./SourceTypes").ScreenExclusions;
let sessions: import("./SourceTypes").SessionState;
let sessionToolsUnavailable = false;
let importSession: (source: string) => Promise<import("./SourceTypes").SessionImportReceipt>;
let health: import("./SourceTypes").SourceHealth | undefined;
let microphones: MicrophoneChoices;
const calls = { sources: [] as [string, boolean][], microphones: [] as string[], language: 0 };
mock.module("../api", () => ({
  hubRequest: async () => { throw new Error("not part of this test"); },
  auditTarget: async () => null,
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    source: async (source: string, enabled: boolean) => { calls.sources.push([source, enabled]); return applyMockSource
      ? (await import("../mock")).mockCommand("set_source_enabled", { source, enabled })
      : snapshot();
    },
    openLanguageSettings: async () => { calls.language += 1; },
    runSource: async () => { throw "background_unavailable"; },
    pickExtensionPath: async (directory: boolean) => picker?.(directory),
    manageExtension: async (request: ExtensionRequest) => extensionRequest?.(request),
    runExtension: async (id: string) => extensionRun?.(id),
    microphones: async () => microphones,
    setMicrophone: async (setting: string) => {
      calls.microphones.push(setting);
      microphones = { ...microphones, setting };
    },
    audioRetention: async () => 7,
    purgeAudio: async () => {},
    status: async () => currentExtensionSnapshot?.() ?? snapshot(),
    sessionTools: async () => {
      if (sessionToolsUnavailable) throw new Error("tool settings unavailable");
      return sessions;
    },
    importRecentSession: (source: string) => importSession(source),
    setSessionTool: async (source: string, enabled: boolean) => {
      sessions = { ...sessions, tools: sessions.tools.map(tool => tool.source === source ? { ...tool, enabled } : tool) };
      return sessions;
    },
    sourceHealth: async () => health,
    screenExclusions: async () => exclusions,
    setScreenExclusion: async (kind: "site" | "app", value: string, excluded: boolean) => {
      const active = exclusions.active?.filter(rule => rule.kind !== kind || rule.value !== value) ?? [];
      if (excluded) active.push({ kind, value, since: 1 });
      exclusions = { ...exclusions, active };
      return exclusions;
    },
  },
}));
const { frontPage, SettingsStage } = await import("./testing");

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
  screen: { acceptedTotal: 0, ocrLanguage: overrides.language ?? "chinese" },
  delivery: { waiting: 0 },
  audio: { state: "recording", today: 0, pending: 0, unreadable: 0 },
});

const open = (panel: Panel, current: StatusSnapshot, page?: Subpage, lang: Lang = "en") =>
  render(<SettingsStage panel={panel} page={page} snapshot={current} lang={lang} />);
const row = (container: HTMLElement, title: string) =>
  [...frontPage(container).querySelectorAll<HTMLElement>(".row")].find(item => item.querySelector(".row-text")?.firstChild?.textContent === title)!;
const link = (container: HTMLElement, title: string) => row(container, title).querySelector(".row-link");
const toggle = (container: HTMLElement, title: string) => row(container, title).querySelector("[role=switch]");
const goBack = (container: HTMLElement) => click(byText(container, "button", "Toolbar back"));

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  sessionToolsUnavailable = false;
  calls.sources = []; calls.language = 0; overrides = {};
  calls.microphones = [];
  microphones = { setting: "builtin", listed: true, devices: [] };
  exclusions = { active: [], recentApps: [] };
  sessions = { scanned: true, tools: [
    { source: "codex.session", enabled: true, scan: "found" },
    { source: "trae.session", enabled: true, scan: "no_transcript" },
  ] };
  health = undefined;
  importSession = async () => { throw "source_failed"; };
});

test("recording settings use the reader's colored source marks and the desktop WeChat identity", async () => {
  const view = await open("sources", snapshot());
  const marks = () => [...frontPage(view.container).querySelectorAll(".row .source-icon-plate")].map(icon => icon.getAttribute("data-glyph"));
  try {
    expect(marks()).toEqual(["wave", "sparkle", "app-window", "chats-circle"]);
    await click(link(view.container, "Screen and web"));
    expect(marks()).toEqual(["app-window", "file-text", "globe"]);
  } finally { await view.unmount(); }
});

test("saved screenshots are managed beside screen recording, outside data management", async () => {
  const runtime = globalThis as typeof globalThis & { isTauri?: boolean };
  runtime.isTauri = true;
  const changes: unknown[] = [];
  mockIPC((name, args) => {
    if (name === "visual_update") changes.push(args);
    return { revision: 1, local: true, configured: true, cloud: false, save: true, days: 30 };
  });
  try {
    const screen = await open("sources", snapshot(), { page: "screenSources" }, "zh");
    try {
      const page = frontPage(screen.container);
      expect(page.textContent).not.toContain("保存窗口截图");
      expect(toggle(screen.container, "不自动清除截图").getAttribute("aria-checked")).toBe("false");
      expect(row(screen.container, "截图保留天数").querySelector("input")?.value).toBe("30");
      expect(page.textContent).toContain("清除本机截图");
    } finally { await screen.unmount(); }
    const data = await open("advanced", snapshot(), undefined, "zh");
    try {
      expect(frontPage(data.container).textContent).not.toContain("清除本机截图");
      expect(changes).toHaveLength(0);
    } finally { await data.unmount(); }
  } finally {
    clearMocks();
    delete runtime.isTauri;
  }
});

test("Sources group conversations, computer activity and added products without exposing installation", async () => {
  const view = await open("sources", snapshot());
  const titles = () => [...frontPage(view.container).querySelectorAll("section.section")].map(section =>
    [section.getAttribute("aria-label"), ...[...section.querySelectorAll(".row .row-text")].map(item => item.firstChild?.textContent)]);
  expect(titles()).toEqual([
    ["Conversations", "Recording", "AI sessions"],
    ["Computer activity", "Screen and web"],
    ["Source plugins", "WeChat conversations"],
    [null, "Import and summarize history"],
  ]);
  expect(link(view.container, "AI sessions")?.getAttribute("aria-label")).toEndWith("View details");
  expect(row(view.container, "Screen and web").textContent).toContain("3 on");
  await click(link(view.container, "Screen and web"));
  expect(titles()).toEqual([[null, "Screen activity", "Screen text", "Browser"], ["Exclude on this computer"]]);
  expect(toggle(view.container, "Screen text")?.getAttribute("aria-checked")).toBe("true");
  expect(row(view.container, "Screen text").textContent).toContain("Recording");
  await click(toggle(view.container, "Screen text"));
  expect(calls.sources).toEqual([["ocr", false]]);
  await view.unmount();
});

test("a built-in source explains when the backend became unavailable during a manual run", async () => {
  const view = await open("sources", snapshot(), { page: "source", id: "browser" });
  await click(byText(frontPage(view.container), "button", "Run"));
  expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("background service isn’t ready");
  await view.unmount();
});

test("Manual plugin runs show a starting backend and adopt the status of a run already in progress", async () => {
  const id = "ext-paper-kite";
  const state = (running: boolean): StatusSnapshot => ({
    ...snapshot(), extensionSources: { available: true, items: [{ id, name: "Paper Kite", enabled: true, running }] },
  });
  extensionRequest = () => ({});
  let attempts = 0;
  extensionRun = source => {
    expect(source).toBe(id);
    if (++attempts === 1) throw "background_unavailable";
    return state(true);
  };
  const view = await open("sources", state(false));
  try {
    await click(link(view.container, "Paper Kite"));
    await click(byText(frontPage(view.container), "button", "Run"));
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe("Device connection to the background service is unavailable");
    await click(byText(frontPage(view.container), "button", "Run"));
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
    expect(row(view.container, "Last run").textContent).toContain("Running…");
    const working = byText(frontPage(view.container), "button", "Run") as HTMLButtonElement;
    expect(working.disabled).toBe(true);
    await click(working);
    expect(attempts).toBe(2);
  } finally {
    await view.unmount();
    extensionRequest = undefined;
    extensionRun = undefined;
  }
});

test("Screen text says what it needs: Screen activity first, or a Chinese language pack", async () => {
  const screen = { page: "screenSources" } as const;
  for (const [given, text] of [
    [{ screen: false }, "Turn on Screen activity first"], [{ ocr: false }, "Off"],
    [{ language: "english" }, "English only"], [{ language: "other" }, "No Chinese recognition"],
  ] as [Overrides, string][]) {
    overrides = given;
    const view = await open("sources", snapshot(), screen);
    expect(row(view.container, "Screen text").textContent).toContain(text);
    await view.unmount();
  }

  overrides = { language: "english" };
  const list = await open("sources", snapshot());
  expect(row(list.container, "Screen and web").querySelector(".row-value.attention")?.textContent).toBe("Needs attention");
  await list.unmount();

  for (const [language, text] of [
    ["english", "To recognize Chinese, add Simplified Chinese"], ["other", "To recognize Chinese, add Simplified Chinese"], ["none", "No text-recognition language is installed."],
  ] as [StatusSnapshot["screen"]["ocrLanguage"], string][]) {
    overrides = { language };
    const view = await open("sources", snapshot(), { page: "source", id: "ocr" });
    expect(view.container.textContent).toContain("Turning this off doesn’t affect screenshot storage.");
    expect(view.container.textContent).toContain(text);
    await click(byText(frontPage(view.container), "button", "Open language settings"));
    await view.unmount();
  }
  expect(calls.language).toBe(3);

  // With Chinese available there is nothing to add: no hint and no button.
  overrides = {};
  const view = await open("sources", snapshot(), { page: "source", id: "ocr" });
  expect(byText(view.container, "button", "Open language settings")).toBeUndefined();
  await view.unmount();
});

test("microphone choices name the available default and treat old preferences as built-in", async () => {
  for (const [lang, label] of [["en", "Built-in microphone (default)"], ["zh", "自带麦克风（默认）"]] as const) {
    for (const setting of ["auto", ""]) {
      microphones = { setting, listed: true, devices: [
        { id: "array", name: "Microphone array", bluetooth: false, built_in: true },
      ] };
      const view = await open("sources", snapshot(), { page: "source", id: "audio" }, lang);
      try {
        const select = frontPage(view.container).querySelector<HTMLSelectElement>("select.value-select")!;
        expect(select.value).toBe("builtin");
        expect([...select.options].map(option => option.value)).toEqual(["builtin", "system", "array"]);
        expect(select.options[0].textContent).toBe(label);
      } finally { await view.unmount(); }
    }
  }

  microphones = { setting: "system", listed: true, devices: [
    { id: "usb", name: "USB microphone", bluetooth: false, built_in: false },
  ] };
  const desktop = await open("sources", snapshot(), { page: "source", id: "audio" });
  try {
    const select = frontPage(desktop.container).querySelector<HTMLSelectElement>('select[aria-label="Microphone"]')!;
    expect(select.options[0].textContent).toBe("Automatic (default)");
    await act(async () => {
      select.value = "builtin";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(calls.microphones).toEqual(["builtin"]);
  } finally { await desktop.unmount(); }
});

test("recording settings explain the built-in fallback when the selected microphone disconnects", async () => {
  const current = snapshot();
  current.audio.micNotice = "disconnected_using_builtin";
  for (const [lang, message] of [
    ["en", "The selected microphone is disconnected. Using the built-in microphone for now."],
    ["zh", "所选麦克风已断开，暂用自带麦克风。"],
  ] as const) {
    const view = await open("sources", current, { page: "source", id: "audio" }, lang);
    try { expect(frontPage(view.container).textContent).toContain(message); }
    finally { await view.unmount(); }
  }
});

test("recording settings show storage and background transcription failures", async () => {
  const current = snapshot();
  current.audio = { ...current.audio, state: "failed", failure: "storage", maintenanceFailures: ["worker_launch_failed", "sync_cleanup_failed"] };
  const view = await open("sources", current, { page: "source", id: "audio" });
  const page = frontPage(view.container);
  expect(page.textContent).toContain("Audio storage is unavailable. Check disk space and restart Tacit.");
  expect(page.textContent).toContain("Transcription couldn't start. Reinstall Tacit");
  expect(page.textContent).toContain("Couldn't clear audio during sync.");
  await view.unmount();
});

test("recording says where speech is turned into text", async () => {
  const { transcriptionApi } = await import("./TranscriptionApi");
  const { settings } = await transcriptionApi.status();
  try {
    for (const [mode, summary, note] of [
      ["local", "On-device transcription", "Conversations you take part in are transcribed and stored as encrypted audio on this PC."],
      ["cloud", "Cloud transcription", "Cloud transcription sends speech clips to"],
    ] as const) {
      await transcriptionApi.save({ ...settings, mode });
      const view = await open("sources", snapshot());
      // As on the Mac, nothing follows the transcription mode while there is nothing to count.
      expect(row(view.container, "Recording").querySelector(".row-sub")?.textContent).toBe(summary);
      await click(link(view.container, "Recording"));
      expect(frontPage(view.container).querySelector(".row-sub")?.textContent).toContain(note);
      await view.unmount();
    }
  } finally { await transcriptionApi.save(settings); }
});

test("WeChat is added and enabled on demand and stays in the list after turning it off and reopening", async () => {
  const { mockCommand } = await import("../mock");
  applyMockSource = true;
  const title = "WeChat conversations", current = () => mockCommand("get_status") as StatusSnapshot;
  let view = await open("sources", current());
  try {
    expect(toggle(view.container, title)).toBeNull();
    expect(row(view.container, title).textContent).toContain("open chat in WeChat’s main window");
    expect(row(view.container, title).textContent).toContain("unopened chats and drafts");
    expect(row(view.container, title).textContent).toContain("masked before text recognition");
    await click(byText(frontPage(view.container), "button", "Add and enable"));
    await settle();
    expect(calls.sources).toEqual([["wechat", true]]);
    expect(frontPage(view.container).querySelector("section")?.getAttribute("aria-label")).toBe(title);
    expect(frontPage(view.container).querySelector("[role=status]")?.textContent).toBe("2 new messages in “纸鸢样机小组”");
    expect(frontPage(view.container).textContent).toContain("Last read");
    await goBack(view.container);
    expect(row(view.container, title).textContent).toContain("2 new messages in “纸鸢样机小组”");
    expect(toggle(view.container, title)?.getAttribute("aria-checked")).toBe("true");
    await click(toggle(view.container, title));
    await view.unmount();

    view = await open("sources", current());
    expect(row(view.container, title).textContent).toContain("The open chat in WeChat");
    expect(toggle(view.container, title)?.getAttribute("aria-checked")).toBe("false");
    await click(link(view.container, title));
    await click(toggle(view.container, title));
    expect(calls.sources).toEqual([["wechat", true], ["wechat", false], ["wechat", true]]);
  } finally {
    mockCommand("set_source_enabled", { source: "wechat", enabled: false });
    applyMockSource = false;
    await view.unmount();
  }
});

test("an enabled WeChat source is shown directly in the Chinese list", async () => {
  overrides = { wechat: true, wechatAdded: true };
  const view = await open("sources", snapshot(), undefined, "zh");
  expect(toggle(view.container, "微信对话")?.getAttribute("aria-checked")).toBe("true");
  expect(view.container.textContent).toContain("微信窗口里打开的聊天");
  expect(byText(view.container, "button", "添加并开启")).toBeUndefined();
  await view.unmount();
});

test("opening saved WeChat conversations keeps the source off", async () => {
  overrides = { wechat: false, wechatAdded: true };
  const searches: string[] = [];
  const view = await render(<SettingsStage panel="sources" page={{ page: "source", id: "wechat" }}
    snapshot={snapshot()} searchSource={source => searches.push(source)} />);
  try {
    await click(link(view.container, "Find WeChat conversations from Windows"));
    expect(searches).toEqual(["windows.wechat"]);
    expect(calls.sources).toEqual([]);
  } finally { await view.unmount(); }
});

test("an updated plugin asks for new path access, explains that it turns off, and resumes only when enabled", async () => {
  const plugin: InstalledPlugin = {
    manifest: {
      id: "ext-paper-kite", name: "Paper Kite Import", version: "1.0", description: "Reads fictional notes",
      permissions: ["Read one file"],
      config: [{ key: "path", label: "Input file", type: "string", required: true }],
    },
    origin: "C:\\Synthetic\\plugin",
    values: { path: "C:\\Synthetic\\previous.txt" },
  };
  const input = "C:\\Synthetic\\paper-kite.txt";
  let enabled = false;
  const current = (): StatusSnapshot => ({
    ...snapshot(), settings: { ...snapshot().settings, wechatAdded: true, wechat: true },
    extensionSources: { available: true, items: [{ id: plugin.manifest.id, name: plugin.manifest.name, enabled, running: false }] },
  });
  currentExtensionSnapshot = current;
  picker = () => input;
  const code = { contentHash: "fixture-hash" };
  const updatedManifest = { ...plugin.manifest, access: { readFiles: ["path"] } };
  const prepared = deferred<ExtensionResponse>();
  extensionRequest = request => {
    if (request.action === "prepare") return prepared.promise;
    if (request.action === "install") {
      expect(request.values).toEqual({ path: input });
      plugin.values = request.values;
      plugin.manifest = updatedManifest;
    } else if (request.action === "enable") enabled = request.enabled;
    return { plugin: { ...plugin, ...code } };
  };
  const searches: string[] = [];
  const view = await render(<SettingsStage panel="sources" page={{ page: "source", id: plugin.manifest.id }}
    snapshot={current()} searchSource={source => searches.push(source)} />);
  try {
    await click(link(view.container, "Find saved records"));
    expect(searches).toEqual(["plugin.ext_paper_kite"]);
    expect(enabled).toBe(false);
    expect(view.container.textContent).toContain("Plugin purpose");
    expect(view.container.textContent).toContain("Plugins can only read approved content");
    // Windows asks no permission for the files a plugin reads, so there is no privacy settings button to open.
    expect(view.container.textContent).not.toContain("privacy settings");
    await click(byText(frontPage(view.container), "button", "Check for updates…"));
    expect(view.container.textContent).not.toContain("Processing…");
    await settle(375);
    expect(view.container.textContent).toContain("Processing…");
    await act(async () => prepared.resolve({ preview: { ...plugin, ...code, manifest: updatedManifest, ticket: "fake-preview-ticket", updating: true } }));
    expect(view.container.textContent).toContain("Update source plugin");
    expect(view.container.textContent).not.toContain("Processing…");
    const install = byText(frontPage(view.container), "button", "Confirm update and disable") as HTMLButtonElement;
    expect(install.disabled).toBe(true);
    expect(frontPage(view.container).textContent).toContain("New in this version");
    expect(frontPage(view.container).textContent).not.toContain("previous.txt");
    expect(view.container.textContent).toContain("The code is unchanged. Reinstalling will still turn off the plugin.");
    expect(view.container.textContent).toContain("Updates keep your progress. Turn the plugin back on when ready.");
    expect(view.container.textContent).toContain("Read-only access");
    expect(view.container.textContent).toContain("Read one file");
    await click(byText(frontPage(view.container), "button", "Choose file…"));
    expect(frontPage(view.container).querySelector<HTMLInputElement>('input[aria-label="Input file (required)"]')?.value).toBe(input);
    expect(view.container.textContent).toContain("Currently allowed: Unspecified");
    expect(install.disabled).toBe(false);
    await click(install);
    expect(plugin.values).toEqual({ path: input });
    expect(frontPage(view.container).textContent).toContain("Installed. Confirm the configuration before enabling it.");
    await goBack(view.container);
    await click(toggle(view.container, "Paper Kite Import"));
    expect(toggle(view.container, "Paper Kite Import")?.getAttribute("aria-checked")).toBe("true");
    expect(enabledSourceCount(current().settings, current().extensionSources)).toBe(7);
    enabled = false;
    expect(enabledSourceCount(current().settings, current().extensionSources)).toBe(6);
  } finally {
    await view.unmount();
    picker = undefined;
    extensionRequest = undefined;
    currentExtensionSnapshot = undefined;
  }
});


test("the first-open appearance follows the shared new and existing installation examples", async () => {
  const { initialAppearance } = await import("../appearance");
  for (const { existing, saved, expected } of initialAppearances) expect(initialAppearance(saved, existing)).toBe(expected);
});

test("an exclusion can be added and resumed from the screen and web page linked by Privacy", async () => {
  const view = await open("privacy", snapshot());
  await click(link(view.container, "Exclude apps and websites"));
  const front = frontPage(view.container);
  const input = front.querySelector<HTMLInputElement>('input[aria-label="Domain or URL"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "private.example");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
  expect(front.textContent).toContain("private.example");
  await click(front.querySelector('button[aria-label="Resume recording private.example"]'));
  expect(front.textContent).not.toContain("private.example");
  await view.unmount();
});

test.each(["zh", "en"] as const)("session notices distinguish verified read failures and preserve last received (%s)", async lang => {
  health = { issues: [], session_last_received: sessionHealth.source_health.session_last_received };
  for (const sample of sessionHealth.cases) {
    sessions = { scanned: sample.scan !== null, tools: [{
      source: "codex.session", enabled: !sample.disabled, scan: sample.scan as import("./SourceTypes").SessionScan | null,
    }] };
    const device = { ...snapshot(), sourceDevice: "win-sample01", paused: !!sample.paused };
    const view = await open("sources", device, { page: "source", id: "agent-sessions" }, lang);
    try {
      const codex = row(view.container, "Codex");
      expect(codex.textContent).toContain(lang === "zh" ? "最近入库" : "Last saved");
      expect(codex.querySelector(".session-note.attention")?.textContent).toBe(sample[lang]);
    } finally { await view.unmount(); }
  }
});

test("session tool switches keep their order and reports distinguish last recorded, quiet and unreadable", async () => {
  health = { issues: [{ kind: "quiet_source", source: "codex.session", tool: "Codex", foreground_minutes: 26 }],
    session_last_received: { "codex.session": "2026-12-15T10:00:00Z" } };
  const view = await open("sources", { ...snapshot(), sourceDevice: "win-sample01" }, { page: "source", id: "agent-sessions" });
  const order = () => [...frontPage(view.container).querySelectorAll(".service-icon")].map(el => el.getAttribute("data-service"));
  const before = order();
  expect(before.slice(0, 3)).toEqual(["claude-code", "codex", "antigravity"]);
  expect(row(view.container, "Codex").textContent).toContain("Last saved");
  expect(row(view.container, "Codex").textContent).toContain("during 26 min of use");
  expect(row(view.container, "TRAE").textContent).toContain("No readable local transcript");
  await click(toggle(view.container, "Codex"));
  expect(toggle(view.container, "Codex")?.getAttribute("aria-checked")).toBe("false");
  expect(toggle(view.container, "TRAE")?.getAttribute("aria-checked")).toBe("true");
  expect(row(view.container, "Codex").textContent).not.toContain("during 26 min of use");
  expect(order()).toEqual(before);
  await view.unmount();
});

test("Return only opens an unambiguous tool, never starts recording or confirms a composition", async () => {
  const view = await open("sources", snapshot(), undefined, "zh");
  try {
    const page = () => frontPage(view.container);
    const finder = page().querySelector<HTMLInputElement>('input[aria-label="查找来源或工具"]')!;
    const type = (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(finder, text);
      finder.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const enter = (composing = false) => act(async () => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      Object.defineProperty(event, "isComposing", { value: composing });
      finder.dispatchEvent(event);
    });
    await type("微信");
    await enter();
    expect(page().textContent).toContain("添加并开启");
    expect(calls.sources).toEqual([]);
    await type("腾讯");
    await enter();
    expect(page().contains(finder)).toBe(true);
    await type("Chrome");
    await enter();
    expect(page().textContent).toContain("截图识字");
    await goBack(view.container);
    await type("Codex");
    await enter(true);
    expect(page().contains(finder)).toBe(true);
    await enter();
    expect(page().textContent).toContain("补录最近 7 天");
    expect(calls.sources).toEqual([]);
  } finally { await view.unmount(); }
});

test("an unavailable switch has a safe retry and never prevents opening saved conversations", async () => {
  sessionToolsUnavailable = true;
  const searches: string[] = [];
  const view = await render(<SettingsStage panel="sources" page={{ page: "source", id: "codex.session" }}
    snapshot={snapshot()} searchSource={source => searches.push(source)} />);
  try {
    const page = () => frontPage(view.container);
    expect(page().textContent).toContain("Tool settings are unavailable");
    expect(page().querySelector("[role=switch]")).toBeNull();
    expect(page().textContent).not.toContain("Import the last 7 days");
    await click(link(view.container, "Find saved conversations"));
    expect(searches).toEqual(["codex.session"]);
    sessionToolsUnavailable = false;
    await click(byText(page(), "button", "Retry"));
    expect(toggle(view.container, "Codex")?.getAttribute("aria-checked")).toBe("true");
    expect(page().textContent).toContain("Import the last 7 days");
    expect(calls.sources).toEqual([]);
  } finally { await view.unmount(); }
});

test("find a product by name, retry just that tool, and search its history even when off", async () => {
  const { source } = sessionSource;
  const ran: string[] = [], searches: string[] = [];
  const pending = deferred<import("./SourceTypes").SessionImportReceipt>();
  importSession = async key => {
    ran.push(key);
    if (ran.length === 1) throw "background_unavailable";
    return pending.promise;
  };
  sessions.tools.push({ source, enabled: true, scan: "unavailable" });
  health = { issues: [], session_last_received: { [source]: sessionSource.record.t_end } };
  const view = await render(<SettingsStage panel="sources" snapshot={{ ...snapshot(), sourceDevice: "win-example" }}
    searchSource={id => searches.push(id)} lang="zh" />);
  const page = () => frontPage(view.container);
  try {
    const finder = page().querySelector<HTMLInputElement>('input[aria-label="查找来源或工具"]')!;
    const type = (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(finder, text);
      finder.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type("不支持的产品");
    expect(page().textContent).toContain("没有匹配的来源");
    await type("腾讯 办公");
    expect(page().querySelectorAll(".service-icon")).toHaveLength(1);
    await click(link(view.container, "WorkBuddy"));
    expect(page().textContent).toContain("任务主对话");
    expect(page().textContent).toContain("暂时无法读取");
    expect(page().textContent).toContain("本机最近入库");
    expect(page().textContent).toContain("搜索结果按会话时间排列");
    expect(page().textContent).toContain("约每 5 分钟");
    expect(page().textContent).toContain("首次默认读取最近 7 天");
    expect(page().textContent).toContain("恢复后也不会补录");
    expect(page().textContent).toContain("先在 WorkBuddy 侧栏");
    expect(calls.sources).toHaveLength(0);
    expect(ran).toHaveLength(0);
    await click(byText(page(), "button", "补录"));
    expect(page().textContent).toContain("后台服务还没准备好");
    expect(page().querySelectorAll(".attention[role=status]")).toHaveLength(1);
    await click(byText(page(), "button", "重试"));
    expect(page().textContent).toContain("正在补录");
    expect(page().textContent).not.toContain("暂时无法读取会话");
    expect(page().textContent).not.toContain("先在 WorkBuddy 侧栏");
    expect((byText(page(), "button", "补录") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => pending.resolve({ accepted: 2, duplicates: 1, failed: false, skippedLines: true, scan: "found" }));
    expect(page().textContent).toContain("新增 2 条");
    expect(page().textContent).toContain("跳过 1 条重复记录");
    expect(page().textContent).toContain("已跳过无法识别的内容");
    expect(ran).toEqual([source, source]);
    await click(link(view.container, "查找已保存的会话"));
    expect(searches).toEqual([source]);
    await click(toggle(view.container, "WorkBuddy"));
    expect(byText(page(), "button", "补录")).toBeUndefined();
    await click(link(view.container, "查找已保存的会话"));
    expect(searches).toEqual([source, source]);
    expect(calls.sources).toHaveLength(0);
    await goBack(view.container);
    expect(finder.value).toBe("腾讯 办公");
    expect(toggle(view.container, "WorkBuddy")?.getAttribute("aria-checked")).toBe("false");
  } finally { await view.unmount(); }
});

test.each(["unavailable", "waiting"] as const)("the first %s scan survives another tool's import and does not mark others checked", async scan => {
  const { source, otherSource, uncheckedSource } = sessionSource;
  sessions = { scanned: false, tools: [source, otherSource, uncheckedSource].map(key =>
    ({ source: key, enabled: true, installed: true, scanned: false, scan: null })) };
  const ran: string[] = [];
  importSession = async key => {
    ran.push(key);
    const result = key === source ? scan : null;
    sessions = { ...sessions, tools: sessions.tools.map(tool =>
      tool.source === key ? { ...tool, scanned: true, scan: result } : tool) };
    return { accepted: 0, duplicates: 0, failed: false, skippedLines: false, scan: result };
  };
  const view = await open("sources", snapshot(), { page: "source", id: "agent-sessions" });
  const page = () => frontPage(view.container);
  try {
    for (const name of ["WorkBuddy", "Codex"]) {
      await click(link(view.container, name));
      expect(page().textContent).toContain("Not scanned yet");
      await click(byText(page(), "button", "Import"));
      await settle();
      await goBack(view.container);
    }
    expect(row(view.container, "WorkBuddy").textContent).toContain(scan === "waiting" ? "Pending" : "temporarily unavailable");
    expect(row(view.container, "Codex").textContent).toContain("No local sessions found");
    expect(row(view.container, "Claude Code").textContent).toContain("Not scanned yet");
    await click(link(view.container, "WorkBuddy"));
    expect(page().textContent).toContain(scan === "waiting" ? "New messages are pending" : "temporarily unavailable");
    expect(page().textContent).not.toContain("No new records");
    expect(ran).toEqual([source, otherSource]);
  } finally { await view.unmount(); }
});

test("a paused or disabled source keeps history available without starting a reader", async () => {
  const searches: string[] = [];
  for (const [paused, master, expected] of [[true, true, "Recording paused"], [false, false, "AI session recording is off"]] as const) {
    const current = snapshot();
    current.settings.agentSessions = master;
    current.paused = paused;
    const view = await render(<SettingsStage panel="sources" page={{ page: "source", id: "agent-sessions" }}
      snapshot={current} searchSource={source => searches.push(source)} />);
    try {
      await click(link(view.container, "Codex"));
      expect(frontPage(view.container).textContent).toContain(expected);
      expect(frontPage(view.container).textContent).not.toContain("Import the last 7 days");
      await click(link(view.container, "Find saved conversations"));
    } finally { await view.unmount(); }
  }
  expect(searches).toEqual(["codex.session", "codex.session"]);
  expect(calls.sources).toEqual([]);
});

test("the overview shows incomplete WeChat and AI reads only while those sources are recording", async () => {
  overrides = { wechat: true, wechatAdded: true };
  health = { issues: [{ kind: "wechat_ocr_only", source: "windows.wechat" }] };
  const device = { ...snapshot(), sourceDevice: "win-sample01" };
  const view = await open("sources", device);
  expect(row(view.container, "WeChat conversations").textContent).toContain("messages were read from screenshots");
  expect(row(view.container, "AI sessions").textContent).toContain("Some sessions couldn't be read for TRAE");
  await view.unmount();

  const paused = await open("sources", { ...device, paused: true });
  expect(row(paused.container, "WeChat conversations").textContent).not.toContain("screenshots");
  expect(row(paused.container, "AI sessions").textContent).not.toContain("couldn't be read");
  await paused.unmount();
});

test("unreadable exclusions show why screen and browser recordings have paused", async () => {
  exclusions = { active: null, recentApps: [] };
  const view = await open("sources", { ...snapshot(), screenExclusionsBlocked: true });
  expect(link(view.container, "AI sessions")?.getAttribute("aria-label")).toEndWith("View details");
  expect(row(view.container, "Screen and web").textContent).toContain("Needs attention");
  await click(link(view.container, "Screen and web"));
  expect(row(view.container, "Browser").textContent).toContain("Recording paused because exclusions couldn't be read");
  expect(frontPage(view.container).querySelector('[role="alert"]')?.textContent).toContain("Screen and web recording is paused");
  expect(frontPage(view.container).querySelector('input[aria-label="Domain or URL"]')).toBeNull();
  await view.unmount();
});


test("plugin settings keep a cleared default empty and require saving or reverting before an update", async () => {
  const field = { key: "limit", label: "Limit", type: "number" as const, default: 10 };
  const plugin: InstalledPlugin = {
    manifest: { id: "ext-paper-kite", name: "Paper Kite", version: "1", description: "Synthetic notes", permissions: [], config: [field] },
    origin: "C:\\Synthetic\\plugin",
    values: { limit: 10 },
  };
  const current = { ...snapshot(), extensionSources: { available: true, items: [{
    id: plugin.manifest.id, name: plugin.manifest.name, enabled: false, running: false,
  }] } };
  extensionRequest = request => {
    if (request.action === "configure") {
      expect(request.values).toEqual({ limit: "" });
      plugin.values = {};
    }
    return { plugin: { ...plugin } };
  };
  const view = await open("sources", current, { page: "source", id: plugin.manifest.id });
  try {
    const page = frontPage(view.container);
    const update = byText(page, "button", "Check for updates…") as HTMLButtonElement;
    const limit = page.querySelector<HTMLInputElement>('input[aria-label="Limit"]')!;
    const enter = (value: string) => act(async () => {
      const key = Object.keys(limit).find(key => key.startsWith("__reactProps"))!;
      const props = (limit as unknown as Record<string, { onChange: (event: { currentTarget: { value: string } }) => void }>)[key];
      props.onChange({ currentTarget: { value } });
    });
    expect(page.querySelector("details")?.open).toBe(false);
    expect(page.textContent).toContain("Access is limited to plugin code and its saved progress");
    await enter("fictional");
    expect(page.querySelector('[role="alert"]')?.textContent).toBe("Enter a valid number");
    expect((byText(page, "button", "Confirm scope and save") as HTMLButtonElement).disabled).toBe(true);
    expect(update.disabled).toBe(true);
    await click(byText(page, "button", "Revert changes"));
    expect(limit.value).toBe("10");
    expect(update.disabled).toBe(false);
    await enter("");
    await click(byText(page, "button", "Confirm scope and save"));
    expect(limit.value).toBe("");
    expect(page.textContent).toContain("Saved. Changes apply on the next run.");
    expect(update.disabled).toBe(false);
  } finally {
    await view.unmount();
    extensionRequest = undefined;
  }
});

test("deleting all original audio says when devices will remove it", async () => {
  const view = await open("sources", snapshot(), { page: "source", id: "audio" });
  try {
    await click(byText(frontPage(view.container), "button", "Delete…"));
    await click(byText(view.container.querySelector("dialog")!, "button.attention", "Delete"));
    expect(view.container.textContent).toContain("Devices will delete original audio the next time they sync.");
  } finally { await view.unmount(); }
});

test("recording explains its first download and reports download progress and failure differently", async () => {
  const current = snapshot();
  current.settings.audio = false;
  current.audio.modelsReady = false;
  let view = await open("sources", current);
  const notice = "Recording will start automatically after a one-time speech model download of about 280 MB.";
  try {
    expect(row(view.container, "Recording").textContent).toContain(notice);
    await click(link(view.container, "Recording"));
    expect(frontPage(view.container).textContent).toContain(notice);
  } finally { await view.unmount(); }

  current.settings.audio = true;
  current.audio.failure = "model_downloading";
  view = await open("sources", current, { page: "source", id: "audio" });
  try {
    expect(row(view.container, "Last run")).toBeUndefined();
    expect(byText(frontPage(view.container), "button", "Run")).toBeUndefined();
    expect(frontPage(view.container).querySelector(".settings-message[role=status]")?.textContent).toContain("Downloading about 280 MB for the speech model");
    expect(frontPage(view.container).querySelector('[role="alert"]')).toBeNull();
  } finally { await view.unmount(); }

  current.audio.failure = "model_failed";
  current.audio.modelError = "disk";
  view = await open("sources", current, { page: "source", id: "audio" });
  try {
    expect(frontPage(view.container).querySelector('[role="alert"]')?.textContent).toContain("Free up disk space");
  } finally { await view.unmount(); }
});

test("an installed AI tool without a transcript has a status, and paused sources replace Run with a notice", async () => {
  sessions = { scanned: true, tools: [{ source: "cursor.session", installed: true, enabled: true, scan: null }] };
  const current = snapshot();
  current.agentSessions = { running: false, accepted: 0, lastRunAt: "2026-01-01T10:00:00Z" };
  let view = await open("sources", current, { page: "source", id: "agent-sessions" });
  try {
    expect(row(view.container, "Last scan").textContent).toContain("No new records");
    expect(row(view.container, "Status")).toBeUndefined();
    expect(row(view.container, "Cursor").textContent).toContain("No local sessions found");
  } finally { await view.unmount(); }
  current.paused = true;
  view = await open("sources", current, { page: "source", id: "browser" });
  try {
    expect(row(view.container, "Last run").textContent).toContain("Recording paused");
    expect(byText(frontPage(view.container), "button", "Run")).toBeUndefined();
  } finally { await view.unmount(); }
});

test("plugin origins and idle descriptions appear with a complete last-run result", async () => {
  const current = snapshot();
  current.extensionSources = { available: true, items: [
    { id: "ext-kite", name: "Paper kite", enabled: false, origin: "local", description: "Reads kite notes", running: false },
    { id: "ext-stamps", name: "Stamp box", enabled: true, origin: "git", running: false, accepted: 2, elapsedSeconds: 3,
      warnings: ["One draft skipped", "Two pages ignored"] },
  ] };
  const view = await open("sources", current);
  try {
    expect(row(view.container, "Paper kite").textContent).toContain("Reads kite notesLocal");
    expect(row(view.container, "Stamp box").textContent).toContain("2 new records, took 3 sec, One draft skipped, Two pages ignoredGit");
  } finally { await view.unmount(); }
});

test("sources describe paused capture and a failed run with no detail", async () => {
  const paused = await open("sources", { ...snapshot(), paused: true }, undefined, "zh");
  try { expect(row(paused.container, "AI 会话").textContent).toContain("记录暂停中"); }
  finally { await paused.unmount(); }
  const failed = await open("sources", { ...snapshot(), agentSessions: { running: false, error: "" } });
  try { expect(row(failed.container, "AI sessions").textContent).toContain("Couldn't run"); }
  finally { await failed.unmount(); }
});

test("recording shows the transcription backlog and keeps microphone warnings during an interruption", async () => {
  const current = snapshot();
  const view = await open("sources", { ...current, audio: {
    ...current.audio, today: 2, pending: 3, sysReport: { phase: "interrupted", reason: "stream" },
    micIssue: "quiet", micNotice: "disconnected",
  } });
  try {
    // The Mac names the interruption in the list and lists every problem on the page.
    expect(row(view.container, "Recording").textContent).toContain("System audio interrupted");
    expect(row(view.container, "Recording").textContent).not.toContain("low for 10 minutes");
    await click(link(view.container, "Recording"));
    expect(frontPage(view.container).textContent).toContain("low for 10 minutes");
    const messages = [...frontPage(view.container).querySelectorAll(".settings-message, [role=alert], [role=status]")].map(item => item.textContent ?? "");
    expect(messages.findIndex(text => text.includes("low for 10 minutes")))
      .toBeLessThan(messages.findIndex(text => text.includes("Retrying automatically") || text.includes("still recording")));
    expect(frontPage(view.container).textContent).toContain("Choosing one automatically for now.");
  } finally { await view.unmount(); }
  const working = await open("sources", { ...current, audio: { ...current.audio, today: 2, pending: 3 } });
  try { expect(row(working.container, "Recording").textContent).toContain("2 conversations today, 3 conversations awaiting transcription"); }
  finally { await working.unmount(); }
});

test("paused sources still explain errors, with microphone permission ahead of recording failures", async () => {
  const current = snapshot();
  current.paused = true;
  current.settings.wechatAdded = current.settings.wechat = true;
  current.wechat.error = "";
  current.agentSessions.error = "Scan failed";
  current.browser.error = "Browser read failed";
  current.audio.micIssue = "blocked";
  current.audio.sysReport = { phase: "interrupted", reason: "stream" };
  const plugin = { id: "ext-paper-kite", name: "Paper Kite", enabled: true, running: false, error: "" };
  current.extensionSources = { available: true, items: [plugin] };
  extensionRequest = () => ({});
  const view = await open("sources", current);
  try {
    expect(row(view.container, "Recording").textContent).toContain("Microphone permission required");
    expect(row(view.container, "AI sessions").textContent).toContain("Scan failed");
    expect(row(view.container, "WeChat conversations").textContent).toContain("Couldn't run");
    expect(row(view.container, "Paper Kite").textContent).toContain("Couldn't run");
    await click(link(view.container, "Paper Kite"));
    expect(row(view.container, "Last run").textContent).toContain("Recording paused");
    expect(byText(frontPage(view.container), "button", "Run")).toBeUndefined();
    await goBack(view.container);
    await click(link(view.container, "Screen and web"));
    expect(row(view.container, "Browser").textContent).toContain("Browser read failed");
  } finally {
    await view.unmount();
    extensionRequest = undefined;
  }
});

test("manual source details distinguish running from never run", async () => {
  const current = snapshot();
  current.agentSessions.running = true;
  const running = await open("sources", current, { page: "source", id: "agent-sessions" }, "zh");
  try { expect(running.container.textContent).toContain("正在运行…"); }
  finally { await running.unmount(); }
  const never = await open("sources", current, { page: "source", id: "browser" }, "zh");
  try { expect(never.container.textContent).toContain("还没运行过"); }
  finally { await never.unmount(); }
});
