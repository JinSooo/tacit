import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { byText, click, removeDom, render } from "../testing";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { VisualSettings, VisualUpgrade, VisualPreview } from "./Visual";

const global = globalThis as typeof globalThis & { isTauri?: boolean };
global.isTauri = true;
afterAll(async () => { clearMocks(); delete global.isTauri; await removeDom(); });

test("upgrade and local clearing never enable uploads, and uploads require confirmation", async () => {
  const changes: unknown[] = [];
  const state = { revision: 0, local: true, configured: true, cloud: false, save: null, days: 30 };
  mockIPC((name, args) => {
    if (name === "visual_update") {
      const { change } = args as { change: object | "clear" };
      changes.push(change);
      if (change !== "clear") Object.assign(state, change);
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
  await act(async () => view.rerender(<VisualSettings lang="zh" model />));
  const select = view.container.querySelector("select")!;
  async function enable() {
    await act(async () => { select.value = "on"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  }
  await enable();
  expect(view.container.querySelector("dialog")?.textContent).not.toContain("保存窗口截图");
  await click(byText(view.container, "dialog button", "取消"));
  expect(changes).toHaveLength(2);
  expect(select.value).toBe("off");
  await enable();
  await click(byText(view.container, "dialog button", "允许上传"));
  expect(changes).toEqual([{ save: true }, { days: 0 }, { cloud: true }]);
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
