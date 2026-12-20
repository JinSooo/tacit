import { afterAll, beforeAll, expect, test } from "bun:test";
import { act, useState } from "react";
import { installDom, removeDom, render } from "../testing";
import { WeChatImportDialog } from "./WeChatImport";
import type { ImportAction, ImportView } from "./types";

beforeAll(installDom);
afterAll(removeDom);

const first = new Date(2026, 11, 1, 10, 21).getTime();
const form = {
  ticket: 1, state: "form", count: 1, first, last: first,
  speakers: ["Sample Fox", "Sample Wren"], choice: null, suggested: null, canSave: false,
} satisfies ImportView;

test("chooses a name from the keyboard before allowing the English form to save", async () => {
  const actions: ImportAction[] = [];
  function Form() {
    const [view, setView] = useState<ImportView>(form);
    return <WeChatImportDialog lang="en" view={view} act={change => {
      actions.push(change);
      if (change.type === "choose") setView({ ...form, choice: change.choice, suggested: "Weekend walk", canSave: true });
    }} />;
  }
  const app = await render(<Form />);
  try {
    const dialog = app.container.querySelector("dialog")!;
    const choices = dialog.querySelectorAll<HTMLInputElement>("input[type=radio]");
    const save = dialog.querySelector<HTMLButtonElement>("[type=submit]")!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("WeChat chat history · 1 message");
    expect(dialog.textContent).toContain("Which name is yours?");
    expect(dialog.textContent).toContain("None of these");
    expect(document.activeElement).toBe(choices[0]);
    expect(save.disabled).toBe(true);
    expect(dialog.querySelector("input[type=text]")).toBeNull();

    choices[2]!.focus();
    await act(async () => choices[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(choices[2]!.checked).toBe(true);
    expect(save.disabled).toBe(false);
    expect(dialog.querySelector("input[type=text]")?.parentElement?.textContent).toBe("Chat name");
    await act(async () => dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(actions).toEqual([{ type: "choose", choice: 2 }, { type: "save", name: undefined }]);
  } finally {
    await app.unmount();
  }
});

test("focuses the default save button and returns focus when Escape cancels", async () => {
  const trigger = document.createElement("button");
  document.body.append(trigger);
  trigger.focus();
  function Form() {
    const [open, setOpen] = useState(true);
    return open ? <WeChatImportDialog lang="zh" view={{ ...form, choice: 0, canSave: true, suggested: "周末步道" }}
      act={action => { if (action.type === "close") setOpen(false); }} /> : null;
  }
  const app = await render(<Form />);
  try {
    const dialog = app.container.querySelector("dialog")!;
    expect(document.activeElement?.textContent).toBe("存入");
    await act(async () => dialog.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true })));
    expect(app.container.querySelector("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    await app.unmount();
    trigger.remove();
  }
});

test("shows the receipt and hides zero counts", async () => {
  const app = await render(<WeChatImportDialog lang="en"
    view={{ ticket: 1, state: "saved", saved: 2, skipped: 1, previous: 0 }} act={() => {}} />);
  try {
    const receipt = app.container.querySelector("[role=status]")!;
    expect(receipt.textContent).toBe("Saved 2 messagesSkipped 1 photo or video");
    expect(app.container.querySelector("button")).toBeNull();
  } finally {
    await app.unmount();
  }
});
