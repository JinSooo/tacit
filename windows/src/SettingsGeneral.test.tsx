import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { click, installDom, removeDom, render, settle } from "./testing";
import type { UpdateCheck } from "./settingsTypes";

const state = {
  check: { status: "current" } as UpdateCheck,
  installCalls: 0,
  installFails: false,
};

mock.module("./api", () => ({
  native: false,
  auditTarget: () => null,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    autostart: async () => true,
    setAutostart: async () => {},
    checkUpdate: async () => state.check,
    installUpdate: async () => {
      state.installCalls += 1;
      if (state.installFails) throw new Error("update_failed");
    },
  },
}));

const { SettingsGeneral } = await import("./SettingsGeneral");

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  localStorage.clear();
  state.check = { status: "current" };
  state.installCalls = 0;
  state.installFails = false;
});

test("appearance and accent apply to the entire reader and survive reopening settings", async () => {
  const general = <SettingsGeneral lang="en" preference="auto" setPreference={async () => {}} />;
  const view = await render(general);
  await click([...view.container.querySelectorAll('input[name="tacit-appearance"]')][2]);
  await click(view.container.querySelector('input[aria-label="Mist blue"]'));
  expect(document.documentElement.dataset.theme).toBe("dark");
  expect(document.documentElement.dataset.accent).toBe("blue");
  await view.unmount();

  const reopened = await render(general);
  expect(reopened.container.querySelector<HTMLInputElement>('input[aria-label="Mist blue"]')?.checked).toBe(true);
  expect([...reopened.container.querySelectorAll<HTMLInputElement>('input[name="tacit-appearance"]')][2].checked).toBe(true);
  await reopened.unmount();
});

test("setting help opens on hover, focus or click and closes when dismissed", async () => {
  const view = await render(<SettingsGeneral lang="en" preference="auto" setPreference={async () => {}} />);
  const help = view.container.querySelector<HTMLButtonElement>('button[aria-label="About Start at sign-in"]')!;
  const tooltip = document.getElementById(help.getAttribute("aria-describedby")!)!;
  expect(tooltip.hidden).toBe(true);
  await act(async () => help.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  expect(tooltip.hidden).toBe(false);
  await act(async () => help.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, pointerType: "mouse" })));
  expect(tooltip.hidden).toBe(true);
  await act(async () => help.focus());
  expect(tooltip.hidden).toBe(false);
  await act(async () => help.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(tooltip.hidden).toBe(true);
  await click(help);
  expect(tooltip.hidden).toBe(false);
  await view.unmount();
});

test("General version row offers an in-app update button when a newer build is found", async () => {
  const view = await render(
    <SettingsGeneral
      lang="zh"
      local={{ version: "0.1.0", language: "auto", port: 14728 }}
      preference="auto"
      setPreference={async () => {}}
    />,
  );
  await settle();
  const checkButton = [...view.container.querySelectorAll("button")].find(b => b.textContent === "检查更新");
  expect(checkButton).toBeDefined();

  state.check = { status: "available", version: "0.1.1" };
  await click(checkButton);
  const updateButton = [...view.container.querySelectorAll("button")].find(b => b.textContent === "更新到 0.1.1");
  expect(updateButton).toBeDefined();

  state.installFails = true;
  await click(updateButton);
  expect(state.installCalls).toBe(1);
  expect(view.container.textContent).toContain("没能更新，稍后再试");
  expect(updateButton?.disabled).toBe(false);
  await view.unmount();
});
