import { afterAll, expect, test } from "bun:test";
import { act } from "react";
import { recordDetailFixture, sentence } from "../../../hub/test/record-detail-fixture.ts";
import type { DeviceClient } from "../../../hub/src/devices/client.ts";

if (process.env.RA_WINDOWS_LIVE_RECORD_TEST === "1") {
  await registerTests();
} else {
  // This process has other tests that mock the API or switch the DOM global.
  test("Windows quote and read history through real HTTP", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, RA_WINDOWS_LIVE_RECORD_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }, 60_000);
}

async function registerTests() {
  const http = { fetch, Request, Response, Headers };
  const { byText, click, deferred, removeDom, render, settle } = await import("../testing");
  Object.assign(globalThis, http); // The fixture server and encrypted client use Bun's HTTP stack.
  const { mockIPC, clearMocks } = await import("@tauri-apps/api/mocks");
  const global = globalThis as typeof globalThis & { isTauri?: boolean };
  global.isTauri = true;
  const { RecordInspector } = await import("./RecordInspector");
  const { SearchPage } = await import("../search/SearchPage");
  const { RecordLiveAccess } = await import("./RecordLiveActions");
  afterAll(async () => { clearMocks(); delete global.isTauri; await removeDom(); });
  const more = (container: ParentNode) => container.querySelector('button[aria-label="More"]');
  async function action(container: ParentNode, label: string) {
    await click(more(container));
    await click(byText(document, "[role=menuitem]", label));
  }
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
    let rejectMark = false;
    let loseSelectionRead = false;
    let selectionReads = 0;
    mockIPC(async (command, raw) => {
      if (command !== "hub_request") throw new Error("Unexpected command");
      const { path, query, method, body } = raw as { path: string; query?: Record<string, string>; method: string; body?: object };
      if (path === "/v1/records/" + id) return { status: 200, body: cached };
      if (path.startsWith("/v1/quote-marks")) {
        expect(query?.backend_generation).toBe("0");
        if (path.endsWith("/selection") && method !== "PUT") {
          selectionReads++;
          if (loseSelectionRead) return { status: 503, body: {} };
        }
        if (offline || rejectMark && method === "PUT") return { status: 503, body: {} };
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
    const selectQuote = async (text: string) => {
      await until(() => !!container.querySelector("textarea"));
      const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
      const start = field.value.indexOf(text);
      await act(async () => {
        field.focus();
        field.setSelectionRange(start, start + text.length);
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
      expect(container.querySelector(".search-record")?.getAttribute("aria-description")).toBe("View original");
      await click(container.querySelector(".search-record"));
      expect(link).toBeDefined();
      return link!;
    };
    try {
      await until(() => !!more(container));
      await action(container, "Select a quote");
      await until(() => !!container.querySelector("textarea"));
      expect(container.querySelector(".record-quote-panel h3")?.textContent).toBe("Select a quote");
      expect(button("Copy quote with source")?.disabled).toBe(true);
      await selectQuote(" ");
      expect(button("Copy quote with source")?.disabled).toBe(false);
      expect(button("Mark as important")).toBeUndefined();
      await selectQuote(sentence);
      expect(button("Mark as important")).toBeUndefined();
      await until(() => button("Mark as important")?.disabled === false);
      rejectMark = true;
      await click(button("Mark as important"));
      await until(() => !!button("Retry"));
      expect(container.querySelector(".record-quote-panel")?.textContent).toContain("Quote marks are unavailable.");
      rejectMark = false;
      await click(button("Retry"));
      await until(() => button("Mark as important")?.disabled === false);
      const readsBeforeSave = selectionReads;
      loseSelectionRead = true;
      await click(button("Mark as important"));
      await until(() => button("Unmark as important")?.disabled === false);
      expect(button("Unmark as important")!.compareDocumentPosition(button("Copy quote with source")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await settle(170);
      expect(selectionReads).toBe(readsBeforeSave);
      expect(button("Retry")).toBeUndefined();
      loseSelectionRead = false;
      const link = await findMarks();
      await act(async () => view.rerender(inspector(link)));
      await until(() => container.querySelector(".raw-body mark")?.textContent === sentence);
      await action(container, "Select a quote");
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
      await until(() => !!more(view.container));
      await action(view.container, "Select a quote");
      await until(() => !!field());
      await action(view.container, "Has AI read this?");
      await until(() => !!history());
      const input = field()!;
      const index = input.value.indexOf(sentence);
      expect(index).toBeGreaterThanOrEqual(0);
      await act(async () => {
        input.focus();
        input.setSelectionRange(index, index + sentence.length);
        input.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Shift" }));
      });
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
      await action(view.container, "Select a quote");
      await until(() => !!view.container.querySelector('[role="alert"]'));
      expect(field()).toBeNull();
      await action(view.container, "Has AI read this?");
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
    let quotes = 0, reads = 0, emptyReads = false;
    mockIPC(async (command, raw) => {
      if (command !== "hub_request") throw new Error("Unexpected command");
      const { path, query, method } = raw as { path: string; query?: Record<string, string>; method: string };
      const kind = path.split("/").at(-1);
      if (kind === "quote") quotes++;
      if (kind === "agent-reads") {
        reads++;
        if (emptyReads) return { status: 200, body: { reads: [], next_cursor: null } };
      }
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
    const chooseSentence = async () => {
      const field = container.querySelector<HTMLTextAreaElement>("textarea")!;
      const start = field.value.indexOf(sentence);
      expect(start).toBeGreaterThanOrEqual(0);
      await act(async () => {
        field.focus();
        field.setSelectionRange(start, start + sentence.length);
        field.dispatchEvent(new KeyboardEvent("keyup", { bubbles: true, key: "Shift" }));
      });
    };
    const copy = () => click(button("Copy quote with source"));
    try {
      await until(() => !!more(container));
      expect({ quotes, reads }).toEqual({ quotes: 0, reads: 0 });
      await action(container, "Select a quote");
      expect(container.querySelector("select")?.value).toBe(hub.old.id);
      await until(() => !!container.querySelector("textarea"));
      await chooseSentence();
      await copy();
      await until(() => [...container.querySelectorAll('[role="status"]')].some(status => status.textContent === "Copied"));
      const clipboard = await navigator.clipboard.readText();
      expect(clipboard).toBe(sentence + "\n\nSource: manual.note\nRecorded at: " + hub.original.t_start +
        "\nRecord ID: " + id + "\nVersion ID: " + hub.old.id +
        "\nVersion source: manual.correction\nVersion time: " + hub.old.t_start);

      const version = container.querySelector("select")!;
      await act(async () => { version.value = id; version.dispatchEvent(new Event("change", { bubbles: true })); });
      await until(() => container.querySelector("textarea")?.value.startsWith("First draft.") === true);
      await chooseSentence();
      await copy();
      await until(() => [...container.querySelectorAll('[role="status"]')].some(status => status.textContent === "Copied"));
      expect(await navigator.clipboard.readText()).toContain("Version ID: " + id);
      expect(await navigator.clipboard.readText()).toStartWith(sentence + "\n\n");

      await action(container, "Has AI read this?");
      await until(() => container.querySelectorAll(".record-read-history li").length === 3);
      const history = container.querySelector(".record-read-history")!.textContent!;
      for (const word of ["Claude Code", "Codex", "Requested the original text", "Appeared in search results"]) expect(history).toContain(word);
      for (const word of ["summary-reference", "failed-read", "brief-only", "summary-only", "violet rack"]) expect(history).not.toContain(word);
      expect(reads).toBe(1);
      emptyReads = true;
      await click(byText(container, ".record-read-history button", "Collapse"));
      await action(container, "Has AI read this?");
      await until(() => container.querySelector(".record-read-history")?.textContent?.includes("No AI tool has read this record yet.") === true);
      emptyReads = false;

      await navigator.clipboard.writeText("clipboard sentinel");
      hold = deferred<void>();
      await chooseSentence();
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
      await action(container, "Select a quote");
      await until(() => !!container.querySelector("textarea"));
      await chooseSentence();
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
      await action(container, "Has AI read this?");
      await until(() => container.querySelectorAll(".record-read-history li").length === 3);

      await hub.pair("admin");
      expect((await hub.call("/v1/settings/devices/" + paired.device + "/role", undefined, "PUT", { role: "view" })).status).toBe(200);
      await click(byText(container, ".record-read-history button", "Collapse"));
      await action(container, "Has AI read this?");
      await until(() => container.querySelector(".record-read-history [role=alert]") !== null);
      expect(container.querySelector(".record-read-history li")).toBeNull();
      expect(container.querySelector(".record-read-history [role=alert]")?.textContent).toBe("Can't check AI reads right now.");
      await act(async () => view.rerender(inspector(false)));
      await click(more(container));
      expect(byText(document, "[role=menuitem]", "Has AI read this?")).toBeUndefined();
      await click(more(container));
      await action(container, "Select a quote");
      await until(() => !!container.querySelector("textarea"));
      await chooseSentence();
      await copy();
      await until(() => [...container.querySelectorAll('[role="status"]')].some(status => status.textContent === "Copied"));
      await navigator.clipboard.writeText("clipboard sentinel");
      paired = undefined;
      token = "expired-fixture-token";
      await copy();
      await until(() => container.querySelector(".record-quote-panel [role=alert]") !== null);
      expect(!!container.querySelector("textarea")).toBe(false);
      expect(await navigator.clipboard.readText()).toBe("clipboard sentinel");
      token = hub.token;
      await click(byText(container, ".record-quote-panel button", "Collapse"));
      await action(container, "Select a quote");
      await until(() => !!container.querySelector("textarea"));
      await chooseSentence();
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
  test("the quote picker disables oversized selections and withdraws text when its version expires", async () => {
    const hub = await recordDetailFixture();
    const { id } = hub.original;
    const body = "Garden labels. ".repeat(350);
    const version = { ...hub.original, body };
    let expires = false;
    let action: "verify" | "mark-probe" | "mark" | "copy" = "verify";
    mockIPC(async (_command, raw) => {
      const { path, query, method } = raw as { path: string; query?: Record<string, string>; method: string };
      if (path === "/v1/records/" + id) return { status: 200, body: version };
      if (path.endsWith("/quote")) {
        const start = Number(query?.start), end = Number(query?.end);
        return { status: 200, body: { record_id: id, version_id: id, text: body.slice(start, end),
          body_expired: expires && (action === "verify" || action === "copy" && end - start > 1) } };
      }
      if (path.endsWith("/selection")) return { status: 200, body: { marked: false, can_mark: true,
        body_expired: expires && (action === "mark" && method === "PUT" || action === "mark-probe" && method === "GET") } };
      throw new Error("Unexpected request");
    });
    const access = { generation: 91, revision: 0, quote: true, audit: false, mark: true };
    const page = (revision: number) => <RecordLiveAccess.Provider value={{ ...access, revision }}>
      <RecordInspector id={id} lang="en" deleted={() => {}} />
    </RecordLiveAccess.Provider>;
    const view = await render(page(0));
    const { container } = view;
    const field = () => container.querySelector<HTMLTextAreaElement>("textarea");
    const copy = () => byText(container, "button", "Copy quote with source") as HTMLButtonElement;
    async function select(end: number) {
      await act(async () => {
        field()!.focus();
        field()!.setSelectionRange(0, end);
        field()!.dispatchEvent(new KeyboardEvent("keyup", { key: "Shift", bubbles: true }));
      });
    }
    try {
      for (const [revision, operation] of (["verify", "copy", "mark", "mark-probe"] as const).entries()) {
        await act(async () => view.rerender(page(revision)));
        action = operation;
        expires = action === "verify";
        await until(() => !!more(container));
        await actionMenu();
        if (action !== "verify") {
          await until(() => !!field());
          expect(copy().disabled).toBe(true);
          await select(4097);
          expect(copy().disabled).toBe(true);
          await select(13);
          expect(copy().disabled).toBe(false);
          expires = true;
          if (action === "copy") await click(copy());
          else if (action === "mark") {
            await until(() => !!byText(container, "button", "Mark as important"));
            await click(byText(container, "button", "Mark as important"));
          }
        }
        await until(() => !!container.querySelector(".record-quote-panel")?.textContent?.includes("Screen text is kept for 2 days."));
        expect(field()).toBeNull();
      }
    } finally { await view.unmount(); await hub.stop(); }
    async function actionMenu() {
      await click(more(container));
      await click(byText(document, "[role=menuitem]", "Select a quote…"));
    }
  });

  test("the real backend rejects a stale deletion and accepts the version shown after refresh", async () => {
    const hub = await recordDetailFixture();
    const { id } = hub.original;
    const path = "/v1/records/" + id;
    const latest = await (await hub.call(path)).json();
    let stale = true;
    const deletions: number[] = [];
    mockIPC(async (_command, raw) => {
      const request = raw as { path: string; query?: Record<string, string>; method: string };
      if (request.path === path && request.method === "GET" && stale) {
        stale = false;
        return { status: 200, body: { ...latest, corrections: [hub.old] } };
      }
      const response = await hub.call(request.path + (request.query ? "?" + new URLSearchParams(request.query) : ""), undefined, request.method);
      if (request.path === path && request.method === "DELETE") deletions.push(response.status);
      return { status: response.status, body: await response.json() };
    });
    const removed: string[] = [];
    const view = await render(<RecordInspector id={id} lang="en" deleted={record => removed.push(record)} />);
    const { container } = view;
    async function remove() {
      await action(container, "Delete…");
      await click(byText(container.querySelector("dialog")!, "button", "Delete"));
    }
    try {
      await until(() => !!more(container));
      expect(container.querySelector(".raw-body")?.textContent).toContain("Older draft.");
      await remove();
      await until(() => container.querySelector(".raw-body")?.textContent === hub.latest.body);
      expect(deletions).toEqual([409]);
      expect(container.querySelector("[role=alert]")?.textContent).toBe("This record changed or was deleted. Review it before trying again.");
      expect((await hub.call(path)).status).toBe(200);
      await remove();
      await until(() => removed.length === 1);
      expect(deletions).toEqual([409, 200]);
      expect((await hub.call(path)).status).toBe(404);
    } finally { await view.unmount(); await hub.stop(); }
  });

  test("read history shows localized reader names and clock times without seconds", async () => {
    const hub = await recordDetailFixture();
    const record = hub.original;
    const at = new Date(2026, 10, 8, 13, 5, 49).toISOString();
    const language = Object.getOwnPropertyDescriptor(navigator, "language");
    Object.defineProperty(navigator, "language", { configurable: true, value: "en-US" });
    const reads = deferred<void>();
    let malformed = false;
    mockIPC(async (_command, raw) => {
      const { path } = raw as { path: string };
      if (path.endsWith("/agent-reads") && !malformed) {
        await reads.promise;
        return { status: 200, body: { reads: ["cli", "mcp", "ask"].map(tool => ({ tool, at, kind: "get" })), next_cursor: null } };
      }
      return { status: 200, body: record };
    });
    const view = await render(<RecordLiveAccess.Provider value={{ generation: 0, revision: 0, quote: false, audit: true }}>
      <RecordInspector id={record.id} lang="en" deleted={() => {}} />
    </RecordLiveAccess.Provider>);
    try {
      await until(() => !!more(view.container));
      await action(view.container, "Has AI read this?");
      expect(view.container.querySelector(".record-read-history .spinner")).not.toBeNull();
      await act(async () => reads.resolve());
      await until(() => view.container.querySelectorAll(".record-read-history li").length === 3);
      const rows = [...view.container.querySelectorAll(".record-read-history li")];
      expect(view.container.querySelector(".record-read-history h3")?.textContent).toBe("Has AI read this?");
      expect(rows.map(row => row.textContent?.split(" · ")[0])).toEqual(["Command line", "Other AI tool", "Ask"]);
      for (const row of rows) {
        expect(row.querySelector("time")?.textContent).toMatch(/01:05\s*PM$/);
        expect(row.querySelector("time")?.textContent).not.toContain(":49");
      }
      await click(byText(view.container, ".record-read-history button", "Collapse"));
      expect(view.container.querySelector(".record-read-history")).toBeNull();
      expect(document.activeElement).toBe(more(view.container)!);
      // A backend that returns the original for the subpath must not blank the whole reader.
      malformed = true;
      await action(view.container, "Has AI read this?");
      await until(() => !!view.container.querySelector(".record-read-history [role=alert]"));
      expect(view.container.querySelector(".record-read-history li")).toBeNull();
      expect(more(view.container)).not.toBeNull();
    } finally {
      reads.resolve();
      if (language) Object.defineProperty(navigator, "language", language);
      else Reflect.deleteProperty(navigator, "language");
      await view.unmount();
      await hub.stop();
    }
  });

}
