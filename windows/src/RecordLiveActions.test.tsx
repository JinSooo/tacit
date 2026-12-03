import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { recordDetailFixture, sentence } from "../../hub/test/record-detail-fixture.ts";
import type { DeviceClient } from "../../hub/src/devices/client.ts";

if (process.env.RA_WINDOWS_LIVE_RECORD_TEST === "1") {
  await registerTests();
} else {
  // This process has other tests that mock the API or switch the DOM global.
  test("Windows quote and read history through real HTTP", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, RA_WINDOWS_LIVE_RECORD_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  });
}

async function registerTests() {
  const http = { fetch, Request, Response, Headers };
  const { byText, click, deferred, removeDom, render, settle } = await import("./testing");
  Object.assign(globalThis, http); // The fixture server and encrypted client use Bun's HTTP stack.
  const { mockIPC, clearMocks } = await import("@tauri-apps/api/mocks");
  const global = globalThis as typeof globalThis & { isTauri?: boolean };
  global.isTauri = true;
  const { RecordInspector } = await import("./RecordInspector");
  const { SearchPage } = await import("./SearchPage");
  const { RecordLiveAccess } = await import("./RecordLiveActions");
  afterAll(async () => { clearMocks(); delete global.isTauri; await removeDom(); });
  async function until(check: () => boolean) {
    for (let i = 0; i < 100 && !check(); i++) await settle(10);
    expect(check()).toBe(true);
  }

  test("the Windows quote picker marks an exact range and search reopens only its live version", async () => {
    const hub = await recordDetailFixture();
    const { id } = hub.original;
    // Keep the old raw detail in the bridge to prove it cannot reopen a withdrawn mark.
    const cached = await (await hub.call("/v1/records/" + id)).json();
    let offline = false;
    mockIPC(async (command, raw) => {
      if (command !== "hub_request") throw new Error("Unexpected command");
      const { path, query, method, body } = raw as { path: string; query?: Record<string, string>; method: string; body?: object };
      if (path === "/v1/records/" + id) return { status: 200, body: cached };
      if (path.startsWith("/v1/quote-marks")) {
        expect(query?.backend_generation).toBe("0");
        if (offline) return { status: 503, body: {} };
      }
      const response = await hub.call(path + (query ? "?" + new URLSearchParams(query) : ""), undefined, method, body);
      return { status: response.status, body: await response.json() };
    });
    const access = { generation: 0, revision: 0, quote: true, audit: true, mark: true };
    const inspector = (mark?: { id: string; generation: number }) => <RecordLiveAccess.Provider value={access}>
      <RecordInspector id={id} search={{ version: hub.old.id, query: "violet rack" }} marked={mark}
        evidenceReady lang="en" deleted={() => {}} />
    </RecordLiveAccess.Provider>;
    const view = await render(inspector());
    const { container } = view;
    const button = (text: string) => byText(container, "button", text) as HTMLButtonElement | undefined;
    const selectSentence = async () => {
      await until(() => !!container.querySelector("textarea"));
      const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
      const start = field.value.indexOf(sentence);
      await act(async () => {
        field.focus();
        field.setSelectionRange(start, start + sentence.length);
        field.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Shift" }));
      });
    };
    const findMarks = async () => {
      let link: { id: string; generation: number } | undefined;
      await act(async () => view.rerender(<RecordLiveAccess.Provider value={access}>
        <SearchPage lang="en" query="violet rack" ready projects={[]} setQuery={() => {}}
          open={() => {}} openTask={() => {}} openRecord={() => {}} openMarked={(record, mark) => {
            expect(record).toBe(id);
            link = mark;
          }} />
      </RecordLiveAccess.Provider>));
      await click(container.querySelector('input[type="checkbox"]'));
      await until(() => container.querySelectorAll(".search-record").length === 1);
      await click(container.querySelector(".search-record"));
      expect(link).toBeDefined();
      return link!;
    };
    try {
      await until(() => !!button("Select a quote"));
      await click(button("Select a quote"));
      await selectSentence();
      await until(() => button("Mark as important")?.disabled === false);
      await click(button("Mark as important"));
      await until(() => button("Unmark as important")?.disabled === false);
      const link = await findMarks();
      await act(async () => view.rerender(inspector(link)));
      await until(() => container.querySelector(".raw-body mark")?.textContent === sentence);
      await click(button("Select a quote"));
      await until(() => button("Unmark as important")?.disabled === false);
      const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
      expect(field.value.slice(field.selectionStart, field.selectionEnd)).toBe(sentence);
      expect(container.querySelector("select")?.value).toBe(hub.old.id);
      await click(button("Unmark as important"));
      await until(() => button("Mark as important")?.disabled === false);
      expect((await (await hub.call("/v1/quote-marks")).json()).marks).toEqual([]);
      await click(button("Mark as important"));
      await until(() => button("Unmark as important")?.disabled === false);

      // Another admin changes visibility while the search and reader still know the old version.
      const freshLink = await findMarks();
      await hub.makePrivate();
      await act(async () => view.rerender(inspector(freshLink)));
      await until(() => container.querySelector("[role=alert]")?.textContent?.includes("withdrawn") === true);
      expect(container.querySelector(".raw-body")).toBeNull();
      offline = true;
      await act(async () => view.rerender(<RecordLiveAccess.Provider value={access}>
        <SearchPage lang="en" query="" ready projects={[]} setQuery={() => {}}
          open={() => {}} openTask={() => {}} openRecord={() => {}} openMarked={() => {}} />
      </RecordLiveAccess.Provider>));
      await click(container.querySelector('input[type="checkbox"]'));
      await until(() => !!container.querySelector(".timeline-message.attention"));
      expect(container.querySelector(".search-record")).toBeNull();
    } finally {
      await view.unmount();
      await hub.stop();
    }
  });

  test("WebView2 focus withdraws an open quote and audit when another device makes the record private", async () => {
    const hub = await recordDetailFixture();
    const { id } = hub.original;
    const hold = deferred<void>();
    let waiting = false;
    mockIPC(async (_command, raw) => {
      const { path, query } = raw as { path: string; query?: Record<string, string> };
      const response = await hub.call(path + (query ? "?" + new URLSearchParams(query) : ""));
      const result = { status: response.status, body: await response.json() };
      if (path.endsWith("/quote") && Number(query?.end) - Number(query?.start) === sentence.length) {
        waiting = true;
        await hold.promise;
      }
      return result;
    });
    const view = await render(<RecordLiveAccess.Provider value={{ generation: 0, revision: 0, quote: true, audit: true }}>
      <RecordInspector id={id} search={{ version: hub.old.id, query: "violet rack" }} lang="en" deleted={() => {}} />
    </RecordLiveAccess.Provider>);
    const button = (label: string) => byText(view.container, "button", label);
    const field = () => view.container.querySelector<HTMLTextAreaElement>("textarea");
    const history = () => view.container.querySelector(".record-read-history li");
    try {
      await until(() => !!button("Select a quote"));
      await click(button("Select a quote"));
      await until(() => !!field());
      await click(button("AI read history"));
      await until(() => !!history());
      const input = field()!;
      const index = input.value.indexOf(sentence);
      expect(index).toBeGreaterThanOrEqual(0);
      input.setSelectionRange(index, index + sentence.length);
      await navigator.clipboard.writeText("unchanged");
      await click(button("Copy quote with source"));
      await until(() => waiting);
      await hub.makePrivate();
      await act(async () => { window.dispatchEvent(new Event("focus")); });
      hold.resolve();
      await settle();
      expect(!!field()).toBe(false);
      expect(!!history()).toBe(false);
      expect(await navigator.clipboard.readText()).toBe("unchanged");
      await click(button("Select a quote"));
      await until(() => !!view.container.querySelector('[role="alert"]'));
      expect(field()).toBeNull();
      await click(button("AI read history"));
      await until(() => !!view.container.querySelector(".record-read-history [role=alert]"));
      expect(history()).toBeNull();
    } finally {
      hold.resolve();
      await view.unmount();
      await hub.stop();
    }
  });

  test("a focused old version copies exact selected text and refreshes permission, body and binding", async () => {
    const hub = await recordDetailFixture();
    const { id } = hub.original;
    let paired: DeviceClient | undefined, token = hub.token, generation = 0;
    let hold: ReturnType<typeof deferred<void>> | undefined, held = false;
    let quotes = 0, reads = 0;
    mockIPC(async (command, raw) => {
      if (command !== "hub_request") throw new Error("Unexpected command");
      const { path, query, method } = raw as { path: string; query?: Record<string, string>; method: string };
      const kind = path.split("/").at(-1);
      if (kind === "quote") quotes++;
      if (kind === "agent-reads") reads++;
      if (kind === "quote" || kind === "agent-reads") {
        expect(query?.backend_generation).toBe(String(generation));
      }
      let result: { status: number; body: unknown };
      if (paired && (kind === "quote" || kind === "agent-reads")) {
        const params = kind === "quote" ? { version_id: query?.version_id, start: Number(query?.start), end: Number(query?.end) }
          : query?.cursor ? { cursor: query.cursor } : {};
        result = await paired.send(kind === "quote" ? "records.quote" : "records.agent-reads", { record_id: id, ...params });
      } else {
        const response = await hub.call(path + (query ? "?" + new URLSearchParams(query) : ""), token, method);
        result = { status: response.status, body: await response.json() };
      }
      if (hold && kind === "quote" && Number(query?.end) - Number(query?.start) === sentence.length) {
        held = true;
        await hold.promise;
      }
      return result;
    });
    const inspector = (audit = true) => <RecordLiveAccess.Provider value={{ generation, quote: true, audit, revision: 0 }}>
      <RecordInspector id={id} search={{ version: hub.old.id, query: "violet rack" }} lang="en" deleted={() => {}} />
    </RecordLiveAccess.Provider>;
    const view = await render(inspector());
    const { container } = view;
    const button = (label: string) => byText(container, "button", label);
    const chooseSentence = () => {
      const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
      const start = field.value.indexOf(sentence);
      expect(start).toBeGreaterThanOrEqual(0);
      field.setSelectionRange(start, start + sentence.length);
    };
    const copy = () => click(button("Copy quote with source"));
    try {
      await until(() => !!button("Select a quote"));
      expect({ quotes, reads }).toEqual({ quotes: 0, reads: 0 });
      await click(button("Select a quote"));
      expect(container.querySelector("select")?.value).toBe(hub.old.id);
      await until(() => !!container.querySelector("textarea"));
      chooseSentence();
      await copy();
      await until(() => container.querySelector('[role="status"]')?.textContent === "Copied");
      const clipboard = await navigator.clipboard.readText();
      expect(clipboard).toBe(sentence + "\n\nSource: manual.note\nRecorded at: " + hub.original.t_start +
        "\nRecord ID: " + id + "\nVersion ID: " + hub.old.id +
        "\nVersion source: manual.correction\nVersion time: " + hub.old.t_start);

      const version = container.querySelector("select")!;
      await act(async () => { version.value = id; version.dispatchEvent(new Event("change", { bubbles: true })); });
      await until(() => container.querySelector("textarea")?.value.startsWith("First draft.") === true);
      chooseSentence();
      await copy();
      await until(() => container.querySelector('[role="status"]')?.textContent === "Copied");
      expect(await navigator.clipboard.readText()).toContain("Version ID: " + id);
      expect(await navigator.clipboard.readText()).toStartWith(sentence + "\n\n");

      await click(button("AI read history"));
      await until(() => container.querySelectorAll(".record-read-history li").length === 3);
      const history = container.querySelector(".record-read-history")!.textContent!;
      for (const word of ["Claude Code", "Codex", "Requested the original text", "Appeared in search results"]) expect(history).toContain(word);
      for (const word of ["summary-reference", "failed-read", "brief-only", "summary-only", "violet rack"]) expect(history).not.toContain(word);
      expect(reads).toBe(1);

      await navigator.clipboard.writeText("clipboard sentinel");
      hold = deferred<void>();
      chooseSentence();
      await copy();
      await until(() => held);
      // A reply from before going to the background is discarded even after returning.
      await act(async () => {
        Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
        Reflect.deleteProperty(document, "visibilityState");
        document.dispatchEvent(new Event("visibilitychange"));
      });
      hold.resolve();
      hold = undefined;
      await settle();
      expect(await navigator.clipboard.readText()).toBe("clipboard sentinel");
      expect(container.querySelector(".record-read-history")).toBeNull();
      expect(container.querySelector("textarea")).toBeNull();

      // Delay a real successful reply until the reader changes hubs.
      held = false;
      hold = deferred<void>();
      await click(button("Select a quote"));
      await until(() => !!container.querySelector("textarea"));
      chooseSentence();
      await copy();
      await until(() => held);
      generation++;
      paired = await hub.pair("admin");
      await act(async () => view.rerender(inspector()));
      hold.resolve();
      hold = undefined;
      await settle();
      expect(await navigator.clipboard.readText()).toBe("clipboard sentinel");
      expect(container.querySelector(".record-read-history")).toBeNull();
      await click(button("AI read history"));
      await until(() => container.querySelectorAll(".record-read-history li").length === 3);

      await hub.pair("admin");
      expect((await hub.call("/v1/settings/devices/" + paired.device + "/role", undefined, "PUT", { role: "view" })).status).toBe(200);
      await click(button("Hide AI read history"));
      await click(button("AI read history"));
      await until(() => container.querySelector(".record-read-history [role=alert]") !== null);
      expect(container.querySelector(".record-read-history li")).toBeNull();
      await act(async () => view.rerender(inspector(false)));
      expect(button("AI read history")).toBeUndefined();
      await click(button("Select a quote"));
      await until(() => !!container.querySelector("textarea"));
      chooseSentence();
      await copy();
      await until(() => container.querySelector('[role="status"]')?.textContent === "Copied");
      await navigator.clipboard.writeText("clipboard sentinel");
      paired = undefined;
      token = "expired-fixture-token";
      await copy();
      await until(() => container.querySelector(".record-quote-panel [role=alert]") !== null);
      expect(!!container.querySelector("textarea")).toBe(false);
      expect(await navigator.clipboard.readText()).toBe("clipboard sentinel");
      token = hub.token;
      await click(button("Close quote selection"));
      await click(button("Select a quote"));
      await until(() => !!container.querySelector("textarea"));
      chooseSentence();
      expect((await hub.call("/v1/records/" + hub.old.id, undefined, "DELETE")).status).toBe(200);
      await copy();
      await until(() => container.querySelector(".record-quote-panel [role=alert]") !== null);
      expect(await navigator.clipboard.readText()).toBe("clipboard sentinel");
      await hub.makePrivate();
      const originalVersion = container.querySelector("select")!;
      await act(async () => { originalVersion.value = id; originalVersion.dispatchEvent(new Event("change", { bubbles: true })); });
      await until(() => container.querySelector(".record-quote-panel [role=alert]") !== null);
      expect(!!container.querySelector(".record-quote-panel textarea")).toBe(false);
      expect(await navigator.clipboard.readText()).toBe("clipboard sentinel");
    } finally {
      hold?.resolve();
      await view.unmount();
      await hub.stop();
    }
  });
}
