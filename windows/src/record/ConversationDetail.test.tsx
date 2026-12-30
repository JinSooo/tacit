import { expectCompositionBlocksSubmit } from "../ui/composition.testing";
import { act } from "react";
import { afterAll, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";
import { formatTime } from "../i18n";
import type { ConversationDetail as Detail, HistoryRecord } from "../backendTypes";

let reply: Detail | null | "error" = null;
const requested: string[] = [];
const share = mock(async (_title: string, _text: string) => {});
let failure: number | undefined;
const edits: unknown[] = [];
const saveAlias = mock(async (_id: string, _entry: unknown) => {});
let saving: Promise<void> | undefined;
let checking: Promise<Detail | null> | undefined;
let playable = true;
let refinable: string[] = [];
let refinement: { phase: string; error?: string } = { phase: "finished" };
const refined: unknown[] = [];
const play = mock(async () => {});
const pause = mock(() => {});
const storedRecords = new Map<string, HistoryRecord>();
mock.module("../api", () => ({
  native: true,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    shareText: share,
    participantAlias: saveAlias,
    conversationAudioAvailable: async (_id: string, _revision: string, ranges: unknown[]) => ranges.map(() => playable),
    conversationAudio: async () => btoa("fictional WAV"),
    refinementOptions: async (roots: string[]) => ({
      scope: "here", availableRoots: refinable.filter(id => roots.includes(id)),
      qualities: refinable.length ? [{ quality: "precise", installed: true, bytes: 1 }, { quality: "high", installed: false, bytes: 1 }] : [],
    }),
    startRefinement: async (run: unknown) => { refined.push(run); return "run-1"; },
    refinementState: async () => refinement,
    correctRecord: async (draft: unknown) => {
      edits.push(draft);
      if (saving) await saving;
      if (failure) throw new (await import("../api")).RequestError(failure);
    },
    conversation: async (id: string) => { requested.push(id); if (checking) return checking; if (reply === "error") throw new Error("down"); return reply; },
    icon: async () => null,
    record: async (id: string) => storedRecords.get(id) ?? null,
  },
}));
const { CutAccess } = await import("../segment-delete/SegmentCutSheet");
const { withdrawCutOwners } = await import("../segment-delete/withdrawal");
const { RecordInspector } = await import("./RecordInspector");
const { RecordLiveAccess } = await import("./RecordLiveActions");
const access = { generation: 1, revision: 0, quote: false, audit: false, edit: true };
const open = (quote = false) => render(<RecordLiveAccess.Provider value={{ ...access, quote }}><RecordInspector id="r1" lang="en" deleted={() => {}} /></RecordLiveAccess.Provider>);

beforeAll(installDom);
afterAll(removeDom);

const record = (id: string, start: string, body: string, source = "windows.audio"): HistoryRecord => ({
  id, source, title: "Conversation", body, t_start: start, t_end: start, device: "win-test0001", sensitivity: "normal",
});
const stored = "[10:02:11] 我：Let’s review the plan tomorrow.\n[10:02:19] 对方：I will bring the slides.";
storedRecords.set("r1", { ...record("r1", "2026-11-28T10:02:00+08:00", stored), source_ref: "demo-audio" });
const detail = (overrides: Partial<Detail> = {}): Detail => ({
  id: "r1", record_ids: ["r1"], start: "2026-11-28T10:02:00+08:00", end: "2026-11-28T10:04:00+08:00", app: null, state: "ready",
  title: "Release review", summary: "They agreed to review the plan tomorrow.", points: ["Review tomorrow", "Slides ready"],
  turns: [
    { at: "2026-11-28T10:02:11+08:00", speaker: "Me", text: "Let’s review the plan tomorrow.",
      sources: [{ record_id: "r1", revision_id: "r1", line_index: 0, start: 0, end: 31 }] },
    { at: "2026-11-28T10:02:19+08:00", speaker: "Speaker", text: "I will bring the slides.",
      sources: [{ record_id: "r1", revision_id: "r1", line_index: 1, start: 0, end: 24 }] },
  ],
  records: [{ id: "r1", t_start: "2026-11-28T10:02:00+08:00", t_end: "2026-11-28T10:04:00+08:00", body: stored }], ...overrides,
});

test("a conversation opens as its summary and cleaned-up transcript, with the stored text folded away", async () => {
  reply = detail();
  requested.length = 0;
  const view = await open();
  await settle(30);
  const text = view.container.textContent ?? "";
  expect(text).toContain("They agreed to review the plan tomorrow.");
  expect(view.container.querySelectorAll(".conversation-summary li")).toHaveLength(0);
  await click(byText(view.container, "button", "2 key points"));
  expect(view.container.querySelectorAll(".conversation-summary li")).toHaveLength(2);
  expect([...view.container.querySelectorAll(".turn-meta strong")].map(e => e.textContent)).toEqual(["Me", "Speaker"]);
  expect(text.indexOf("They agreed")).toBeLessThan(text.indexOf("Let’s review the plan tomorrow."));
  // The raw transcript is behind the "Original text" disclosure: closed at first, and shown in English markers.
  expect(view.container.querySelector(".raw-body")).toBeNull();
  await click(byText(view.container, "button", "Transcript"));
  expect(view.container.querySelector(".transcript")?.textContent).toContain("Me：Let’s review");
  expect(view.container.querySelector(".transcript")?.textContent).toContain("Speaker：I will bring");
  await click(byText(view.container, "button", "Copy"));
  expect(await navigator.clipboard.readText()).toBe(stored);
  expect(requested).toEqual(["r1"]);
  await view.unmount();
});

test("the released viewer reads point text with or without optional source fields", async () => {
  for (const sources of [undefined, [[{ record_id: "r1", revision_id: "r1", line_index: 1 }], []]]) {
    const base = detail();
    reply = JSON.parse(JSON.stringify({ ...base, point_sources: sources,
      records: base.records?.map(record => sources ? { ...record, revision_id: record.id } : record) })) as Detail;
    const view = await open();
    await settle(30);
    await click(byText(view.container, "button", "2 key points"));
    expect([...view.container.querySelectorAll(".conversation-summary li")].map(item => item.textContent))
      .toEqual(["Review tomorrow", "Slides ready"]);
    await view.unmount();
  }
});

test("before the summary exists the transcript is still readable, with no placeholder text", async () => {
  reply = detail({ state: "waiting", title: null, summary: null, points: [] });
  const view = await open();
  await settle(30);
  expect(view.container.querySelector(".conversation-summary")).toBeNull();
  expect(view.container.querySelectorAll(".turn").length).toBe(2);
  await view.unmount();
});

test("if the conversation cannot be read the stored records are shown instead", async () => {
  for (const failing of ["error", null] as const) {
    reply = failing;
    const view = await open();
    await settle(30);
    expect(view.container.querySelector(".conversation")).toBeNull();
    expect(view.container.querySelector(".raw-body")?.textContent).toContain("I will bring the slides.");
    await view.unmount();
  }
});


const secondLine = { record_id: "r1", revision_id: "r1", line_index: 1 };
const secondTurn = { at: "2026-11-28T10:02:19+08:00", speaker: "Speaker", text: "I will bring the slides.",
  sources: [{ ...secondLine, start: 0, end: "I will bring the slides.".length }] };
test("a summary point highlights its paragraph or opens the transcript when the source was removed from the reading copy", async () => {
  for (const turns of [[secondTurn], []]) {
    reply = detail({ turns, point_sources: [[secondLine], []] });
    const view = await open();
    try {
      await click(byText(view.container, "button", "2 key points"));
      await click(byText(view.container, ".conversation-summary li button", "Review tomorrow"));
      expect(view.container.querySelector(turns.length ? ".turn mark" : ".transcript-line[data-lit=true]")?.textContent)
        .toContain("I will bring the slides.");
    } finally { await view.unmount(); }
  }
});

test("a summary that is still to come, or never will, is said in one line above the words", async () => {
  for (const [state, message] of [["waiting", "The summary will appear later"], ["private", "Private content is excluded"], ["short", undefined]] as const) {
    reply = detail({ state });
    const view = await open();
    try {
      expect(view.container.querySelector(".conversation-summary")).toBeNull();
      expect(view.container.querySelector("h2")?.textContent).toBe("Release review");
      if (message) expect(view.container.querySelector(".record-page-note")?.textContent).toContain(message);
      else expect(view.container.querySelector(".record-page-note")).toBeNull();
      expect(view.container.querySelector(".turn")?.textContent).toContain("review the plan tomorrow");
    } finally { await view.unmount(); }
  }
});

const menuItem = (label: string) => byText(document, "[role=menuitem]", label);
async function type(input: HTMLInputElement, value: string) {
  const props = Object.keys(input).find(key => key.startsWith("__reactProps"))!;
  const { onChange } = (input as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[props];
  await act(async () => onChange({ target: { value } }));
}
const submit = (container: Element) => act(async () => {
  container.querySelector(".line-editor")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
});

test("a sentence is edited below itself; what was typed survives a failed save and a newer version of the line", async () => {
  reply = detail();
  edits.length = 0;
  const view = await open();
  try {
    await click(byText(view.container, "button", "Transcript"));
    await click(view.container.querySelectorAll(".transcript-line button[aria-haspopup]")[1]);
    await click(menuItem("Edit this line"));
    const line = view.container.querySelectorAll(".transcript-line")[1]!;
    const input = line.querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).toBe(input);
    const typed = "I will bring the printed handout.";
    await type(input, typed);
    await expectCompositionBlocksSubmit(input.form!, input);
    expect(edits).toHaveLength(0);
    failure = 500;
    await submit(line);
    expect(input.value).toBe(typed);
    expect(line.querySelector("[role=alert]")?.textContent).toContain("The background service encountered an error.");
    reply = detail({ records: [{ ...detail().records[0]!, revision_id: "new-version", body: stored.replace("slides.", "samples.") }] });
    failure = 409;
    await submit(line);
    expect(input.value).toBe(typed);
    expect(line.querySelector(".line-editor")?.textContent).toContain("I will bring the samples.");
    await submit(line);
    expect(edits[0]).toEqual(edits[1]);
    expect(edits[2]).toMatchObject({ body: expect.stringContaining(typed), context: { extra: {
      conversation_line_correction: { expected_revision_id: "new-version", line_index: 1, original_text: "I will bring the samples." },
    } } });
  } finally {
    failure = undefined;
    await view.unmount();
  }
});

test("if the line disappears meanwhile, what was typed is in the clipboard", async () => {
  reply = detail();
  const view = await open();
  try {
    await click(byText(view.container, "button", "Transcript"));
    await click(view.container.querySelectorAll(".transcript-line button[aria-haspopup]")[1]);
    await click(menuItem("Edit this line"));
    await type(view.container.querySelector<HTMLInputElement>(".line-editor input")!, "I will bring the posters.");
    reply = detail({ records: [{ ...detail().records[0]!, revision_id: "shorter", body: stored.split("\n")[0]! }] });
    failure = 409;
    await submit(view.container);
    await settle();
    expect(await navigator.clipboard.readText()).toBe("I will bring the posters.");
    expect(view.container.querySelector(".line-editor")).toBeNull();
    expect(view.container.querySelector(".record-page-note")?.textContent).toContain("Your text was copied");
  } finally {
    failure = undefined;
    await view.unmount();
  }
});

test("the transcript menu offers line editing, speaker choices and naming in that order", async () => {
  const transcript = detail().records![0]!;
  reply = detail({ records: [{ ...transcript, body: stored.replace("对方：", "对方 2："),
    speaker_corrections: [{ line_index: 1, original_speaker: "对方 3" }],
  }] });
  const view = await open();
  try {
    await click(byText(view.container, "button", "Transcript"));
    const row = view.container.querySelectorAll(".transcript-line")[1]!;
    await act(async () => row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 15, clientY: 15 })));
    const items = [...document.querySelectorAll("[role=menuitem]")].map(item => item.textContent);
    expect(items[0]).toBe("Edit this line…");
    expect(items).toEqual(["Edit this line…", "Change speaker", "Who is this…"]);
    const trigger = menuItem("Change speaker") as HTMLButtonElement;
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    });
    const submenu = () => document.getElementById(trigger.getAttribute("aria-controls") ?? "");
    expect(submenu()?.querySelector("[role=menuitem]")?.textContent).toBe("Me");
    expect(submenu()?.textContent).toContain("Restore original speaker");
    expect(submenu()?.querySelector('[role="separator"]')?.nextElementSibling?.textContent).toContain("Restore original speaker");
    const key = (element: Element, key: string) => act(async () => {
      element.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });
    await key(trigger, "ArrowRight");
    expect(document.activeElement?.textContent).toBe("Me");
    await key(document.activeElement!, "ArrowLeft");
    expect(document.activeElement).toBe(trigger);
    expect(submenu()).toBeNull();
    await key(trigger, "Enter");
    expect(document.activeElement?.textContent).toBe("Me");
    await key(document.activeElement!, "Escape");
    expect(document.activeElement).toBe(trigger);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(submenu()).toBeNull();
  } finally { await view.unmount(); }
});

test("another speaker is saved as soon as it is chosen; a line that changed meanwhile asks again", async () => {
  reply = detail();
  edits.length = 0;
  const view = await open();
  try {
    await click(byText(view.container, "button", "Transcript"));
    const choose = async () => {
      await click(view.container.querySelectorAll(".transcript-line button[aria-haspopup]")[1]);
      await click(menuItem("Change speaker"));
      await click(menuItem("Me"));
      await settle();
    };
    await choose();
    expect(edits).toEqual([expect.objectContaining({ body: stored.replace("对方：", "我："), corrects: "r1" })]);
    expect(view.container.querySelector("[role=alert]")).toBeNull();
    failure = 409;
    await choose();
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe("This line changed. Choose the speaker again.");
  } finally {
    failure = undefined;
    await view.unmount();
  }
});

test("nothing can be changed without the right to", async () => {
  reply = detail();
  const view = await render(<RecordLiveAccess.Provider value={{ ...access, edit: false }}><RecordInspector id="r1" lang="en" deleted={() => {}} /></RecordLiveAccess.Provider>);
  try {
    await click(byText(view.container, "button", "Transcript"));
    expect(view.container.querySelectorAll(".transcript-line")).toHaveLength(2);
    expect(view.container.querySelector(".transcript-line button")).toBeNull();
  } finally { await view.unmount(); }
});

test("losing the direct connection closes a transcript edit and an open edit menu", async () => {
  reply = detail();
  const page = (edit: boolean) => <RecordLiveAccess.Provider value={{ ...access, edit }}>
    <RecordInspector id="r1" lang="en" deleted={() => {}} />
  </RecordLiveAccess.Provider>;
  const view = await render(page(true));
  try {
    await click(byText(view.container, "button", "Transcript"));
    const openMenu = () => act(async () => view.container.querySelector(".transcript-line")!.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 15, clientY: 15 }),
    ));
    await openMenu();
    await click(menuItem("Edit this line…"));
    expect(view.container.querySelector(".line-editor")).not.toBeNull();
    await openMenu();
    expect(menuItem("Edit this line…")).toBeDefined();
    await act(async () => view.rerender(page(false)));
    expect(view.container.querySelector(".line-editor")).toBeNull();
    expect(menuItem("Edit this line…")).toBeUndefined();
    expect(view.container.querySelector(".transcript")?.textContent).toContain("bring the slides");
    await act(async () => view.rerender(page(true)));
    expect(view.container.querySelector(".line-editor")).toBeNull();
  } finally { await view.unmount(); }
});

test("the time of a paragraph plays it; another paragraph, the transcript and leaving the page stop it", async () => {
  reply = detail();
  const originalAudio = globalThis.Audio;
  globalThis.Audio = class {
    currentTime = 0;
    play = play;
    pause = pause;
    load() {}
    removeAttribute() {}
  } as unknown as typeof Audio;
  const view = await open();
  const times = () => [...view.container.querySelectorAll<HTMLButtonElement>(".turn .conversation-time")];
  const playing = () => [...view.container.querySelectorAll(".turn")].map(turn => turn.getAttribute("data-playing") === "true");
  try {
    expect(times()).toHaveLength(2);
    await click(times()[0]);
    expect(play).toHaveBeenCalledTimes(1);
    expect(playing()).toEqual([true, false]);
    let before = pause.mock.calls.length;
    await click(times()[1]);
    expect(pause.mock.calls.length).toBeGreaterThan(before);
    expect(playing()).toEqual([false, true]);
    before = pause.mock.calls.length;
    await act(async () => withdrawCutOwners({ all: false, roots: [], origins: ["demo-audio"] }));
    expect(pause.mock.calls.length).toBeGreaterThan(before);
    expect(playing()).toEqual([false, false]);
    await click(times()[1]);
    before = pause.mock.calls.length;
    await click(byText(view.container, "button", "Transcript"));
    expect(pause.mock.calls.length).toBeGreaterThan(before);
    await click(byText(view.container, "button", "Conversation"));
    await click(times()[0]);
    before = pause.mock.calls.length;
    await view.unmount();
    expect(pause.mock.calls.length).toBeGreaterThan(before);
  } finally { globalThis.Audio = originalAudio; }
});

test("watch transcripts never offer playback or another transcription even if local audio reports a match", async () => {
  const original = storedRecords.get("r1")!;
  storedRecords.set("r1", { ...original, source: "watch.audio", device: "watch-abcde234" });
  reply = detail();
  refinable = ["r1"];
  const view = await open();
  try {
    await settle(30);
    expect(view.container.querySelector(".inspector-meta")?.textContent).toContain("Apple Watch recording");
    expect(view.container.querySelector(".turn time")?.getAttribute("datetime")).toBe(reply.turns[0]!.at);
    expect(view.container.querySelector(".conversation-time")).toBeNull();
    expect(view.container.querySelector('[aria-label="Transcribe again"]')).toBeNull();
  } finally {
    await view.unmount();
    storedRecords.set("r1", original);
    refinable = [];
  }
});

test("without the sound on this computer a paragraph only shows its time", async () => {
  reply = detail();
  playable = false;
  const view = await open();
  try {
    const time = view.container.querySelector(".turn time");
    const at = reply.turns[0]!.at;
    // The heading follows the reader’s regional clock. The speaker line adds
    // seconds without switching a 12-hour afternoon back to 24-hour notation.
    expect(time?.getAttribute("datetime")).toBe(at);
    expect(time?.textContent?.replace(":11", "")).toBe(formatTime(at, "en"));
    expect(time?.textContent).toContain(":11");
    expect(view.container.querySelector(".conversation-time")).toBeNull();
  } finally {
    playable = true;
    await view.unmount();
  }
});

test("only what this computer still has the sound of is transcribed again, after a question, and says what came of it", async () => {
  reply = detail();
  const without = await open();
  await settle(30);
  expect(byText(without.container, "button", "Transcribe again")).toBeUndefined();
  await without.unmount();

  refinable = ["r1"];
  const view = await open();
  try {
    await settle(30);
    const choose = async (name: string) => {
      await click(view.container.querySelector('[aria-label="Transcribe again"]'));
      await click([...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent?.startsWith(name)));
    };
    await choose("High accuracy");
    expect(view.container.querySelector("dialog")?.textContent).toContain("First download: ");
    await click(byText(view.container.querySelector("dialog")!, "button", "Cancel"));
    expect(refined).toEqual([]);

    reply = detail({ turns: detail().turns.map(turn => ({ ...turn, text: turn.text.replace("slides", "printed slides") })) });
    refinement = { phase: "partial" };
    await choose("Precise");
    expect(view.container.querySelector("dialog")?.textContent).not.toContain("First download");
    await click(byText(view.container.querySelector("dialog")!, "button", "Transcribe again"));
    expect(refined).toEqual([{ scope: "here", roots: ["r1"], quality: "precise" }]);
    expect(view.container.querySelector(".refining")).not.toBeNull();
    await settle(1100);
    expect(view.container.querySelector(".refining")).toBeNull();
    expect(view.container.querySelector("dialog")?.textContent).toContain("Some parts were updated.");
    expect(view.container.querySelector(".turns")?.textContent).toContain("printed slides");
    await click(byText(view.container.querySelector("dialog")!, "button", "OK"));

    refinement = { phase: "finished" };
    reply = "error";
    await choose("Precise");
    await click(byText(view.container.querySelector("dialog")!, "button", "Transcribe again"));
    await settle(1100);
    expect(view.container.querySelector("dialog")?.textContent).toContain("Reading copy updated. Reopen the conversation.");
    expect(view.container.querySelector(".turns")?.textContent).toContain("printed slides");
    await click(byText(view.container.querySelector("dialog")!, "button", "OK"));

    refinement = { phase: "failed", error: "refinement_busy" };
    await choose("Precise");
    await click(byText(view.container.querySelector("dialog")!, "button", "Transcribe again"));
    await settle(1100);
    expect(view.container.querySelector("dialog")?.textContent).toContain("Processing another recording.");
  } finally {
    refinable = [];
    await view.unmount();
  }
});

test("a partial selection maps to LF lines across a blank row and opens the same menu with Shift+F10", async () => {
  const cut = mock((_rows: unknown, _points: unknown) => {});
  const original = detail().records[0]!;
  reply = detail({ records: [{ ...original, body: stored.replace("\n", "\n\n"), segment_cut: true, revision_id: "new-r1" }] });
  const view = await render(<CutAccess.Provider value={{ open: cut }}><RecordLiveAccess.Provider value={access}>
    <RecordInspector id="r1" lang="en" deleted={() => {}} />
  </RecordLiveAccess.Provider></CutAccess.Provider>);
  try {
    await click(byText(view.container, "button", "Transcript"));
    const transcript = view.container.querySelector<HTMLElement>(".transcript")!;
    const spans = transcript.querySelectorAll(".transcript-text");
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.setStart(spans[0]!.firstChild!, 2);
    range.setEnd(spans[2]!.firstChild!, 4);
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => transcript.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true })));
    const options = document.querySelectorAll("[role=menuitem]");
    expect(options[options.length - 1]?.textContent).toBe("Delete this part…");
    await click(options[options.length - 1]);
    expect(cut.mock.calls[0]?.[1]).toEqual({
      first: { root: "r1", revision: "new-r1", line: 0 },
      last: { root: "r1", revision: "new-r1", line: 2 },
    });
  } finally {
    window.getSelection()?.removeAllRanges();
    await view.unmount();
  }
});

test("the cut menu stays hidden for a selection touching an unregistered record, private text or an open editor", async () => {
  const registered = { ...detail().records[0]!, segment_cut: true };
  const open = async () => {
    const view = await render(<CutAccess.Provider value={{ open: () => {} }}><RecordLiveAccess.Provider value={access}>
      <RecordInspector id="r1" lang="en" deleted={() => {}} />
    </RecordLiveAccess.Provider></CutAccess.Provider>);
    await click(byText(view.container, "button", "Transcript"));
    return view;
  };
  async function menu(view: Awaited<ReturnType<typeof open>>, first: number, last: number) {
    const spans = view.container.querySelectorAll(".transcript-text");
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.setStart(spans[first]!.firstChild!, 1);
    range.setEnd(spans[last]!.firstChild!, 4);
    selection.removeAllRanges();
    selection.addRange(range);
    await act(async () => spans[first]!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })));
    return byText(document, "[role=menuitem]", "Delete this part…");
  }

  reply = detail({ records: [registered, { ...registered, id: "unregistered", segment_cut: undefined }] });
  let view = await open();
  try { expect(await menu(view, 0, 2)).toBeUndefined(); }
  finally { await view.unmount(); }

  reply = detail({ state: "private", records: [registered] });
  view = await open();
  try { expect(await menu(view, 0, 0)).toBeUndefined(); }
  finally { await view.unmount(); }

  reply = detail({ records: [registered] });
  view = await open();
  try {
    window.getSelection()?.removeAllRanges();
    await click(view.container.querySelector(".transcript-line .icon-button"));
    await click(byText(document, "[role=menuitem]", "Edit this line"));
    expect(view.container.querySelector(".transcript-line input")).not.toBeNull();
    expect(await menu(view, 1, 1)).toBeUndefined();
    await act(async () => withdrawCutOwners({ all: false, roots: ["r1"], origins: [] }));
    expect(view.container.querySelector(".transcript-line input")).toBeNull();
  } finally {
    window.getSelection()?.removeAllRanges();
    await view.unmount();
  }
});

test("a share preview closes when the recording origin is withdrawn", async () => {
  reply = detail();
  const view = await open(true);
  try {
    await click(byText(view.container, "button", "Share"));
    const dialog = view.container.querySelector("dialog");
    expect(dialog?.textContent).toContain("They agreed to review the plan tomorrow.");
    await act(async () => withdrawCutOwners({ all: false, roots: [], origins: ["not-this-recording"] }));
    expect(view.container.querySelector("dialog")).toBe(dialog);
    await act(async () => withdrawCutOwners({ all: false, roots: [], origins: ["demo-audio"] }));
    expect(view.container.querySelector("dialog")).toBeNull();
  } finally { await view.unmount(); }
});

test("collapsing stops a playing paragraph that disappears but leaves a visible one playing", async () => {
  const originalAudio = globalThis.Audio;
  const paused = mock(() => {});
  globalThis.Audio = class {
    play = async () => {};
    pause = paused;
    load() {}
    removeAttribute() {}
  } as unknown as typeof Audio;
  const recording = detail().records![0]!;
  const turns = Array.from({ length: 81 }, (_, index) => {
    const clock = new Date(Date.UTC(2026, 10, 28, 10, 2, index + 1)).toISOString().slice(11, 19);
    const text = `Seed packet ${index + 1}.`;
    return { at: `2026-11-28T${clock}+08:00`, clock, speaker: "Me", text,
      sources: [{ record_id: "r1", revision_id: "r1", line_index: index, start: 0, end: text.length }] };
  });
  reply = detail({ turns, records: [{ ...recording, body: turns.map(turn => `[${turn.clock}] 我：${turn.text}`).join("\n") }] });
  const view = await open();
  try {
    const toggle = () => view.container.querySelector(".conversation-more");
    const times = () => view.container.querySelectorAll(".conversation-time");
    await click(toggle());
    await click(times()[80]);
    expect(view.container.querySelector('.turn[data-row="80"]')?.getAttribute("data-playing")).toBe("true");
    await click(toggle());
    expect(paused).toHaveBeenCalled();
    expect(view.container.querySelector(".turn[data-playing=true]")).toBeNull();

    await click(toggle());
    await click(times()[0]);
    paused.mockClear();
    await click(toggle());
    expect(paused).not.toHaveBeenCalled();
    expect(view.container.querySelector('.turn[data-row="0"]')?.getAttribute("data-playing")).toBe("true");
  } finally { await view.unmount(); globalThis.Audio = originalAudio; }
});

test("an empty readable conversation still lets the reader open the raw transcript", async () => {
  reply = detail({ turns: [], state: "waiting" });
  const view = await open();
  try {
    expect(view.container.textContent).toContain("No readable transcript");
    expect(view.container.querySelector(".transcript")).toBeNull();
    await click(byText(view.container, "button", "Transcript"));
    expect(view.container.querySelector(".transcript")?.textContent).toContain("I will bring the slides.");
    await click(byText(view.container, "button", "Conversation"));
    expect(view.container.textContent).toContain("No readable transcript");
  } finally { await view.unmount(); }
});

test("Share sends only the selected preview text and a failed system share leaves Copy available", async () => {
  share.mockClear();
  reply = detail();
  const view = await open(true);
  try {
    await click(byText(view.container, "button", "Share"));
    const dialog = view.container.querySelector("dialog")!;
    await click(byText(dialog, "button", "Share…"));
    expect(share).toHaveBeenLastCalledWith("Conversation", "They agreed to review the plan tomorrow.");
    await click(byText(dialog, "button", "Full conversation"));
    const selected = dialog.querySelector(".conversation-share-preview")!.textContent;
    share.mockRejectedValueOnce(new Error("system share unavailable"));
    await click(byText(dialog, "button", "Share…"));
    expect(share).toHaveBeenLastCalledWith("Conversation", selected);
    expect(dialog.querySelector("[role=alert]")?.textContent).toContain("You can still copy this text.");
    await click(byText(dialog, "button", "Copy"));
    expect(await navigator.clipboard.readText()).toBe(selected!);

    reply = detail({ summary: "Updated after the preview opened." });
    await click(byText(dialog, "button", "Share…"));
    expect(share).toHaveBeenCalledTimes(2);
    expect(dialog.querySelector("[role=alert]")?.textContent).toContain("The conversation changed");
  } finally { await view.unmount(); }
});

test("the header copies the aliased transcript and Share requires a live backend", async () => {
  const body = "[10:02:10] 对方 01：Count the trays.\n[10:02:11] 我：Six trays.";
  reply = detail({ records: [{ ...detail().records[0]!, body, participant_aliases: [{ participant: "1", name: "River", alias_revision: "alias-1" }] }] });
  const view = await open();
  try {
    expect(byText(view.container, "button", "Share")).toBeUndefined();
    await click(view.container.querySelector('button[title="Copy original transcript"]'));
    expect(await navigator.clipboard.readText()).toBe(body.replace("对方 01", "River"));
  } finally { await view.unmount(); }
});

test("a corrected word has a keyboard-operable control for its original wording", async () => {
  const turn = { ...detail().turns[0]!, text: "The tray holds kale.", spellings: [{ start: 15, end: 19, original: "pail" }] };
  reply = detail({ turns: [turn], records: [] });
  const view = await open();
  try {
    expect(view.container.querySelector(".conversation > h3")?.textContent).toBe("Conversation");
    const word = view.container.querySelector<HTMLButtonElement>("button.conversation-spelling")!;
    expect(word.textContent).toBe("kale");
    word.focus();
    expect(document.activeElement).toBe(word);
    expect(document.getElementById(word.getAttribute("popovertarget")!)?.textContent).toBe("Original: pail");
  } finally { await view.unmount(); }
});

test("the speaker menu distinguishes shared aliases and the correction shows the previous speaker's alias", async () => {
  reply = detail({ records: [{ ...detail().records[0]!, body: "我：Welcome.\n对方 1：I brought a tray.\n对方 2：I brought seedlings.",
    participant_aliases: [{ participant: "1", name: "River", alias_revision: "a1" }, { participant: "2", name: "River", alias_revision: "a2" }],
    speaker_corrections: [{ line_index: 0, original_speaker: "对方01" }] }] });
  const view = await open();
  try {
    await click(byText(view.container, "button", "Transcript"));
    const first = view.container.querySelector(".transcript-line")!;
    await click(first.querySelector("button[aria-haspopup=menu]"));
    await click(menuItem("Change speaker"));
    expect(menuItem("River · Speaker 1")).toBeDefined();
    expect(menuItem("River · Speaker 2")).toBeDefined();
    expect(first.querySelector("details p")?.textContent).toContain("River");
  } finally { await view.unmount(); }
});

test("a line save locks the transcript switch and Retry reloads the line without writing the stale draft again", async () => {
  reply = detail();
  edits.length = 0;
  const view = await open();
  const finish = deferred<void>();
  try {
    await click(byText(view.container, "button", "Transcript"));
    const line = view.container.querySelectorAll(".transcript-line")[1]!;
    await click(line.querySelector("button[aria-haspopup=menu]"));
    await click(menuItem("Edit this line"));
    const input = line.querySelector<HTMLInputElement>("input")!;
    await type(input, "I brought a tray.");
    failure = 409;
    saving = finish.promise;
    reply = "error";
    await submit(line);
    expect((byText(view.container, ".segmented button", "Conversation") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish.resolve());
    const retry = byText(line, 'button[type=submit]', "Retry");
    expect(retry).toBeDefined();
    reply = detail({ records: [{ ...detail().records[0]!, revision_id: "new-version", body: stored.replace("slides.", "samples.") }] });
    await click(retry);
    expect(edits).toHaveLength(1);
    expect(input.value).toBe("I brought a tray.");
    expect(line.querySelector(".line-editor-newer")?.textContent).toContain("I will bring the samples.");
    expect(byText(line, 'button[type=submit]', "Save")).toBeDefined();
  } finally { saving = undefined; failure = undefined; await view.unmount(); }
});

test("Share shows progress only if checking the live conversation takes a moment", async () => {
  reply = detail();
  const view = await open(true);
  const pending = deferred<Detail>();
  try {
    checking = pending.promise;
    await click(byText(view.container, "button", "Share"));
    expect(view.container.querySelector("dialog .loading")).toBeNull();
    await settle(380);
    expect(view.container.querySelector("dialog .loading .spinner")).not.toBeNull();
    await act(async () => pending.resolve(detail()));
    expect(view.container.querySelector("dialog .loading")).toBeNull();
    expect(view.container.querySelector(".conversation-share-preview")).not.toBeNull();
  } finally { checking = undefined; pending.resolve(detail()); await view.unmount(); }
});

test("naming a participant waits for a committed name", async () => {
  saveAlias.mockClear();
  reply = detail({ records: [{ ...detail().records[0]!, body: stored.replace("对方：", "对方 1：") }] });
  const view = await open();
  try {
    await click(byText(view.container, "button", "Transcript"));
    await click(view.container.querySelectorAll(".transcript-line button[aria-haspopup]")[1]);
    await click(menuItem("Who is this…"));
    const input = view.container.querySelector<HTMLInputElement>(".line-editor input")!;
    await type(input, "小禾");
    await expectCompositionBlocksSubmit(input.form!, input);
    expect(saveAlias).not.toHaveBeenCalled();
    await submit(view.container);
    expect(saveAlias).toHaveBeenCalledWith("r1", expect.objectContaining({ name: "小禾", line_index: 1 }));
  } finally { await view.unmount(); }
});

test("a long conversation uses the Mac's Chinese expand wording", async () => {
  const turn = detail().turns[0]!;
  reply = detail({ turns: Array.from({ length: 81 }, () => turn) });
  const view = await render(<RecordLiveAccess.Provider value={access}><RecordInspector id="r1" lang="zh" deleted={() => {}} /></RecordLiveAccess.Provider>);
  try {
    const more = view.container.querySelector(".conversation-more");
    expect(more?.textContent).toBe("展开全部 81 段");
    await click(more);
    expect(more?.textContent).toBe("收起");
    expect(view.container.querySelectorAll(".turn")).toHaveLength(81);
  } finally { await view.unmount(); }
});
