import { act } from "react";
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { byText, click, installDom, removeDom, render, settle } from "../testing";
import { api } from "../api";
import { SettingsStage } from "./testing";
import type { UpdateCheck } from "../settingsTypes";

const state = {
  check: { status: "current" } as UpdateCheck,
  checkCalls: 0,
  installCalls: 0,
  installFails: false,
  autostart: true,
};

beforeAll(installDom);
afterAll(removeDom);

const spies = [
  spyOn(api, "autostart").mockImplementation(async () => state.autostart),
  spyOn(api, "setAutostart").mockImplementation(async enabled => { state.autostart = enabled; }),
  spyOn(api, "localSpace").mockResolvedValue({ bytes: 0, freedBytes: 0, incomplete: false }),
  spyOn(api, "incrementalBackupStatus").mockResolvedValue(null),
  spyOn(api, "settingsUpdateNotice").mockResolvedValue(null),
  spyOn(api, "checkUpdate").mockImplementation(async () => { state.checkCalls++; return state.check; }),
  spyOn(api, "installUpdate").mockImplementation(async () => {
    state.installCalls += 1;
    if (state.installFails) throw new Error("update_failed");
  }),
];
afterAll(() => { for (const spy of spies) spy.mockRestore(); });

beforeEach(() => {
  localStorage.clear();
  state.check = { status: "current" };
  state.installCalls = 0;
  state.checkCalls = 0;
  state.installFails = false;
  state.autostart = true;
});

test.each(["jade", "blue", "plum", null])("switching themes preserves the saved accent (%s), including an unset preference", async accent => {
  if (accent) localStorage.setItem("tacit.accent", accent);
  localStorage.setItem("tacit.textSize", "19");
  const general = <SettingsStage panel="general" />;
  const view = await render(general);
  await click([...view.container.querySelectorAll('input[name="tacit-appearance"]')][2]);
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(document.documentElement.dataset.accent).toBe(accent ?? undefined);
  expect(localStorage.getItem("tacit.accent")).toBe(accent);
  expect(localStorage.getItem("tacit.textSize")).toBe("19");
  await view.unmount();

  const reopened = await render(general);
  expect([...reopened.container.querySelectorAll<HTMLInputElement>('input[name="tacit-appearance"]')][2].checked).toBe(true);
  await reopened.unmount();
});

test("the version row offers an in-app update when a newer build is found", async () => {
  const view = await render(<SettingsStage panel="general" lang="zh" local={{ version: "0.1.0", language: "auto", port: 14728 }} />);
  await settle();
  expect(view.container.textContent).toContain("当前版本 0.1.0");
  expect(state.checkCalls).toBe(0);
  state.check = { status: "unreachable" };
  await click(byText(view.container, "button", "检查更新"));
  expect(view.container.textContent).toContain("暂时连不上");
  state.check = { status: "available", version: "0.1.1" };
  await click(byText(view.container, "button", "检查更新"));
  const update = byText(view.container, "button", "更新到 0.1.1") as HTMLButtonElement;
  state.installFails = true;
  await click(update);
  expect(state.installCalls).toBe(1);
  expect(view.container.textContent).toContain("没能更新，稍后再试");
  expect(update.disabled).toBe(false);
  await view.unmount();
});

test("sign-in startup follows system changes after a local edit", async () => {
  const view = await render(<SettingsStage panel="general" />);
  try {
    const toggle = view.container.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    state.autostart = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
  } finally { await view.unmount(); }
});
