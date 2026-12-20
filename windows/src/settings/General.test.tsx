import { act } from "react";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { byText, click, installDom, removeDom, render, settle } from "../testing";
import type { UpdateCheck } from "../settingsTypes";

const state = {
  check: { status: "current" } as UpdateCheck,
  checkCalls: 0,
  installCalls: 0,
  installFails: false,
  autostart: true,
};

mock.module("../api", () => ({
  hubRequest: async () => { throw new Error("not part of this test"); },
  native: false,
  auditTarget: () => null,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    autostart: async () => state.autostart,
    setAutostart: async (enabled: boolean) => { state.autostart = enabled; },
    localSpace: async () => ({ bytes: 0, freedBytes: 0, incomplete: false }),
    incrementalBackupStatus: async () => null,
    settingsUpdateNotice: async () => null,
    checkUpdate: async () => { state.checkCalls++; return state.check; },
    installUpdate: async () => {
      state.installCalls += 1;
      if (state.installFails) throw new Error("update_failed");
    },
  },
}));

const { SettingsStage } = await import("./testing");

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  localStorage.clear();
  state.check = { status: "current" };
  state.installCalls = 0;
  state.checkCalls = 0;
  state.installFails = false;
  state.autostart = true;
});

test("appearance applies to the entire reader, survives reopening settings and keeps the accent chosen earlier", async () => {
  localStorage.setItem("tacit.accent", "blue");
  const general = <SettingsStage panel="general" />;
  const view = await render(general);
  await click([...view.container.querySelectorAll('input[name="tacit-appearance"]')][2]);
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(document.documentElement.dataset.accent).toBe("blue");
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
