import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { act } from "react";
import type { HistoryRecord } from "./backendTypes";

if (process.env.RA_WINDOWS_INSPECTOR_TEST === "1") {
  await registerInspectorTests();
} else {
  // Other component tests replace the API module process-wide.
  test("Windows record inspector regressions", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, RA_WINDOWS_INSPECTOR_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });
}

async function registerInspectorTests() {
  const { byText, click, deferred, installDom, removeDom, render, settle } = await import("./testing");
  const { api } = await import("./api");
  const { RecordInspector } = await import("./RecordInspector");
  beforeAll(installDom);
  afterAll(removeDom);

  async function edit(input: HTMLTextAreaElement, value: string) {
    // happy-dom does not pass the native input event to React's change plugin.
    const key = Object.keys(input).find(name => name.startsWith("__reactProps"))!;
    const { onChange } = (input as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[key];
    await act(async () => onChange({ target: { value } }));
  }

  test.each(["event", "span"] as const)("detail metadata respects a record's %s kind when the source also supplies an end", async kind => {
    const record: HistoryRecord = { id: "garden-entry", kind, source: "manual.note", title: "Garden entry", body: "Checked the seed list.",
      t_start: "2026-11-30T09:00:00Z", t_end: "2026-11-30T09:16:00Z" };
    const read = spyOn(api, "record").mockResolvedValue(record);
    const view = await render(<RecordInspector id={record.id} lang="en" deleted={() => {}} />);
    try {
      const meta = view.container.querySelector(".inspector-meta")?.textContent;
      expect(meta).toBeDefined();
      expect(meta!.includes("16 min")).toBe(kind === "span");
      expect(meta!.includes("–")).toBe(kind === "span");
    } finally {
      await view.unmount();
      read.mockRestore();
    }
  });

  test("correction is appended once and reloaded while the original stays available", async () => {
    const id = "today-seed";
    const original = (await api.record(id))!;
    const newBody = "Each seed packet needs a variety label.";
    const finish = deferred<void>();
    const correct = api.correctRecord;
    const writes = spyOn(api, "correctRecord").mockImplementation(async draft => {
      await finish.promise;
      return correct(draft);
    });
    const view = await render(<RecordInspector id={id} lang="en" deleted={() => {}} />);
    const { container } = view;
    try {
      await click(byText(container, "button", "Correct"));
      expect(container.querySelector("textarea")?.value).toBe(original.body);
      const submit = () => container.querySelector<HTMLButtonElement>('dialog [type="submit"]')!;
      expect(submit().disabled).toBe(true);
      await edit(container.querySelector("textarea")!, newBody);
      await act(async () => {
        const form = container.querySelector("dialog form")!;
        for (let i = 0; i < 2; i++) form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(writes).toHaveBeenCalledTimes(1);
      expect(submit().disabled).toBe(true);
      expect(writes.mock.calls[0][0]).toEqual({ id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
        t_start: expect.any(String), corrects: id, title: original.title, body: newBody, sensitivity: "normal" });

      finish.resolve();
      await settle();
      expect(container.querySelector("dialog")).toBeNull();
      expect(container.querySelector(".raw-body")?.textContent).toBe(newBody);
      expect(container.querySelectorAll(".raw-body")).toHaveLength(1);
      expect(container.querySelector(".record-inspector-correction")?.textContent).toContain("Corrected");
      const saved = (await api.record(id))!;
      expect(saved.body).toBe(original.body);
      expect(saved.corrections).toHaveLength(1);
      expect(saved.corrections?.[0]).toMatchObject({ body: newBody, source: "manual.correction", device: "win-mock", capture: { method: "manual" } });

      await click(byText(container, "button", "Show original"));
      expect(container.querySelector(".record-inspector-original .raw-body")?.textContent).toBe(original.body.replaceAll("[我]", "[Me]"));
      await click(byText(container, "button", "Copy"));
      expect(await navigator.clipboard.readText()).toBe(newBody);
      await click(byText(container, "button", "Correct"));
      expect(container.querySelector("textarea")?.value).toBe(newBody);
    } finally {
      writes.mockRestore();
      await view.unmount();
    }
  });

  test("a rejected correction retains the draft and retries the same ID without weakening privacy", async () => {
    const original: HistoryRecord = {
      id: "missing-example", title: "Seed packet", source: "windows.screen", t_start: "2026-11-28T09:00:00Z",
      body: "A private note about beans", sensitivity: "private", device: "win-other",
      corrections: [{ id: "previous-edit", title: "Seed packet", source: "manual.correction", t_start: "2026-11-28T10:00:00Z",
        body: "A note about peas", sensitivity: "normal" }],
    };
    const records = spyOn(api, "record").mockResolvedValue(original);
    const writes = spyOn(api, "correctRecord");
    const view = await render(<RecordInspector id={original.id} lang="en" deleted={() => {}} />);
    const { container } = view;
    try {
      await click(byText(container, "button", "Correct"));
      const input = container.querySelector("textarea")!;
      await edit(input, "Keep the pea labels in a drawer.");
      for (let i = 0; i < 2; i++) {
        await click(container.querySelector('dialog [type="submit"]'));
        expect(container.querySelector('dialog [role="alert"]')?.textContent).toContain("Couldn’t save");
        expect(input.value).toBe("Keep the pea labels in a drawer.");
      }
      expect(writes).toHaveBeenCalledTimes(2);
      expect(writes.mock.calls[0][0]).toEqual(writes.mock.calls[1][0]);
      expect(writes.mock.calls[0][0]).toMatchObject({ corrects: original.id, sensitivity: "private" });
      expect(records).toHaveBeenCalledTimes(1);
    } finally {
      records.mockRestore();
      writes.mockRestore();
      await view.unmount();
    }
  });

  test("context shows the Mac fields and keeps non-web addresses as text", async () => {
    const record: HistoryRecord = {
      id: "garden-fixture", title: "Seed checkout", source: "windows.screen", body: "Peas and beans",
      t_start: "2026-11-28T09:00:00Z", device: "win-garden", capture: { method: "ocr", confidence: 0.7 }, redactions: 2,
      context: { app: "code.exe", window: "Seed inventory", url: "file:///seed-inventory.txt", repo: "C:\\Garden", cwd: "C:\\Garden",
        chat: "Garden group", place: "Library", extra: { hash: "9876543210abcdef", exit: 0, attendees: ["Ada", "Kit"], duration_ms: 120000, internal: "hidden" } },
    };
    const records = spyOn(api, "record").mockResolvedValue(record);
    const view = await render(<RecordInspector id={record.id} lang="en" deleted={() => {}} />);
    try {
      const { container } = view;
      expect(container.querySelector("h3")?.textContent).toBe("Context at the time");
      const fields = Object.fromEntries([...container.querySelectorAll("dl > dt")].map(label => [label.textContent, label.nextElementSibling?.textContent]));
      expect(fields).toEqual({ App: "Visual Studio Code", Window: "Seed inventory", Website: "file:///seed-inventory.txt",
        Repository: "C:\\Garden", Conversation: "Garden group", Location: "Library", Commit: "9876543210", "Exit code": "0",
        Attendees: "Ada, Kit", Duration: "2 min", "Capture method": "Screen text, 70% recognition confidence", Device: "win-garden",
        "Secrets hidden": "2 secrets" });
      expect(container.querySelector("dl a")).toBeNull();
    } finally {
      records.mockRestore();
      await view.unmount();
    }
  });
}
