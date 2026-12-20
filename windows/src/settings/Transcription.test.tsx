import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";
import { SettingsStage } from "./testing";
import { transcriptionApi, type TranscriptionStatus } from "./TranscriptionApi";

beforeAll(installDom);
afterAll(removeDom);

const local: TranscriptionStatus = {
  settings: { mode: "local", preset: "dashscope", workspaceID: "", baseURL: "", model: "" },
  qualities: ["fast", "precise", "high"], installed: ["fast"], hasKey: false, keyUnavailable: false, canTest: false,
};

test("a new quality is selected only after preparation, and cancelling keeps the original", async () => {
  const original = { ...transcriptionApi };
  const download = deferred<TranscriptionStatus>();
  const stopped = deferred<TranscriptionStatus>();
  transcriptionApi.status = async () => local;
  const prepare = mock(() => download.promise);
  transcriptionApi.quality = prepare;
  const view = await render(<SettingsStage panel="sources" page={{ page: "transcription" }} />);
  try {
    await settle();
    const choice = (name: string) => [...view.container.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")]
      .find(button => button.querySelector(".row-text")?.firstChild?.textContent === name)!;
    expect(choice("Precise").hasAttribute("aria-label")).toBe(false);
    expect(choice("Precise").querySelector(".transcription-model")?.textContent).toContain("1.88 GB");
    await click(choice("Precise"));
    expect(prepare).not.toHaveBeenCalled();
    await click(byText(view.container, "button", "Download and use"));
    expect(prepare).toHaveBeenCalledWith("precise");
    expect(choice("Fast").getAttribute("aria-pressed")).toBe("true");
    expect(view.container.querySelector("progress")).not.toBeNull();
    await act(async () => download.resolve({ ...local, settings: { ...local.settings, quality: "precise" }, installed: ["fast", "precise"] }));
    expect(choice("Precise").getAttribute("aria-pressed")).toBe("true");
    transcriptionApi.quality = () => stopped.promise;
    const cancel = mock(async () => { stopped.reject("transcription_cancelled"); });
    transcriptionApi.cancel = cancel;
    await click(choice("High accuracy"));
    await click(byText(view.container, "button", "Download and use"));
    await click(byText(view.container, "button", "Cancel"));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(choice("Precise").getAttribute("aria-pressed")).toBe("true");
    expect(view.container.querySelector("progress")).toBeNull();
  } finally {
    await view.unmount();
    Object.assign(transcriptionApi, original);
  }
});

test("cloud mode matches the Mac and connection tests use a write-only credential", async () => {
  const original = { ...transcriptionApi };
  let value = local;
  transcriptionApi.status = async () => value;
  transcriptionApi.save = async settings => (value = { ...local, settings });
  const key = mock(async () => (value = { ...value, hasKey: true, canTest: true }));
  const check = mock(async () => {});
  transcriptionApi.key = key;
  transcriptionApi.test = check;
  const view = await render(<SettingsStage panel="sources" page={{ page: "transcription" }} />);
  try {
    await settle();
    const pick = async (label: string, value: string) => act(async () => {
      const select = view.container.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await pick("Transcription", "cloud");
    await pick("Provider", "siliconflow");
    const button = () => byText(view.container, "button", "Test connection") as HTMLButtonElement;
    expect(button().disabled).toBe(true);
    const input = view.container.querySelector<HTMLInputElement>('input[type="password"]')!;
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      set.call(input, "sk-fixture-only");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(key).toHaveBeenCalledWith("siliconflow", "sk-fixture-only");
    expect(view.container.querySelector('input[type="password"]')).toBeNull();
    expect(view.container.textContent).not.toContain("sk-fixture-only");
    await click(button());
    expect(check).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toContain("Connection successful.");
    await click(byText(view.container, "button", "Replace…"));
    expect(view.container.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("");
  } finally {
    await view.unmount();
    Object.assign(transcriptionApi, original);
  }
});
