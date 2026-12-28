import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { act } from "react";
import type { HistoryRecord } from "../backendTypes";
import scopeCases from "../../../schema/fixtures/desktop-search-scope.json";
import grouped from "../../../schema/fixtures/desktop-search-groups.json";

if (process.env.TACIT_SEARCH_COMPONENT_TEST === "1") {
  await registerSearchTests();
} else {
  // Other suites replace API modules. Keep these App and reader interactions in their own process.
  test("Windows Search and Ask through the app", () => {
    const result = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, TACIT_SEARCH_COMPONENT_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
  }, 60_000);
}

async function registerSearchTests() {
  const { byText, click, deferred, installDom, removeDom, render, settle, waitForPage } = await import("../testing");
  const { default: App } = await import("../App");
  const { api, RequestError } = await import("../api");
  const { toDayKey } = await import("../dates");

  beforeAll(installDom);
  afterAll(removeDom);

  const emptyPage = { records: [], next_cursor: null };
  const emptyTimeline = { days: [], next_cursor: null };
  const question = "Where did the garden layout change?";
  const note: HistoryRecord = {
    id: "search-quote-fixture", source: "codex.session", title: "Garden layout", t_start: new Date().toISOString(),
    body: "[我] Could the signs move?\n\n[AI] The green aisle stays open.\n\n[我] Thanks.",
  };
  const quote = "…[AI] The green aisle stays open.…";
  const hit = "[AI] The green aisle stays open.";
  const answer: Extract<Awaited<ReturnType<typeof api.ask>>, { status: "answered" }> = {
    status: "answered", queries: [], sentences: [{ text: `The record says “${quote}”`, cites: [1] }],
    evidence: [{ n: 1, record_id: note.id, version_id: note.id, quote, title: note.title, source: note.source, t_start: note.t_start }],
  };

  async function mount() {
    localStorage.clear();
    const view = await render(<App />);
    await click(byText(view.container, ".navigation button", "Search"));
    return view;
  }

  async function input(container: HTMLElement, value = question, selector = ".search-field input") {
    const field = container.querySelector<HTMLInputElement>(selector)!;
    // happy-dom does not deliver the native input event to React’s change plugin.
    const key = Object.keys(field).find(name => name.startsWith("__reactProps"))!;
    const props = (field as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[key];
    await act(async () => props.onChange({ target: { value } }));
    return field;
  }

  const enter = (input: HTMLInputElement, ctrlKey = false) => act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", ctrlKey, bubbles: true, cancelable: true }));
  });

  test("an exact window-title hit retains the source without printing the same line twice", async () => {
    const { RecordRow } = await import("./Rows");
    const record = { ...note, source: "windows.screen", title: "Orchard · Garden layout" };
    const renderLine = (text: string) => <RecordRow record={{ ...record, snippet: [{ text, isMatch: true }] }}
      lang="en" select={() => {}} query="Garden" />;
    const view = await render(<>{renderLine("Garden layout")}{renderLine("Garden layout notes")}</>);
    try {
      const [same, different] = view.container.querySelectorAll(".search-record-heading strong");
      expect(same?.textContent).toBe("Orchard");
      expect(different?.textContent).toBe("Orchard: Garden layout");
    } finally { await view.unmount(); }
  });

  test("an expanded search keeps the matching words in both sides of the dialogue", async () => {
    const view = await mount();
    try {
      await input(view.container, "seed harvest");
      await settle(275);
      await click(view.container.querySelector('.search-day [id^="search-segment-"]'));
      await settle();
      const dialogue = view.container.querySelector(".search-day .spoken-turns")!;
      expect([...dialogue.querySelectorAll("mark")].map(word => word.textContent)).toEqual(["seed", "harvest"]);
      expect(dialogue.querySelector("dd")?.textContent).toBe("What should go on each seed packet?");
    } finally { await view.unmount(); }
  });

  test("grouped hits keep every original within reach of the search field", async () => {
    const timeline = spyOn(api, "timeline").mockResolvedValue({ days: grouped.days, next_cursor: null });
    const records = spyOn(api, "searchRecords").mockResolvedValue({ ...emptyPage, records: grouped.records });
    const scroll = spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const view = await mount();
    try {
      const field = await input(view.container, grouped.query);
      await settle(275);
      const visibleIDs = () => [...view.container.querySelectorAll(".search-day .search-record")]
        .map(row => row.id.split("-").at(-1));
      expect(visibleIDs()).toEqual([...grouped.preview, ...grouped.standalone]);
      const title = view.container.querySelector("#search-record-reference .search-record-heading mark");
      expect(title?.textContent).toBe(grouped.query);
      const more = view.container.querySelector<HTMLButtonElement>(".search-day .search-disclosure")!;
      expect(more.getAttribute("aria-expanded")).toBe("false");
      expect(more.textContent).toContain(String(grouped.remaining.length));
      const down = () => act(async () => {
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      });
      const selected = () => view.container.querySelector("[data-keyboard-picked]");
      for (let i = 0; i < grouped.preview.length + 2; i++) await down();
      expect(selected()).toBe(more);
      await enter(field);
      expect(more.getAttribute("aria-expanded")).toBe("true");
      const order = [...view.container.querySelectorAll(".activities .search-record, .activities .search-disclosure")]
        .map(row => row === more ? "collapse" : row.id.split("-").at(-1));
      expect(order).toEqual(grouped.expandedOrder);
      expect(visibleIDs()).toEqual([...grouped.preview, ...grouped.remaining, ...grouped.standalone]);
      for (const id of grouped.remaining) {
        await down();
        expect(selected()?.id.endsWith("-" + id)).toBe(true);
      }
      await down();
      expect(selected()).toBe(more);
      scroll.mockClear();
      await enter(field);
      expect(more.getAttribute("aria-expanded")).toBe("false");
      expect(selected()).toBe(more);
      expect(scroll.mock.contexts.at(-1) === more).toBe(true);
      await enter(field);
      await down();
      expect(selected()?.id.endsWith("-" + grouped.remaining[0])).toBe(true);
      await click(more);
      expect(visibleIDs()).toEqual([...grouped.preview, ...grouped.standalone]);
      await click(more);
      // Reopening by pointer after collapsing a keyboard selection must not
      // reactivate the invisible fourth hit on Enter.
      expect(selected()).toBeNull();
      await down();
      expect(selected()?.id).toBe(view.container.querySelector(".search-day [data-search-choice]")?.id);
      expect(records).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
      for (const spy of [timeline, records, scroll]) spy.mockRestore();
    }
  });

  test("a partial search keeps readable rows, retries only the missing part and never arms Ask", async () => {
    const timeline = spyOn(api, "timeline").mockRejectedValueOnce(new RequestError(503)).mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockResolvedValue({ ...emptyPage, records: [note] });
    const ask = spyOn(api, "ask").mockResolvedValue({ status: "not_found", queries: [] });
    const view = await mount();
    try {
      const field = await input(view.container, "green aisle");
      await settle(265);
      const row = view.container.querySelector(".search-record");
      expect(row?.textContent).toContain("The green aisle stays open.");
      expect(view.container.textContent).toContain("The timeline search didn’t finish.");
      expect(view.container.textContent).not.toContain("No matching activities or records.");
      expect(view.container.querySelector(".search-ask")?.getAttribute("data-armed")).toBe("false");
      await enter(field);
      expect(ask).not.toHaveBeenCalled();
      await click(byText(view.container, ".load-failed button", "Retry"));
      expect(timeline).toHaveBeenCalledTimes(2);
      expect(records).toHaveBeenCalledTimes(1);
      expect(view.container.querySelector(".search-record")).toBe(row);
      expect(view.container.textContent).not.toContain("The timeline search didn’t finish.");
      await enter(field, true);
      expect(ask.mock.calls[0]?.[0].question).toBe("green aisle");

      // The rows found so far hold the place while another word is typed, but cannot be opened.
      const origin = field.closest<HTMLElement>(".reader-layer")!;
      origin.scrollTop = 288;
      await input(view.container, "green aisles");
      const held = view.container.querySelector(".search-record");
      expect(held?.closest("[inert]")).not.toBeNull();
      expect(held?.querySelector("mark")?.textContent).toBe("green aisle");
      expect(origin.scrollTop).toBe(288);
      await settle(265);
      expect(view.container.querySelector(".search-record")?.closest("[inert]")).toBeNull();
      expect(origin.scrollTop).toBe(0);
    } finally { await view.unmount(); for (const spy of [timeline, records, ask]) spy.mockRestore(); }
  });

  test("a synced transcript opens read-only while the Hub timeline is still waiting", async () => {
    const transcript: HistoryRecord = { ...note, id: "sync-copy-fixture", source: "android.audio",
      title: "New transcript", sync_copy: true };
    const wait = deferred<typeof emptyTimeline>();
    const timeline = spyOn(api, "timeline").mockReturnValue(wait.promise);
    const records = spyOn(api, "searchRecords").mockResolvedValue({ ...emptyPage, records: [transcript], offline: true });
    const snippets = spyOn(await import("./snippet"), "recordSnippet");
    const read = spyOn(api, "record").mockResolvedValue(transcript);
    const location = spyOn(api, "timelineLocation");
    const conversation = spyOn(api, "conversation");
    const view = await mount();
    try {
      await input(view.container, "green aisle");
      await settle(265);
      const row = view.container.querySelector(".search-record");
      expect(row?.textContent).toContain("green aisle");
      await click(row);
      expect(view.container.querySelector(".history-inspector")?.textContent).toContain("Tacit Sync transcript · Read-only");
      expect(view.container.querySelector(".history-inspector")?.textContent).toContain("The green aisle stays open.");
      expect(view.container.querySelector('.history-inspector button[aria-label="More"]')).toBeNull();
      expect(location).not.toHaveBeenCalled();
      expect(conversation).not.toHaveBeenCalled();
      await act(async () => wait.resolve(emptyTimeline));
      expect(view.container.querySelector(".search-record")?.textContent).toContain("green aisle");
      expect(snippets).toHaveBeenCalledTimes(1);
    } finally {
      await view.unmount();
      for (const spy of [timeline, records, read, location, conversation, snippets]) spy.mockRestore();
    }
  });

  test("offline results qualify the search scope even when timeline search is unavailable", async () => {
    const timeline = spyOn(api, "timeline").mockRejectedValueOnce(new RequestError(503)).mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockResolvedValueOnce({ ...emptyPage, offline: true })
      .mockResolvedValueOnce({ ...emptyPage, offline: true }).mockResolvedValue(emptyPage);
    const view = await mount();
    try {
      for (const q of ["offline partial", "offline empty"]) {
        const field = await input(view.container, q);
        await settle(265);
        expect(view.container.textContent).toContain("No matches on this PC. Try again when connected.");
        expect(view.container.querySelector(".search-ask")?.getAttribute("data-armed")).toBe("false");
        await enter(field);
      }
      await click(byText(view.container, ".load-failed button", "Retry"));
      expect(records).toHaveBeenCalledTimes(3);
      expect(timeline).toHaveBeenCalledTimes(3);
      expect(view.container.textContent).toContain("No matching activities or records.");
      expect(view.container.textContent).not.toContain("on this PC");
    } finally { await view.unmount(); records.mockRestore(); timeline.mockRestore(); }
  });

  test("a hit identifies a local-only search only for an explicit offline page, never after revocation", async () => {
    const { SearchPage } = await import("./SearchPage");
    const timeline = spyOn(api, "timeline");
    const records = spyOn(api, "searchRecords");
    try {
      for (const sample of scopeCases) {
        if (sample.timeline === "ok") timeline.mockResolvedValue(emptyTimeline);
        else timeline.mockRejectedValue(sample.timeline === "unreachable" ? new RequestError(0, "background_unavailable")
          : new RequestError(sample.timeline === "busy" ? 503 : 403));
        records.mockResolvedValue({ ...emptyPage, records: [note], offline: sample.offline });
        const view = await render(<SearchPage query="green aisle" lang="en" ready projects={[]} setQuery={() => {}}
          open={() => {}} openTask={() => {}} openRecord={() => {}} />);
        try {
          expect(!!view.container.querySelector(".search-local-scope"), sample.name).toBe(sample.scope);
          expect(!!view.container.querySelector(".search-record"), sample.name).toBe(!sample.withdraw);
          expect(view.container.querySelector(".search-ask")?.getAttribute("data-armed")).toBe("false");
          if (sample.timeline !== "ok") expect(view.container.querySelector(".load-failed")).not.toBeNull();
        } finally { await view.unmount(); }
      }
    } finally { timeline.mockRestore(); records.mockRestore(); }
  });

  test("rechecking a local hit starts both searches again, keeping the query, dates, source and project", async () => {
    const projects = spyOn(api, "projects").mockResolvedValue([{ id: "garden", name: "Seed garden" }]);
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const sources = spyOn(api, "recordSources").mockResolvedValue([note.source]);
    const groups = spyOn(api, "historyGroups").mockResolvedValue({ segments: [{
      id: "segment", start_ms: Date.parse(note.t_start), apps: [], record_ids: [note.id, "online"],
      thread: { id: "order", title: "Plan", brief: null, project_id: "garden" },
    }], conversations: [] });
    const records = spyOn(api, "searchRecords").mockImplementation(async (_q, _cursor, _filter, preferLive) => preferLive
      ? { ...emptyPage, records: [{ ...note, id: "online", body: "green aisle confirmed" }, { ...note, id: "elsewhere", body: "green aisle elsewhere" }] }
      : { records: [note], offline: true, next_cursor: "offline.old" });
    const ask = spyOn(api, "ask");
    const view = await mount();
    try {
      const field = await input(view.container, "green aisle");
      await settle(265);
      const select = async (label: string, value: string) => {
        const control = view.container.querySelector<HTMLSelectElement>('select[aria-label="' + label + '"]')!;
        await act(async () => { control.value = value; control.dispatchEvent(new Event("change", { bubbles: true })); });
      };
      await click(view.container.querySelector(".record-search-filters button"));
      await select("Date", "Today");
      await select("Source", note.source);
      await select("Project", "garden");
      expect(view.container.textContent).toContain("Only records on this PC were searched.");
      expect(view.container.querySelector(".search-record")?.textContent).toContain("The green aisle stays open.");
      field.focus();
      await enter(field);
      expect(ask).not.toHaveBeenCalled();
      const before = records.mock.calls.at(-1)!;
      const lastTimeline = timeline.mock.calls.at(-1)!;
      const timelineReads = timeline.mock.calls.length;
      await click(byText(view.container, ".search-local-scope button", "Search again"));
      expect(records.mock.calls.at(-1)).toEqual(["green aisle", undefined, before[2], true]);
      expect(before[2]).toMatchObject({ source: note.source, from: expect.any(String), to: expect.any(String) });
      expect(timeline).toHaveBeenCalledTimes(timelineReads + 1);
      expect(timeline.mock.calls.at(-1)).toEqual(lastTimeline);
      expect(view.container.querySelector(".search-local-scope")).toBeNull();
      expect(view.container.querySelectorAll(".search-record")).toHaveLength(1);
      expect(view.container.querySelector(".search-record")?.textContent).toContain("green aisle confirmed");
      expect(document.activeElement).toBe(field);
      expect(view.container.querySelector<HTMLButtonElement>(".search-ask")?.disabled).toBe(true);
    } finally { await view.unmount(); for (const spy of [projects, timeline, sources, groups, records, ask]) spy.mockRestore(); }
  });

  test("a late synced preview cannot restore a result after the timeline refused access", async () => {
    const pending = deferred<{ records: HistoryRecord[]; next_cursor: null; offline: boolean }>();
    const timeline = spyOn(api, "timeline").mockRejectedValue(new RequestError(403));
    const records = spyOn(api, "searchRecords").mockReturnValue(pending.promise);
    const view = await mount();
    try {
      await input(view.container, "green aisle");
      await settle(265);
      await act(async () => pending.resolve({ ...emptyPage, offline: true, records: [{ ...note, sync_copy: true }] }));
      expect(view.container.querySelector(".load-failed")).not.toBeNull();
      expect(view.container.querySelector(".search-record")).toBeNull();
      expect(view.container.querySelector(".search-local-scope")).toBeNull();
    } finally { await view.unmount(); timeline.mockRestore(); records.mockRestore(); }
  });

  test("a shorter search lets the reader pick a later keyword without losing the date or asking a model", async () => {
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockImplementation(async q =>
      q === "garden" ? { ...emptyPage, records: [note] } : emptyPage);
    const ask = spyOn(api, "ask").mockResolvedValue(answer);
    const view = await mount();
    try {
      const search = view.container;
      await click(byText(search, ".search-chip", "Date"));
      const choice = search.querySelector<HTMLSelectElement>('select[aria-label="Date"]')!;
      await act(async () => { choice.value = "Today"; choice.dispatchEvent(new Event("change", { bubbles: true })); });
      const field = await input(search, "schedule garden");
      await settle(285);
      const before = records.mock.calls.at(-1)!;
      expect(before[0]).toBe("schedule garden");
      expect(before[2]?.from).toBeTruthy();
      expect(records.mock.calls.some(([q]) => q === "garden" || q === "schedule")).toBe(false);
      expect(search.querySelector(".search-ask")?.getAttribute("data-armed")).toBe("true");
      const choices = search.querySelectorAll<HTMLButtonElement>(".search-retry-terms button");
      expect(Array.from(choices, button => button.textContent)).toEqual(["schedule", "garden"]);
      expect(choices[1].getAttribute("aria-label")).toBe("Search only for “garden”");
      await click(choices[1]);
      expect(field.value).toBe("garden");
      expect(document.activeElement).toBe(field);
      const after = records.mock.calls.at(-1)!;
      expect(after[0]).toBe("garden");
      expect(after[2]).toEqual(before[2]);
      expect(search.querySelector(".search-record")).not.toBeNull();
      expect(search.querySelector(".search-retry-terms")).toBeNull();
      expect(ask).not.toHaveBeenCalled();
    } finally { await view.unmount(); timeline.mockRestore(); records.mockRestore(); ask.mockRestore(); }
  });

  test("an empty complete search preselects Ask and its answer survives opening the exact passage and Settings", async () => {
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockResolvedValue(emptyPage);
    const ask = spyOn(api, "ask").mockResolvedValue(answer);
    const read = spyOn(api, "record").mockResolvedValue(note);
    const location = spyOn(api, "timelineLocation").mockResolvedValue({ date: toDayKey(new Date(note.t_start)), segment_id: null });
    const dayRecords = spyOn(api, "dayRecords").mockResolvedValue([note]);
    const remove = spyOn(api, "deleteRecord").mockResolvedValue(null);
    const anchor: Element[] = [];
    const scroll = spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { anchor.push(this); });
    const view = await mount();
    try {
      const field = await input(view.container);
      await enter(field);
      expect(ask).not.toHaveBeenCalled();
      await settle(265);
      expect(view.container.querySelector(".search-ask")?.getAttribute("data-armed")).toBe("true");
      await enter(field);
      expect(ask).toHaveBeenCalledTimes(1);
      const origin = view.container.querySelector<HTMLElement>('[data-reader-layer="origin"]')!;
      const answerBox = origin.querySelector(".ask-answer");
      expect(answerBox?.textContent).toContain("Codex");
      expect(answerBox?.textContent).not.toContain("[AI]");
      expect(answerBox?.textContent).not.toContain("No matching activities or records.");
      origin.scrollTop = 104;
      expect(origin.querySelector(".ask-source")?.getAttribute("aria-description")).toBe("Go to timeline");
      await click(origin.querySelector(".ask-source"));
      await waitForPage(view.container, ".detailed-day .history-inspector");
      const mark = view.container.querySelector(".raw-body mark");
      expect(mark?.textContent).toBe(hit);
      expect(anchor).toContain(mark!);
      expect(origin.hasAttribute("inert")).toBe(true);
      await click(view.container.querySelector('.back-button[aria-label="Back"]'));
      expect(origin.hasAttribute("inert")).toBe(false);
      expect(origin.scrollTop).toBe(104);
      expect(origin.querySelector(".ask-answer")).toBe(answerBox);
      await click(view.container.querySelector(".settings-entry"));
      await waitForPage(view.container, ".settings-back");
      await click(view.container.querySelector(".settings-back"));
      expect(origin.querySelector(".ask-answer")).toBe(answerBox);
      expect(field.value).toBe(question);
      expect(ask).toHaveBeenCalledTimes(1);

      await click(origin.querySelector(".ask-source"));
      const detail = view.container.querySelector('.reader-layer:not([inert])')!;
      await click(detail.querySelector('button[aria-label="More"]'));
      await click(byText(document, "[role=menuitem]", "Delete…"));
      await click(byText(detail.querySelector("dialog")!, "button", "Delete"));
      expect(remove).toHaveBeenCalledWith(note.id, note.id);
      expect(origin.querySelector(".ask-answer")).toBeNull();
    } finally { await view.unmount(); for (const spy of [timeline, records, ask, read, location, dayRecords, remove, scroll]) spy.mockRestore(); }
  });

  test("search shows the response limit and retries with the existing query", async () => {
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockRejectedValueOnce(new RequestError(413))
      .mockResolvedValue({ ...emptyPage, records: [note] });
    const view = await mount();
    try {
      await input(view.container, "green aisle");
      await settle(265);
      expect(view.container.querySelector(".search-page [role=alert]")?.textContent).toBe("Response too large. Narrow the search.");
      await click(byText(view.container, ".search-page button", "Retry"));
      await settle(265);
      expect(view.container.querySelector(".search-record-heading strong")).not.toBeNull();
      expect(view.container.querySelector(".search-page [role=alert]")).toBeNull();
    } finally { await view.unmount(); timeline.mockRestore(); records.mockRestore(); }
  });

  test("an answer is dropped when its page was left and permission, model, quota, cooldown, and offline failures can be retried", async () => {
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockResolvedValue(emptyPage);
    const pending = deferred<Awaited<ReturnType<typeof api.ask>>>();
    const ask = spyOn(api, "ask").mockImplementationOnce(() => pending.promise)
      .mockRejectedValueOnce(new RequestError(0, "permission_denied"))
      .mockResolvedValueOnce({ status: "error", error: "config_error", queries: [] })
      .mockRejectedValueOnce(new RequestError(413))
      .mockRejectedValueOnce(new RequestError(0, "bad_response"))
      .mockResolvedValueOnce({ status: "error", error: "cli_runtime_missing", queries: [] })
      .mockResolvedValueOnce({ status: "error", error: "quota", queries: [] })
      .mockResolvedValueOnce({ status: "error", error: "network", until: "2026-01-02T12:00:00Z", queries: [] })
      .mockRejectedValueOnce(new RequestError(0, "offline"))
      .mockRejectedValueOnce(new RequestError(0, "background_unavailable"))
      .mockResolvedValue({ status: "not_found", queries: [{ keywords: "green aisle" }] });
    const view = await mount();
    try {
      await enter(await input(view.container), true);
      expect(view.container.querySelector(".ask-pending")).toBeNull();
      await settle(380);
      expect(view.container.querySelector(".ask-pending")?.textContent).toContain("Looking…");
      await click(byText(view.container, ".navigation button", "Timeline"));
      await act(async () => pending.resolve({ status: "not_found", queries: [{ keywords: "discard this reply" }] }));
      await click(byText(view.container, ".navigation button", "Search"));
      expect(view.container.textContent).not.toContain("discard this reply");
      await enter(await input(view.container), true);
      for (const message of ["Access was denied", "Check your model settings", "Response too large", "returned an unreadable reply", "The command-line tool couldn't find Node.js. Reinstall the tool or Node.js.",
        "quota ran out", "You can ask again after", "The network is disconnected", "Can't reach background service"]) {
        expect(view.container.querySelector(".ask-answer [role=alert]")?.textContent).toContain(message);
        await click(byText(view.container, ".ask-answer button", "Retry"));
      }
      expect(view.container.querySelector(".ask-no-evidence")?.textContent).toContain("green aisle");
      expect(view.container.querySelector(".ask-follow-up input")).not.toBeNull();
    } finally { await view.unmount(); for (const spy of [timeline, records, ask]) spy.mockRestore(); }
  });

  test("a follow-up keeps the answer, while editing or clearing the search text withdraws it and cancels its request", async () => {
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockResolvedValue(emptyPage);
    const pending = deferred<Awaited<ReturnType<typeof api.ask>>>();
    const signals: (AbortSignal | undefined)[] = [];
    const ask = spyOn(api, "ask").mockImplementation((_, signal) => {
      signals.push(signal);
      return signals.length < 3 ? Promise.resolve(answer) : pending.promise;
    });
    const view = await mount();
    try {
      await enter(await input(view.container), true);
      const followUp = await input(view.container, "Who moved the signs?", ".ask-follow-up input");
      await act(async () => { followUp.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      expect(ask).toHaveBeenCalledTimes(2);
      expect(ask.mock.calls[1][0].history).toEqual([{ question, answer: answer.sentences[0].text }]);
      expect(view.container.querySelectorAll(".ask-answer .ask-turn")).toHaveLength(2);

      await input(view.container, `${question} `);
      expect(view.container.querySelectorAll(".ask-answer .ask-turn")).toHaveLength(2);
      await input(view.container, "Where did the shed move?");
      expect(view.container.querySelector(".ask-answer")).toBeNull();

      await enter(await input(view.container, "Where did the shed move?"), true);
      expect(ask).toHaveBeenCalledTimes(3);
      expect(ask.mock.calls[2][0].history).toEqual([]);
      expect(view.container.querySelector(".ask-answer")).not.toBeNull();
      await input(view.container, "");
      expect(signals[2]?.aborted).toBe(true);
      expect(view.container.querySelector(".ask-answer")).toBeNull();
      await act(async () => pending.resolve(answer));
      await input(view.container, "Where did the shed move?");
      expect(view.container.querySelector(".ask-answer")).toBeNull();
    } finally { await view.unmount(); for (const spy of [timeline, records, ask]) spy.mockRestore(); }
  });

  test("the project filter finds originals without search text and never sends an unscoped Ask", async () => {
    const second = { ...note, id: "other-note", title: "Outside the project" };
    const correction = { ...note, id: "corrected-note", corrects: note.id, t_start: new Date(Date.parse(note.t_start) + 86_400_000).toISOString() };
    const read = spyOn(api, "record").mockResolvedValue(note);
    const projects = spyOn(api, "projects").mockResolvedValue([{ id: "fixture-project", name: "Garden Walk" }]);
    const records = spyOn(api, "searchRecords").mockResolvedValue({ ...emptyPage, records: [correction, second] });
    const groups = spyOn(api, "historyGroups").mockResolvedValue({ segments: [{
      id: "fixture-segment", start_ms: Date.parse(note.t_start), apps: [], record_ids: [note.id],
      thread: { id: "garden-thread", title: "Plan", brief: null, project_id: "fixture-project" },
    }], conversations: [] });
    const ask = spyOn(api, "ask").mockResolvedValue({ status: "not_found", queries: [] });
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const view = await mount();
    try {
      const filter = view.container.querySelector<HTMLSelectElement>('select[aria-label="Project"]')!;
      await act(async () => {
        filter.value = "fixture-project";
        filter.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(view.container.querySelectorAll(".search-record")).toHaveLength(1);
      expect(view.container.querySelector(".search-record")?.textContent).toContain("Could the signs move?");
      expect(read).toHaveBeenCalledWith(note.id);
      expect(groups).toHaveBeenCalledTimes(1);
      expect(timeline).not.toHaveBeenCalled();
      const field = await input(view.container);
      await enter(field, true);
      expect(ask).not.toHaveBeenCalled();
    } finally { await view.unmount(); for (const spy of [read, projects, records, groups, ask, timeline]) spy.mockRestore(); }
  });

  test("a reader gesture during a pending transcript scrolls nowhere once the passage arrives", async () => {
    const { RecordInspector } = await import("../record/RecordInspector");
    const pending = deferred<HistoryRecord>();
    const read = spyOn(api, "record").mockImplementation(() => pending.promise);
    const scroll = spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
    const view = await render(<div className="reader-layer"><RecordInspector id={note.id} lang="en" deleted={() => {}}
      search={{ version: note.id, query: "", passage: { text: quote, version: note.id, kind: "citation" } }} /></div>);
    try {
      view.container.querySelector(".reader-layer")!.dispatchEvent(new Event("scroll"));
      await act(async () => pending.resolve(note));
      expect(view.container.querySelector(".raw-body mark")?.textContent).toBe(hit);
      expect(scroll).not.toHaveBeenCalled();
    } finally { await view.unmount(); read.mockRestore(); scroll.mockRestore(); }
  });
  test("opening the date picker leaves search unchanged, and returning to Search restores the query, filter, page and scroll", async () => {
    const second = { ...note, id: "page-two", body: "The second green aisle has a sign." };
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockImplementation(async (_q, cursor) =>
      cursor ? { ...emptyPage, records: [second] } : { next_cursor: "page-2", records: [note] });
    const marks = spyOn(api, "listQuoteMarks").mockResolvedValue({ next_cursor: null, marks: [{
      id: "marked", record_id: note.id, version_id: note.id, source: note.source, version_source: note.source,
      t_start: note.t_start, version_time: note.t_start, text: "The green aisle stays open.", title: note.title, start: 0, end: 26,
    }] });
    const view = await mount();
    try {
      const search = view.container.querySelector<HTMLElement>(".reader-layer:not([inert])")!;
      const date = byText(search, ".search-chip", "Date")!;
      await click(date);
      const picker = search.querySelector<HTMLSelectElement>('select[aria-label="Date"]')!;
      expect(document.activeElement === picker).toBe(true);
      await act(async () => { picker.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(date.getAttribute("aria-expanded")).toBe("false");
      expect(document.activeElement === date).toBe(true);
      await click(date);
      expect(date.getAttribute("data-active")).toBe("false");
      expect(search.querySelector("input[type=date]")).toBeNull();
      const preset = search.querySelector<HTMLSelectElement>('select[aria-label="Date"]')!;
      await act(async () => { preset.value = "custom"; preset.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(search.querySelector("input[type=date]")).not.toBeNull();
      await click(date);
      expect(records).not.toHaveBeenCalled();
      await click(date);
      const choice = search.querySelector<HTMLSelectElement>('select[aria-label="Date"]')!;
      await act(async () => { choice.value = "Today"; choice.dispatchEvent(new Event("change", { bubbles: true })); });
      expect(date.getAttribute("data-active")).toBe("true");
      const clear = byText(search, ".search-reset", "Clear filters")!;
      expect(clear.previousElementSibling?.classList.contains("search-chip")).toBe(true);
      const field = await input(search, "green aisle");
      await settle(265);
      await click(byText(search, "button.search-more", "Load more results"));
      const rows = [...search.querySelectorAll(".search-record")];
      expect(rows).toHaveLength(2);
      search.scrollTop = 120;
      await click(byText(view.container, ".navigation button", "Timeline"));
      await click(byText(view.container, ".navigation button", "Search"));
      expect(view.container.querySelector(".reader-layer:not([inert])")).toBe(search);
      expect(search.scrollTop).toBe(120);
      expect([...search.querySelectorAll(".search-record")]).toEqual(rows);
      expect(date.textContent).toContain("Today");
      expect(field.value).toBe("green aisle");

      (clear as HTMLElement).focus();
      expect(document.activeElement).toBe(clear!);
      await act(async () => clear.dispatchEvent(new KeyboardEvent("keydown", { key: "f", code: "KeyF", ctrlKey: true, bubbles: true, cancelable: true })));
      expect(document.activeElement).toBe(field);
      expect(search.scrollTop).toBe(120);

      const marked = search.querySelector<HTMLInputElement>('input[aria-label="Marked quotes only"]')!;
      await click(marked);
      expect(marked.checked).toBe(true);
      expect(search.querySelector(".search-record")?.getAttribute("aria-description")).toBe("View original");
      await click(byText(view.container, ".navigation button", "Timeline"));
      await click(byText(view.container, ".navigation button", "Search"));
      expect(marked.checked).toBe(true);
      expect(search.querySelector(".search-record")?.getAttribute("aria-description")).toBe("View original");
    } finally { await view.unmount(); records.mockRestore(); timeline.mockRestore(); marks.mockRestore(); }
  });

  test("search announces keyboard selection, scrolls the day heading into view and delays its progress indicator", async () => {
    const pending = deferred<{ records: HistoryRecord[]; next_cursor: null }>();
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockImplementation(() => pending.promise);
    const anchor: Element[] = [];
    const scroll = spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (this: Element) { anchor.push(this); });
    const view = await mount();
    try {
      const field = await input(view.container, "green aisle");
      await settle(265);
      expect(view.container.querySelector(".search-field .loading")).toBeNull();
      await settle(350);
      expect(view.container.querySelector(".search-field .spinner")).not.toBeNull();
      const earlier = { ...note, id: "earlier", t_start: new Date(Date.parse(note.t_start) - 86_400_000).toISOString(),
        title: "Garden map", body: "There is a map of the green aisle." };
      await act(async () => pending.resolve({ ...emptyPage, records: [note, earlier] }));
      expect(view.container.querySelector(".search-field .loading")).toBeNull();
      field.focus();
      for (const [index, text] of [note.title, earlier.title].entries()) {
        await act(async () => field.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
        expect(view.container.querySelector(".search-page > [role=status]")?.textContent).toBe(text);
        expect(anchor.at(-2)).toBe(view.container.querySelectorAll(".search-day .day-heading")[index]!);
        expect(document.activeElement).toBe(field);
      }
    } finally { pending.resolve(emptyPage); await view.unmount(); records.mockRestore(); timeline.mockRestore(); scroll.mockRestore(); }
  });

  test("a search hit for a participant alias opens the exact raw row even when present in the readable conversation", async () => {
    const body = "我：The labels are ready.\n对方 1：Put them by the gate.";
    const recording = { ...note, source: "windows.audio", body };
    const timeline = spyOn(api, "timeline").mockResolvedValue(emptyTimeline);
    const records = spyOn(api, "searchRecords").mockResolvedValue({ ...emptyPage, records: [{
      ...recording, participant_match: { text: "Put them by the gate.", revision_id: recording.id, line_index: 1 },
    }] });
    const read = spyOn(api, "record").mockResolvedValue(recording);
    const location = spyOn(api, "timelineLocation").mockResolvedValue({ date: toDayKey(new Date(recording.t_start)), segment_id: null });
    const dayRecords = spyOn(api, "dayRecords").mockResolvedValue([recording]);
    const conversation = spyOn(api, "conversation").mockResolvedValue({
      id: recording.id, record_ids: [recording.id], start: recording.t_start, end: recording.t_start,
      title: null, app: null, state: "short", summary: null, points: [],
      records: [{ id: recording.id, t_start: recording.t_start, t_end: null, body,
        participant_aliases: [{ participant: "1", name: "River", alias_revision: "a1" }] }],
      turns: [{ at: recording.t_start, speaker: "River", named_participant: true, text: "Put them by the gate.",
        sources: [{ record_id: recording.id, revision_id: recording.id, line_index: 1, start: 0, end: 21 }] }],
    });
    const view = await mount();
    try {
      await input(view.container, "River");
      await settle(265);
      await click(view.container.querySelector(".search-record"));
      const inspected = view.container.querySelector(".reader-layer:not([inert]) .transcript-line[data-lit=true]");
      expect(inspected?.textContent).toContain("River：Put them by the gate.");
    } finally {
      await view.unmount();
      for (const spy of [timeline, records, read, location, dayRecords, conversation]) spy.mockRestore();
    }
  });

}
