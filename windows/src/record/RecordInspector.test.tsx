import { expectCompositionBlocksSubmit } from "../ui/composition.testing";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { act } from "react";
import type { HistoryRecord } from "../backendTypes";
import type { DeviceSettings } from "../settingsTypes";

if (process.env.RA_WINDOWS_INSPECTOR_TEST === "1") {
  await registerInspectorTests();
} else {
  // Other component tests replace the API module process-wide.
  test("Windows record inspector regressions", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, RA_WINDOWS_INSPECTOR_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }, 60_000);
}

async function registerInspectorTests() {
  const { byText, click, deferred, installDom, removeDom, render, settle } = await import("../testing");
  const { api, RequestError } = await import("../api");
  const { ReaderState } = await import("../ReaderState");
  const { RecordInspector } = await import("./RecordInspector");
  const { RecordLiveAccess } = await import("./RecordLiveActions");
  beforeAll(installDom);
  afterAll(removeDom);

  async function edit(input: HTMLTextAreaElement, value: string) {
    // happy-dom does not pass the native input event to React's change plugin.
    const key = Object.keys(input).find(name => name.startsWith("__reactProps"))!;
    const { onChange } = (input as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[key];
    await act(async () => onChange({ target: { value } }));
  }

  async function openCorrection(container: ParentNode) {
    await click(container.querySelector('button[aria-label="More"]'));
    await click(byText(document, "[role=menuitem]", "Correct…"));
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

  test.each([["zh", "22 秒"], ["en", "22 sec"]] as const)("short recordings show seconds even when the minute changes (%s)", async (lang, length) => {
    const record: HistoryRecord = { id: "walkthrough", kind: "span", source: "android.audio", title: "Garden tour", body: "Show the seed beds.",
      t_start: "2026-12-13T15:23:50Z", t_end: "2026-12-13T15:24:12Z" };
    const read = spyOn(api, "record").mockResolvedValue(record);
    const transcript = spyOn(api, "conversation").mockResolvedValue(null);
    const view = await render(<RecordInspector id={record.id} lang={lang} deleted={() => {}} />);
    try {
      expect(view.container.querySelector(".inspector-meta")?.textContent).toContain(length);
    } finally {
      await view.unmount();
      transcript.mockRestore();
      read.mockRestore();
    }
  });

  test("record details resolve extension names and label unknown sources", async () => {
    const record: HistoryRecord = { id: "seed-log", source: "plugin.ext_seed_log", title: "Seed list", body: "Counted ten packets.",
      t_start: "2026-11-30T09:00:00Z" };
    const cases = [[record.source, true, "Seed log"], [record.source, false, "ext-seed-log"], ["example.session", true, "Other sources"]] as const;
    for (const [source, catalog, label] of cases) {
      const read = spyOn(api, "record").mockResolvedValue({ ...record, source });
      const extensions = catalog ? [{ id: "ext-seed-log", name: " Seed log ", enabled: true, running: false }] : undefined;
      const view = await render(<ReaderState version="fixture" extensions={extensions}>
        <RecordInspector id={record.id} lang="en" deleted={() => {}} />
      </ReaderState>);
      try { expect(view.container.querySelector(".inspector-meta")?.textContent).toContain(label); }
      finally { await view.unmount(); read.mockRestore(); }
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
      await openCorrection(container);
      expect(container.querySelector("textarea")?.value).toBe(original.body);
      const submit = () => container.querySelector<HTMLButtonElement>('dialog [type="submit"]')!;
      expect(submit().disabled).toBe(true);
      const input = container.querySelector("textarea")!;
      await edit(input, newBody);
      await expectCompositionBlocksSubmit(input.form!, input);
      expect(writes).not.toHaveBeenCalled();
      await act(async () => {
        const form = container.querySelector("dialog form")!;
        for (let i = 0; i < 2; i++) form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(writes).toHaveBeenCalledTimes(1);
      expect(submit().disabled).toBe(true);
      expect(writes.mock.calls[0][0]).toEqual({ id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
        t_start: expect.any(String), corrects: id, expected_version_id: id, title: original.title, body: newBody, sensitivity: "normal" });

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
      await openCorrection(container);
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
      await openCorrection(container);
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

  test("delete is available from More and still asks for confirmation", async () => {
    const original = (await api.record("today-screen"))!;
    const removed: string[] = [];
    const view = await render(<RecordInspector id={original.id} lang="en" deleted={id => removed.push(id)} />);
    try {
      expect(byText(view.container, "button", "Delete")).toBeUndefined();
      await click(view.container.querySelector('button[aria-label="More"]'));
      await click(byText(document, "[role=menuitem]", "Delete…"));
      const dialog = view.container.querySelector('dialog[aria-label="Delete this record?"]');
      expect((await api.record(original.id))?.id).toBe(original.id);
      await click(byText(dialog!, "button", "Delete"));
      expect(removed).toEqual([original.id]);
      expect(await api.record(original.id)).toBeNull();
    } finally { await view.unmount(); }
  });

  test("delete checks the revision shown when confirmation opened, then reloads after a conflict", async () => {
    const original: HistoryRecord = { id: "garden-entry", title: "Garden entry", source: "manual.note",
      t_start: new Date(Date.now() - 300_000).toISOString(), body: "Checked the seed list." };
    const correction = (id: string, body: string) => ({ ...original, id, body, source: "manual.correction" });
    const read = spyOn(api, "record").mockResolvedValueOnce({ ...original, corrections: [correction("v1", "Checked the markers.")] })
      .mockResolvedValue({ ...original, corrections: [correction("v2", "Replaced the markers.")] });
    const remove = spyOn(api, "deleteRecord").mockRejectedValue(new RequestError(409));
    const removed: string[] = [];
    const page = (version: string) => <ReaderState version={version}>
      <RecordInspector id={original.id} lang="zh" deleted={id => removed.push(id)} />
    </ReaderState>;
    const view = await render(page("before"));
    try {
      expect(view.container.querySelector(".record-inspector-correction span")?.textContent).toBe("5 分钟前修正过");
      await click(view.container.querySelector('button[aria-label="更多"]'));
      await click(byText(document, "[role=menuitem]", "删除…"));
      await act(async () => view.rerender(page("refreshed")));
      expect(view.container.querySelector(".raw-body")?.textContent).toBe("Replaced the markers.");
      await click(byText(view.container.querySelector("dialog")!, "button", "删除"));
      expect(remove).toHaveBeenCalledWith(original.id, "v1");
      expect(read).toHaveBeenCalledTimes(3);
      expect(view.container.querySelector("dialog")).toBeNull();
      expect(view.container.querySelector("[role=alert]")?.textContent).toBe("记录已更新或已删除。请重新查看后再操作。");
      expect(view.container.querySelector(".raw-body")?.textContent).toBe("Replaced the markers.");
      expect(removed).toEqual([]);
    } finally { await view.unmount(); read.mockRestore(); remove.mockRestore(); }
  });

  test("changing the backend cancels a record delete confirmation", async () => {
    const record = (await api.record("today-seed"))!;
    const read = spyOn(api, "record").mockResolvedValue(record);
    const remove = spyOn(api, "deleteRecord").mockResolvedValue(undefined);
    const page = (generation: number) => <RecordLiveAccess.Provider value={{ generation, revision: 0, quote: false, audit: false }}>
      <RecordInspector id={record.id} lang="en" deleted={() => {}} />
    </RecordLiveAccess.Provider>;
    const view = await render(page(4));
    try {
      await click(view.container.querySelector('button[aria-label="More"]'));
      await click(byText(document, "[role=menuitem]", "Delete…"));
      expect(view.container.querySelector("dialog")).not.toBeNull();
      await act(async () => view.rerender(page(5)));
      expect(view.container.querySelector("dialog")).toBeNull();
      expect(remove).not.toHaveBeenCalled();
    } finally { await view.unmount(); read.mockRestore(); remove.mockRestore(); }
  });

  test("a read-only chat skips the forwarded-chat lookup and hides redundant context labels", async () => {
    const chat: HistoryRecord = { id: "garden-chat", title: "Garden group", source: "windows.wechat", t_start: "2026-11-28T09:00:00Z",
      body: "The seedlings are ready.", context: { app: "WeChat", chat: "Garden group", extra: { import: "forward", dir: "C:\\Garden" } } };
    const read = spyOn(api, "record").mockResolvedValue(chat);
    const lookup = spyOn(api, "forwardedChatLink").mockResolvedValue({ link: { chat: "Garden group", target: "Seed exchange" } });
    const page = (edit: boolean) => <RecordLiveAccess.Provider value={{ generation: 0, revision: 0, quote: false, audit: false, edit }}>
      <RecordInspector id={chat.id} lang="zh" deleted={() => {}} />
    </RecordLiveAccess.Provider>;
    const view = await render(page(false));
    try {
      expect(lookup).not.toHaveBeenCalled();
      const labels = [...view.container.querySelectorAll("dl dt")].map(label => label.textContent);
      expect(labels).toEqual(["目录"]);
      await act(async () => view.rerender(page(true)));
      expect(lookup).toHaveBeenCalledWith(chat.id);
      await click(view.container.querySelector('button[aria-label="更多"]'));
      await click(byText(document, "[role=menuitem]", "不是这个聊天"));
      expect(view.container.querySelector("dialog")).not.toBeNull();
      await act(async () => view.rerender(page(false)));
      expect(view.container.querySelector("dialog")).toBeNull();
      await act(async () => view.rerender(page(true)));
      expect(view.container.querySelector("dialog")).toBeNull();
    } finally { await view.unmount(); read.mockRestore(); lookup.mockRestore(); }
  });

  test("context shows the Mac fields and keeps non-web addresses as text", async () => {
    const record: HistoryRecord = {
      id: "garden-fixture", title: "Seed checkout", source: "windows.screen", body: "Peas and beans",
      t_start: "2026-11-28T09:00:00Z", device: "win-garden", capture: { method: "ocr", confidence: 0.7 }, redactions: 2,
      context: { app: "code.exe", window: "Seed inventory", url: "file:///seed-inventory.txt", repo: "C:\\Garden", cwd: "C:\\Garden",
        chat: "Garden group", place: "Library", extra: { hash: "9876543210abcdef", exit: 0, attendees: ["Ada", "Kit"], duration_ms: 120000, internal: "hidden" } },
    };
    const records = spyOn(api, "record").mockResolvedValue(record);
    const reveal = spyOn(api, "revealTaskPath").mockResolvedValue(true);
    const devices = spyOn(api, "deviceSettings").mockResolvedValue({ devices: [{ id: "win-garden", name: "Greenhouse PC" }] } as DeviceSettings);
    const page = (device: string) => <RecordLiveAccess.Provider value={{ generation: 0, revision: 0, quote: false, audit: false, device }}>
      <RecordInspector id={record.id} lang="en" deleted={() => {}} />
    </RecordLiveAccess.Provider>;
    const view = await render(page("win-desk"));
    await settle();
    try {
      const { container } = view;
      const context = container.querySelector<HTMLDetailsElement>("details.record-inspector-context");
      expect(context?.open).toBe(false);
      expect(context?.querySelector("summary")?.textContent).toBe("Recording context");
      const fields = Object.fromEntries([...container.querySelectorAll("dl > dt")].map(label => [label.textContent, label.nextElementSibling?.textContent]));
      expect(fields).toEqual({ App: "Visual Studio Code", Window: "Seed inventory", URL: "file:///seed-inventory.txt",
        Repository: "C:\\Garden", Conversation: "Garden group", Location: "Library", Commit: "9876543210", "Exit code": "0",
        Attendees: "Ada, Kit", Duration: "2 min", "Capture method": "Screen text, 70% recognition confidence", Device: "Greenhouse PC",
        "Secrets hidden": "2 secrets" });
      expect(container.querySelector("dl a")).toBeNull();
      await click(context?.querySelector(".record-context-path"));
      expect(reveal).toHaveBeenCalledWith(record.context!.repo!);
      await act(async () => view.rerender(page("win-garden")));
      expect([...container.querySelectorAll("dl > dt")].map(label => label.textContent)).not.toContain("Device");
    } finally {
      records.mockRestore();
      devices.mockRestore();
      reveal.mockRestore();
      await view.unmount();
    }
  });
}
