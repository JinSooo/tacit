import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { byText, click, removeDom, render } from "../testing";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { VisionAccess, VisualSettings, VisualUpgrade, VisualPreview } from "./Visual";

const global = globalThis as typeof globalThis & { isTauri?: boolean };
global.isTauri = true;
afterAll(async () => { clearMocks(); delete global.isTauri; await removeDom(); });

test("upgrade and local clearing never enable uploads, and uploads require confirmation", async () => {
  const changes: unknown[] = [];
  const state = { revision: 0, local: true, models: [{id: "chart", provider: "openai-compatible", model: "Chart-VL", base: "https://example.org/v1"}], selected: "off", save: null, days: 30 };
  mockIPC((name, args) => {
    if (name === "visual_update") {
      const { change } = args as { change: object | "clear" };
      changes.push(change);
      if (change !== "clear" && "model" in change) state.selected = String(change.model ?? "off");
      else if (change !== "clear") Object.assign(state, change);
      state.revision++;
    }
    return { ...state };
  });
  const view = await render(<VisualUpgrade lang="zh" />);
  expect(changes).toHaveLength(0);
  await click(byText(view.container, "button", "加密保存"));
  expect(changes).toEqual([{ save: true }]);
  await act(async () => view.rerender(<VisualSettings lang="zh" />));
  expect(view.container.querySelector("input")?.value).toBe("30");
  await click(byText(view.container, "button", "清除本机截图"));
  await click(byText(view.container, "dialog button", "取消"));
  expect(changes).toHaveLength(1);
  expect(view.container.querySelectorAll('[role="switch"]')).toHaveLength(1);
  await click(view.container.querySelector('[role="switch"][aria-label="不自动清除截图"]'));
  expect(changes).toEqual([{ save: true }, { days: 0 }]);
  await click(view.container.querySelector('[role="switch"]'));
  expect(view.container.querySelector("dialog")?.textContent).toContain("30");
  await click(byText(view.container, "dialog button", "取消"));
  expect(state.days).toBe(0);
  await act(async () => view.rerender(<VisionAccess lang="zh" config={{provider:"openai-compatible", model:"Chart-VL", base_url:"https://example.org/v1"}} prompt={false} consume={() => {}} />));
  const verify = () => click(byText(view.container, "button", "验证并授权…"));
  await verify();
  expect(view.container.querySelector("dialog")?.textContent).toContain("https://example.org/v1");
  await click(byText(view.container, "dialog button", "取消"));
  expect(changes).toHaveLength(2);
  await verify();
  await click(byText(view.container, "dialog button", "验证并允许上传"));
  expect(changes).toEqual([{ save: true }, { days: 0 }, { model: "chart" }]);
  await click(byText(view.container, "button", "撤回授权"));
  expect(changes.at(-1)).toEqual({ model: null });
  expect(view.container.textContent).toContain("待确认");
  await view.unmount();
});

test("an expired frame does not reuse a previous preview", async () => {
  mockIPC((_, args) => (args as { id: string }).id === "one" ? "data:image/png;base64,AA==" : null);
  const view = await render(<VisualPreview key="one" lang="zh" id="one" />);
  await click(view.container.querySelector("button"));
  expect(view.container.querySelector("dialog img")).toBeTruthy();
  await act(async () => view.rerender(<VisualPreview key="two" lang="zh" id="two" />));
  expect(view.container.querySelector("img")).toBeNull();
  await view.unmount();
});

test("a paused legacy connection offers Codex without silently transferring consent", async () => {
  const changes: unknown[] = [];
  const state = { revision: 1, local: true, selected: "paused", save: true, days: 30,
    models: [{ id: "account", provider: "codex-cli", model: "demo", base: "https://chatgpt.com/backend-api/codex" }] };
  mockIPC((name, args) => {
    if (name === "visual_update") {
      changes.push((args as { change: unknown }).change);
      state.selected = "account";
    }
    return { ...state };
  });
  const view = await render(<VisionAccess lang="zh" config={{provider:"codex-cli", model:"demo"}} prompt consume={() => {}} />);
  expect(view.container.querySelector("select")).toBeNull();
  expect(view.container.querySelector("dialog")?.textContent).toContain("直接发送到 ChatGPT");
  expect(changes).toEqual([]);
  await click(byText(view.container, "dialog button", "验证并允许上传"));
  expect(changes).toEqual([{ model: "account" }]);
  expect(view.container.textContent).toContain("已授权");
  await view.unmount();
});
