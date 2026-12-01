import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { useState } from "react";
import type { StatusSnapshot } from "./backendTypes";
import { byText, click, installDom, removeDom, render, settle } from "./testing";

let applyMockSource = false;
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
