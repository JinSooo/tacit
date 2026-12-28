import { afterAll, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { OPENAI_PRESETS } from "../../../packages/model-settings/openai-presets";
import type { AgentState, StatusSnapshot } from "../backendTypes";
import type { GeneralSettings, ModelConfig, ModelSettings, ModelTiers, Tier } from "../settingsTypes";
import { click, byText, removeDom, render, settle } from "../testing";

const original: ModelConfig = { provider: "codex-cli", model: "sample-live" };
const other: ModelConfig = { provider: "claude-cli", model: "sample-day" };
const secret = "fictional-example-key";
const agent: AgentState = { id: "claude-desktop", label: "Claude Desktop", installed: true, connected: false };
let models: ModelSettings, tools: AgentState[], general: GeneralSettings, fail: boolean;
let agentNote: string | undefined;
let agentError: FakeRequestError | undefined;
let rejectedTier: Tier | undefined;
let tested: Array<{ tier: Tier; config: ModelConfig; key?: string }>, saved: ModelTiers[], agentWrites: boolean[];
const usageDetails = mock(async () => {});
const authorization = mock(async (_id: string) => {});
const cancelAuthorization = mock(async () => {});
const modelCatalog = mock(async () => ({ models: ["openrouter/example-from-catalog"] }));

class FakeRequestError extends Error {
  constructor(readonly status: number, readonly reason?: string, readonly serviceCode?: string) { super("x"); }
}
mock.module("../api", () => ({
  native: false,
  auditTarget: () => null,
  RequestError: FakeRequestError,
  hubRequest: async () => ({}),
  api: {
    models: async () => structuredClone(models),
    serviceStatus: async () => ({ distill: { last_ok_at: "2026-07-01T12:00:00Z" } }),
    generalSettings: async () => structuredClone(general),
    saveGeneral: async (fields: Partial<GeneralSettings>) => (general = { ...general, ...fields }),
    openStatus: usageDetails,
    authorizeOpenRouter: authorization,
    cancelOpenRouter: cancelAuthorization,
    modelCatalog,
    localModels: async () => ({ models: ["sample-local"] }),
    testModel: async (tier: Tier, config: ModelConfig, _language: string, key?: string) => {
      tested.push({ tier, config, key });
      if (tier === rejectedTier) throw "model_test_busy";
      return fail ? { ok: false, error: "auth", detail: null } : { ok: true, detail: null };
    },
    saveModels: async (tiers: ModelTiers, credentials: Partial<Record<Tier, string>>, revision: string) => {
      expect(revision).toBe("revision-example");
      saved.push(tiers);
      models.tiers = tiers;
      if (Object.values(credentials).includes(secret)) models.model_keys = [{
        slot: "model-example", provider: "openai-compatible", base_url: "https://openrouter.ai/api/v1", set: true,
      }];
      return structuredClone(models);
    },
    agentSettings: async () => ({ tools: structuredClone(tools), other_mcp: { command: "C:\\Example Files\\bun.exe", args: ["sample"] } }),
    setAgent: async (id: string, connected: boolean) => {
      if (agentError) throw agentError;
      agentWrites.push(connected);
      tools = tools.map(item => item.id === id ? { ...item, connected, latest_query: { at: "2026-07-01T12:00:00Z", ok: true, returned: true } } : item);
      return { tools: structuredClone(tools), note: agentNote };
    },
  },
}));

const { SettingsStage, frontPage } = await import("./testing");
beforeEach(() => {
  models = {
    tiers: { minute: original, hour: original, day: original }, revision: "revision-example", config_error: null,
    model_keys: [], keys: { anthropic: false, "openai-compatible": false }, last_failure_detail: {},
    openai_presets: OPENAI_PRESETS.map(preset => ({ ...preset, alternate_models: [...preset.alternate_models] })),
    providers: [
      { id: "codex-cli", label: "Codex", base_url: false, needs_key: false, models: { minute: "codex-example", hour: "codex-example", day: "codex-example" } },
      { id: "claude-cli", label: "Claude Code", base_url: false, needs_key: false, models: { minute: "claude-example", hour: "claude-example", day: "claude-example" } },
      { id: "openai-compatible", label: "Custom", base_url: true, needs_key: true },
    ],
  };
  general = {
    timeline_polish: "after_segment", daily_token_limit: null,
    ranges: { daily_token_limit: [1, 1_000_000_000] },
    model_usage: { today_tokens: 1200, average_daily_tokens: 3000, average_daily_timeline_tokens: 200, days_with_usage: 3 },
  };
  tools = [agent, { id: "codex", label: "Codex", installed: false, connected: false }];
  tested = []; saved = []; agentWrites = []; fail = false; agentNote = undefined; agentError = undefined; rejectedTier = undefined;
});
afterAll(removeDom);

const button = (parent: ParentNode, value: string) =>
  [...parent.querySelectorAll("button")].find(el => el.textContent?.trim() === value);
const input = (parent: ParentNode, label: string) => parent.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
async function type(element: HTMLInputElement, value: string) {
  const props = Object.keys(element).find(key => key.startsWith("__reactProps"))!;
  await act(async () => {
    element.value = value;
    (element as unknown as Record<string, { onChange?: (event: { target: HTMLInputElement }) => void }>)[props]
      .onChange?.({ target: element });
  });
}
async function submit(form: HTMLFormElement) {
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
}
async function choose(root: HTMLElement, query: string, service: string) {
  const dialog = frontPage(root).querySelector("dialog")!;
  await type(input(dialog, "Search providers or models"), query);
  await click(byText(dialog, ".ai-service-grid button", service));
}

test("service search finds a match outside the selected group and a failed test leaves the old service in use", async () => {
  fail = true;
  const view = await render(<SettingsStage panel="ai" />);
  try {
    const change = button(frontPage(view.container), "Change service…");
    expect(change?.getAttribute("aria-label")).toBe("Change service for all tasks");
    await click(change);
    await choose(view.container, "Claude Code", "Claude Code account");
    await click(button(frontPage(view.container), "Test and apply"));
    expect(frontPage(view.container).querySelector("[role=alert]")?.textContent).toContain("Check your API key");
    expect(tested.map(entry => entry.config.model)).toEqual(["claude-example"]);
    expect(saved).toEqual([]);
    await click(button(view.container, "Toolbar back"));
    await settle();
    expect(frontPage(view.container).textContent).toContain("Codex account");
  } finally { await view.unmount(); }
});

test("test and apply saves the destination key, then reopening replacement starts with an empty field", async () => {
  const view = await render(<SettingsStage panel="ai" page={{ page: "changeModel" }} />);
  try {
    await choose(view.container, "OpenRouter", "OpenRouter");
    const page = frontPage(view.container);
    await click(button(page, "Authorize…"));
    const dialog = page.querySelector("dialog")!;
    await type(input(dialog, "API key"), "bad");
    await submit(dialog.querySelector("form")!);
    expect(dialog.textContent).toContain("Use 8–1,024 letters, numbers, or symbols for the API key.");
    expect(dialog.textContent).not.toContain("Authorization did not finish");
    await type(input(dialog, "API key"), secret);
    await submit(dialog.querySelector("form")!);
    expect(page.querySelector('input[type="password"]')).toBeNull();
    await click(button(page, "Test and apply"));
    expect(tested[0]?.key).toBe(secret);
    expect(saved).toHaveLength(1);
    expect(page.textContent).toContain("Set");
    await click(button(page, "Choose a model"));
    expect(page.querySelector("dialog")?.textContent).toContain("openrouter/example-from-catalog");
    await click(button(page.querySelector("dialog")!, "Cancel"));
    await click(button(page, "Replace…"));
    expect(input(page.querySelector("dialog")!, "API key").value).toBe("");
    expect(page.textContent).not.toContain(secret);
  } finally { await view.unmount(); }
});

test("leaving a model page cancels the native authorization draft", async () => {
  const view = await render(<SettingsStage panel="ai" page={{ page: "changeModel" }} />);
  try {
    await choose(view.container, "OpenRouter", "OpenRouter");
    const page = frontPage(view.container);
    await click(button(page, "Authorize…"));
    await click(button(page.querySelector("dialog")!, "Authorize with OpenRouter"));
    expect(authorization).toHaveBeenCalledTimes(1);
    await click(button(view.container, "Toolbar back"));
    expect(cancelAuthorization).toHaveBeenCalledWith(authorization.mock.calls[0]![0]);
  } finally { await view.unmount(); }
});

test("editing one task keeps the other models, and use this setup for all tasks copies the selected setup", async () => {
  models.tiers!.day = other;
  const view = await render(<SettingsStage panel="ai" page={{ page: "models" }} />);
  try {
    const page = frontPage(view.container);
    const choose = (name: string) => [...page.querySelectorAll('button[aria-pressed]')].find(button => button.textContent?.startsWith(name));
    await click(choose("Live"));
    await type(input(page, "Model"), "live-example");
    await click(choose("Daily timeline"));
    await type(input(page, "Model"), "daily-example");
    fail = true;
    await click(button(page, "Test and apply"));
    expect(choose("Live")?.textContent).toContain("Couldn't connect.");
    expect(page.querySelector('[role="alert"]')?.textContent).toContain("Live: Check your API key");
    fail = false;
    await click(button(page, "Test and apply"));
    expect(saved.at(-1)).toEqual({ minute: { ...original, model: "live-example" }, hour: original, day: { ...other, model: "daily-example" } });
    await click(choose("Daily timeline"));
    await click(button(page, "Use this setup for all tasks"));
    await click(button(page, "Test and apply"));
    expect(Object.values(saved.at(-1)!).map(config => config.model)).toEqual(["daily-example", "daily-example", "daily-example"]);
  } finally { await view.unmount(); }
});

test("tool details show permissions before connecting and disconnect only after confirmation", async () => {
  const view = await render(<SettingsStage panel="ai" />);
  try {
    expect(frontPage(view.container).querySelector('img[src*="codex"]')).not.toBeNull(); // Summary provider still appears.
    expect(frontPage(view.container).querySelector('section[aria-label="Query records with AI tools"]')?.textContent).not.toContain("Codex");
    await click(button(frontPage(view.container), "Connect"));
    const page = frontPage(view.container);
    expect(page.textContent).toContain("Can search non-private records");
    expect(agentWrites).toEqual([]);
    await click(button(page, "Connect"));
    expect(page.textContent).toContain("Last read");
    expect(page.textContent).toContain("Quit and reopen Claude Desktop");
    await click(button(page, "Disconnect"));
    expect(agentWrites).toEqual([true]);
    await click(button(page.querySelector("dialog")!, "Cancel"));
    expect(agentWrites).toEqual([true]);
    await click(button(page, "Disconnect"));
    await click(button(page.querySelector("dialog")!, "Disconnect"));
    expect(agentWrites).toEqual([true, false]);
    expect(frontPage(view.container).querySelector('section[aria-label="Query records with AI tools"]')).not.toBeNull();
  } finally { await view.unmount(); }
});

test("a relay connection shows both direct-connection notices and links to background service settings", async () => {
  const show = mock(() => {});
  const snapshot = { remote: { mode: "remote", role: "admin", channel: { kind: "relay" } } } as StatusSnapshot;
  const view = await render(<SettingsStage panel="ai" remote snapshot={snapshot} canManage={false} show={show} />);
  try {
    const page = frontPage(view.container);
    expect(page.textContent).toContain("Connect directly to change model settings");
    expect(page.textContent).toContain("Connect directly to the remote background service to manage AI tools");
    expect(button(page, "Change service…")).toBeUndefined();
    await click(button(page, "Open Background service"));
    expect(show).toHaveBeenCalledWith("advanced", { page: "backend" });
  } finally { await view.unmount(); }
});

test("an offline administrator sees a single service error without relay or pairing advice", async () => {
  const snapshot = { remote: { mode: "remote", role: "admin", channel: { kind: "offline" } } } as StatusSnapshot;
  const view = await render(<SettingsStage panel="ai" remote snapshot={snapshot} canManage={false} />);
  try {
    const content = frontPage(view.container).textContent;
    expect(content?.match(/The background service is unavailable/g)).toHaveLength(1);
    expect(content).not.toContain("Connect directly");
    expect(content).not.toContain("new management invite");
  } finally { await view.unmount(); }
});

test("view and collection access require a new management invite even over relay", async () => {
  for (const [role, label, page] of [["view", "查看", "models"], ["collect", "采集", "agentInstructions"], ["view", "查看", "catchUp"]] as const) {
    const snapshot = { remote: { mode: "remote", role, channel: { kind: "relay" } } } as StatusSnapshot;
    const view = await render(<SettingsStage panel={page === "catchUp" ? "sources" : "ai"} page={{ page }}
      lang="zh" remote snapshot={snapshot} canManage={false} />);
    try {
      const content = frontPage(view.container).textContent;
      expect(content).toContain(`只有${label}权限`);
      expect(content).toContain("原后台的新管理邀请链接重新配对");
      expect(content).not.toContain("需要直连");
    } finally { await view.unmount(); }
  }
});

test("schedule shows the seven-day average and saves a daily limit in whole tokens", async () => {
  const view = await render(<SettingsStage panel="ai" page={{ page: "schedule" }} />);
  try {
    const page = frontPage(view.container);
    const metrics = [...page.querySelectorAll("dt")].map(dt => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(metrics).toEqual([
      ["Today", "1,200 tokens"], ["7-day average", "3,000 tokens"], ["Timeline, daily avg.", "200 tokens"],
    ]);
    const select = page.querySelector<HTMLSelectElement>('select[aria-label="Daily token limit"]')!;
    await act(async () => { select.value = "custom"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await type(input(page, "Daily maximum"), "1.2345");
    await click(button(page, "Save"));
    expect(general.daily_token_limit).toBe(12_345);
    await click(button(page, "View usage details"));
    expect(usageDetails).toHaveBeenCalledWith("usage");
  } finally { await view.unmount(); }
});

test("the service picker focuses search on open and returns focus to the change button", async () => {
  // WebView2 moves focus to the first button when opening a dialog. happy-dom doesn't.
  const show = HTMLDialogElement.prototype.showModal;
  const browser = spyOn(HTMLDialogElement.prototype, "showModal").mockImplementation(function (this: HTMLDialogElement) {
    show.call(this);
    this.querySelector("button")?.focus();
  });
  const view = await render(<SettingsStage panel="ai" page={{ page: "models" }} />);
  try {
    const page = frontPage(view.container);
    const opener = button(page, "Change service…")!;
    opener.focus();
    await click(opener);
    const dialog = page.querySelector("dialog")!;
    expect(document.activeElement === input(dialog, "Search providers or models")).toBe(true);
    await act(async () => { dialog.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(page.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  } finally { browser.mockRestore(); await view.unmount(); }
});

test("repair identifies the tool and keeps Antigravity's first-query approval instructions", async () => {
  tools = [{ id: "antigravity", label: "Antigravity", installed: true, connected: false, partial: true }];
  agentNote = "重开 Antigravity 后生效，它会在首次调用 Tacit 查询时请你批准。";
  const view = await render(<SettingsStage panel="ai" />);
  try {
    const repair = button(frontPage(view.container), "Repair")!;
    expect(repair.classList.contains("attention")).toBe(true);
    await click(repair);
    const page = frontPage(view.container);
    expect(page.querySelector(".settings-page")?.getAttribute("aria-label")).toBe("Antigravity");
    await click(button(page, "Repair"));
    expect(page.textContent).toContain("approve its first Tacit query when prompted");
    await click(button(view.container, "Toolbar back"));
    await click(byText(frontPage(view.container), "button", "Other AI tools"));
    expect(frontPage(view.container).querySelector(".settings-page")?.getAttribute("aria-label")).toBe("Connect Tacit in other AI tools");
  } finally { await view.unmount(); }
});

test("only recognized tool failures advise installation or checking that the tool opens", async () => {
  const view = await render(<SettingsStage panel="ai" page={{ page: "agentTool", id: agent.id }} />);
  try {
    const page = frontPage(view.container);
    const connect = button(page, "Connect");
    agentError = new FakeRequestError(409, undefined, "fixture_conflict");
    await click(connect);
    expect(page.querySelector("[role=alert]")?.textContent).not.toContain("Install and sign in");
    agentError = new FakeRequestError(409, undefined, "这台 Windows 电脑上没找到 Claude Desktop，装好并登录后再连接。");
    await click(connect);
    expect(page.querySelector("[role=alert]")?.textContent).toContain("Install and sign in to Claude Desktop");
    agentError = new FakeRequestError(500, undefined, "fixture_failure");
    await click(connect);
    expect(page.querySelector("[role=alert]")?.textContent).toBe("Couldn't update the AI tool connection. Try again.");
    agentError = new FakeRequestError(500, undefined, "没能连接 Claude Desktop，请确认它能正常启动后重试。");
    await click(connect);
    expect(page.querySelector("[role=alert]")?.textContent).toBe("Check that Claude Desktop opens normally, then try again.");
    agentError = new FakeRequestError(0, "timed_out");
    await click(connect);
    expect(page.querySelector("[role=alert]")?.textContent).toBe("The background service didn't respond");
  } finally { await view.unmount(); }
});

test("test and apply checks each distinct model, marks every failure and selects the first", async () => {
  fail = true;
  rejectedTier = "minute";
  const view = await render(<SettingsStage panel="ai" page={{ page: "models" }} />);
  try {
    const root = frontPage(view.container);
    await click(button(root, "Change service…"));
    await choose(view.container, "Claude Code", "Claude Code account");
    await click(button(root, "Set up each task separately"));
    const task = (name: string) => [...root.querySelectorAll("button[aria-pressed]")].find(item => item.textContent?.startsWith(name));
    await click(task("Daily timeline"));
    await type(input(root, "Model"), "another-test-model");
    await click(button(root, "Test and apply"));
    expect(tested.map(entry => entry.tier)).toEqual(["minute", "day"]);
    expect(task("Live")?.getAttribute("aria-pressed")).toBe("true");
    expect(task("Hourly roundup")?.textContent).toContain("Couldn't connect.");
    expect(task("Daily timeline")?.textContent).toContain("Couldn't connect.");
    expect(root.textContent).toContain("A test is already running.");
    expect(root.textContent).toContain("Check your API key");
    expect(saved).toHaveLength(0);
  } finally { await view.unmount(); }
});

test("desktop AI processing includes image understanding as the fourth task", async () => {
  models.tier_info = { vision: { label: "图片理解", description: "识别窗口截图" } };
  const view = await render(<SettingsStage panel="ai" />);
  try {
    const page = frontPage(view.container);
    expect(page.textContent).toContain("AI processing");
    expect(page.textContent).toContain("4 tasks");
    expect(page.textContent).not.toContain("Image understanding");
    await click(page.querySelector("button[aria-expanded]"));
    expect(page.textContent).toContain("Image understanding");
  } finally { await view.unmount(); }
});

test("vision can use its own model without testing it as text or changing the other three tasks", async () => {
  models.tier_info = { vision: { label: "图片理解", description: "识别窗口截图" } };
  const view = await render(<SettingsStage panel="ai" page={{ page: "modelTask", id: "vision" }} />);
  try {
    const page = frontPage(view.container);
    expect(page.querySelector('button[aria-pressed="true"]')?.textContent).toContain("Image understanding");
    await type(input(page, "Model"), "image-example");
    await click(button(page, "Test and apply"));
    expect(tested).toHaveLength(0);
    expect(saved.at(-1)).toEqual({ minute: original, hour: original, day: original, vision: { ...original, model: "image-example" } });
    await click(button(page, "Use this setup for all tasks"));
    await click(button(page, "Test and apply"));
    expect(Object.values(saved.at(-1)!).map(c => c.model)).toEqual(Array(4).fill("image-example"));
    expect(tested).toHaveLength(1);
  } finally { await view.unmount(); }
});

test("a missing vision key does not block changes to a text model", async () => {
  models.tier_info = { vision: { label: "图片理解", description: "识别窗口截图" } };
  const vision = { provider: "openai-compatible", model: "chart-vl", base_url: "https://images.example.org/v1" } as const;
  models.tiers = { minute: original, hour: original, day: original, vision };
  const view = await render(<SettingsStage panel="ai" page={{ page: "modelTask", id: "minute" }} />);
  try {
    const page = frontPage(view.container);
    await type(input(page, "Model"), "new-text-model");
    await click(button(page, "Test and apply"));
    expect(saved.at(-1)).toEqual({ minute: { ...original, model: "new-text-model" }, hour: original, day: original, vision });
  } finally { await view.unmount(); }
});
