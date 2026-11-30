import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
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
  state.check = { status: "current" };
  state.installCalls = 0;
  state.installFails = false;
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
