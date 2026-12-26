import { act } from "react";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { formatDateTime } from "../dates";
import type { AuditRead, Pending, SecurityEvent, StatusSnapshot } from "../backendTypes";
import type { Panel, Subpage } from "../settings/pages";
import type { ServiceStatus } from "../settingsTypes";
import { byText, click, installDom, removeDom, render, settle } from "../testing";

const fresh = () => ({
  distill: { last_ok_at: null, config_error: null } as ServiceStatus["distill"],
  provider: "claude-cli", records: 10, reads: 0,
  update: null as { version: string } | null,
  tools: [{ id: "claude-code", installed: true, connected: true }, { id: "codex", installed: false, connected: false }],
  organizeFailure: new Error("fixture failure"), ackFailure: undefined as number | undefined,
  pending: [] as Pending[], events: [] as SecurityEvent[], audit: [] as AuditRead[],
  backup: null as object | null, calls: [] as string[],
});
let state = fresh();

class RequestError extends Error { constructor(readonly status: number) { super("x"); } }
mock.module("../api", () => ({
  native: false,
  RequestError,
  api: {
    organizeNow: async () => { throw state.organizeFailure; },
    backendStatus: async () => ({ distill: state.distill, records: { total: state.records }, agent_reads_today: state.reads }),
    models: async () => ({ tiers: { minute: { provider: state.provider, model: "fixture" } } }),
    agents: async () => state.tools,
    pending: async () => state.pending,
    securityEvents: async () => state.events,
    ackSecurityEvent: async (id: string) => {
      state.calls.push("ack:" + id);
      if (state.ackFailure) throw new RequestError(state.ackFailure);
    },
    agentReads: async () => state.audit,
    updateNotice: async () => state.update,
    incrementalBackupStatus: async () => state.backup,
    pickBackupDestination: async () => "D:\\Example",
    saveIncrementalBackup: async (folder: string) => { state.calls.push("backup:" + folder); },
    resolve: async (id: string, action: string) => { state.calls.push(`${id}:${action}`); },
    testModel: async () => ({ ok: true }),
    logs: async () => { state.calls.push("logs"); },
    prepareBackendAgain: async () => { state.calls.push("prepare"); },
    openMicrophoneSettings: async () => { state.calls.push("microphone"); },
  },
}));
const { OrganizeButton, useOrganize } = await import("./organize");
const { useTimelineNotices } = await import("./TimelineNotice");
const { SetupChecklist } = await import("./SetupChecklist");

const opened: [Panel, Subpage?][] = [];
function Page({ snapshot }: { snapshot?: StatusSnapshot }) {
  const { first, notices } = useTimelineNotices({ snapshot, statusError: false, projects: [{ id: "atlas", name: "Atlas" }], lang: "en", isToday: true, canManage: true,
    openSettings: (panel, page) => opened.push([panel, page]), onProjectChange: () => {} });
  return <><div id="first">{first}</div>{notices}</>;
}
async function show(snapshot: object = {}) {
  const view = await render(<Page snapshot={{ hub: { state: "running" }, settings: { audio: true }, ...snapshot } as never} />);
  await settle();
  return { ...view, text: () => view.container.textContent ?? "", checklist: () => byText(view.container, "button", "Setup checklist") };
}

let browserObserver: typeof IntersectionObserver;
beforeAll(() => {
  installDom();
  browserObserver = globalThis.IntersectionObserver;
  Reflect.deleteProperty(globalThis, "IntersectionObserver");
});
afterAll(async () => {
  globalThis.IntersectionObserver = browserObserver;
  await removeDom();
});

function controlViewport() {
  const original = globalThis.IntersectionObserver;
  const reports = new Map<Element, IntersectionObserverCallback>();
  globalThis.IntersectionObserver = class {
    constructor(private report: IntersectionObserverCallback) {}
    observe(element: Element) { reports.set(element, this.report); }
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  return {
    intersect: (element: Element, visible: boolean) => act(async () => {
      reports.get(element)!([{ target: element, isIntersecting: visible, intersectionRatio: visible ? 1 : 0 } as IntersectionObserverEntry],
        {} as IntersectionObserver);
    }),
    restore: () => { globalThis.IntersectionObserver = original; },
  };
}
beforeEach(() => { localStorage.clear(); opened.length = 0; state = fresh(); });

test("organize today can be tried again when it fails to start", async () => {
  function Organizer({ lang }: { lang: "zh" | "en" }) {
    const state = useOrganize({ lang, enabled: true, changed() {} });
    return <><OrganizeButton state={state} filtered={false} lang={lang} /><p role="alert">{state.notice?.text}</p></>;
  }
  for (const [lang, message] of [
    ["zh", "整理没能完成，请检查模型设置。"],
    ["en", "Summarizing failed. Check your model settings."],
  ] as const) {
    const view = await render(<Organizer lang={lang} />);
    try {
      const button = view.container.querySelector("button")!;
      await click(button);
      expect(view.container.querySelector("[role=alert]")?.textContent).toBe(message);
      expect(button.disabled).toBe(false);
      state.organizeFailure = new RequestError(409);
      await click(button);
      expect(view.container.querySelector("[role=alert]")?.textContent)
        .toBe(lang === "zh" ? "操作正在进行，请稍后再试。" : "An operation is in progress. Try again shortly.");
      state.organizeFailure = new Error("fixture failure");
    } finally { await view.unmount(); }
  }
});

test("only the first summary is missing: one quiet sentence, with a way to connect an AI tool meanwhile", async () => {
  let view = await show();
  expect(view.text()).toBe("You can search and read saved records while you wait for the first summary.");
  await view.unmount();
  state.tools = [{ id: "codex", installed: true, connected: false }];
  view = await show();
  await click(byText(view.container, "button", "Connect AI tools…"));
  expect(opened).toEqual([["ai", undefined]]);
  await view.unmount();
});

test("the checklist opens by itself and stays folded until something new comes up", async () => {
  state.distill.last_error = { at: new Date().toISOString(), tier: "minute", error: "quota", recovered: false };
  let view = await show();
  expect(view.text()).toContain("quota ran out");
  await click(view.checklist());
  expect(view.checklist()?.getAttribute("aria-expanded")).toBe("false");
  await view.unmount();

  view = await show();
  expect(view.checklist()?.getAttribute("aria-expanded")).toBe("false");
  await view.unmount();

  view = await show({ audio: { micIssue: "blocked" } });
  expect(view.checklist()?.getAttribute("aria-expanded")).toBe("true");
  await click(byText(view.container, "button", "Open Settings"));
  expect(state.calls).toEqual(["microphone"]);
  await view.unmount();
});

test("a backend that did not start says why and offers to prepare it again and the log", async () => {
  const view = await show({ hub: { state: "failed", message: "An existing database is missing its key. Restore your key backup." } });
  expect(view.text()).toContain("missing its key");
  await click(byText(view.container, "button", "Prepare again"));
  await click(byText(view.container, "button", "Open log folder"));
  expect(state.calls).toEqual(["prepare", "logs"]);
  await view.unmount();
});

test("a chosen command-line tool that is not installed asks for another model, only for this computer's own backend", async () => {
  state.provider = "codex-cli";
  const local = await show();
  expect(local.text()).toContain("Try adding a note on the timeline and searching for it.");
  await click(byText(local.container, "button", "Model settings…"));
  expect(opened).toEqual([["ai", { page: "models" }]]);
  await local.unmount();
  const remote = await show({ remote: { mode: "remote" } });
  expect(remote.text()).toBe("You can search and read saved records while you wait for the first summary.");
  await remote.unmount();
});

test("a question takes the place of setting up a model, and is answered in place", async () => {
  state.provider = "codex-cli";
  state.pending = [{ id: "question", kind: "project", payload: { project_id: "seeds", name: "Seeds", keys: { hosts: ["seeds.example"] } } }];
  const view = await show();
  expect(view.checklist()).toBeUndefined();
  await click(byText(view.container, "button", "1 item to confirm"));
  expect(view.text()).toContain("Is “Seeds” a project?");
  expect(view.text()).toContain("seeds.example");
  await click(byText(view.container, "button", "Confirm project"));
  expect(state.calls).toEqual(["question:confirm"]);
  expect(view.text()).not.toContain("to confirm");
  await view.unmount();
});

test("a change made by another device stays until it is acknowledged", async () => {
  state.events = [
    { id: "event", at: new Date().toISOString(), action: "pair.complete" },
    { id: "next", at: "2026-01-02T00:00:00Z", action: "key.set" },
  ];
  const view = await show();
  expect(view.text()).toContain("A new managing device connected");
  expect(view.container.querySelector(".notice small")?.textContent).toBe(formatDateTime(state.events[0].at, "en"));
  expect(view.text()).not.toContain("changed an AI model key");
  await click(byText(view.container, "button", "View devices"));
  await click(byText(view.container, "button", "Got it"));
  expect(opened).toEqual([["devices", undefined]]);
  expect(state.calls).toEqual(["ack:event"]);
  expect(view.text()).not.toContain("managing device");
  expect(view.text()).toContain("Another device changed an AI model key");
  await click(byText(view.container, "button", "Got it"));
  expect(state.calls).toEqual(["ack:event", "ack:next"]);
  expect(view.text()).not.toContain("changed an AI model key");
  await view.unmount();
});

test("many records without a copy: start one, or put it off", async () => {
  state.records = 92_840;
  let view = await show();
  expect(view.text()).toContain("92,840 records aren’t backed up yet");
  await click(byText(view.container, "button", "Back up"));
  expect(state.calls).toEqual(["backup:D:\\Example"]);
  expect(opened).toEqual([["general", { page: "backup", id: "started" }]]);
  await click(byText(view.container, "button", "Not now"));
  expect(view.text()).not.toContain("backed up");
  await view.unmount();
  view = await show();
  expect(view.text()).not.toContain("backed up");
  await view.unmount();

  localStorage.clear();
  state.backup = { path: "D:\\Example" };
  view = await show();
  expect(view.text()).not.toContain("backed up");
  await view.unmount();
});

test("the first lookup by an AI tool is told once the line is free", async () => {
  state.reads = 1;
  state.audit = [{ id: "read", at: new Date().toISOString(), tool: "codex", kind: "search", args: { q: "seed labels" }, result_ids: ["a", "b"], ok: 1 }];
  let view = await show();
  expect(view.container.querySelector("#first")?.textContent).toBe("");
  await view.unmount();

  state.distill = { last_ok_at: new Date().toISOString(), config_error: null } as ServiceStatus["distill"];
  view = await show();
  expect(view.container.querySelector("#first")?.textContent).toContain("Codex looked up your records for the first time");
  expect(view.container.querySelector("#first")?.textContent).toContain("It searched “seed labels” and found 2 results.");
  await click(byText(view.container, "button", "View the request"));
  expect(opened).toEqual([["privacy", { page: "audit" }]]);
  await view.unmount();
  view = await show();
  expect(view.container.querySelector("#first")?.textContent).toBe("");
  await view.unmount();
});

test("a first lookup and an editing hint count only after they enter a visible viewport", async () => {
  const { act } = await import("react");
  const { EditHint } = await import("../ui/EditHint");
  const { intersect, restore } = controlViewport();
  const visibility = (state: string) => act(async () => {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });

  state.reads = 1;
  state.audit = [{ id: "read", at: new Date().toISOString(), tool: "codex", kind: "search", args: {}, result_ids: [], ok: 1 }];
  state.distill.last_ok_at = new Date().toISOString();
  const view = await show();
  const hint = await render(<EditHint hint="timeline" text="Edit the activity" />);
  const anchor = view.container.querySelector("[data-first-read-anchor]")!, line = hint.container.querySelector(".edit-hint")!;
  try {
    await visibility("visible");
    await intersect(anchor, false);
    expect(view.container.querySelector(".first-read")).toBeNull();
    await intersect(line, false);
    expect(localStorage.getItem("tacit.firstAgentRead")).toBeNull();
    expect(localStorage.getItem("tacit.hint.timeline")).toBeNull();
    await intersect(anchor, true);
    await intersect(view.container.querySelector(".first-read")!, true);
    await visibility("hidden");
    await intersect(line, true);
    await settle(3050);
    expect(localStorage.getItem("tacit.firstAgentRead")).toBeNull();
    expect(localStorage.getItem("tacit.hint.timeline")).toBeNull();

    await visibility("visible");
    expect(localStorage.getItem("tacit.hint.timeline")).toBe("1");
    await intersect(view.container.querySelector(".first-read")!, true);
    await settle(3050);
    expect(localStorage.getItem("tacit.firstAgentRead")).toBe("1");
  } finally {
    await hint.unmount();
    await view.unmount();
    restore();
    Reflect.deleteProperty(document, "visibilityState");
  }
}, 10_000);

test("a broken background service can still offer an app update", async () => {
  state.update = { version: "8.7.6" };
  const view = await show({ hub: { state: "failed", message: "Example startup failure" } });
  try { expect(view.text()).toContain("Update available for Tacit 8.7.6"); }
  finally { await view.unmount(); }
});

test("setup finishes in a hidden window, then gets the line before the first AI read on return", async () => {
  state.reads = 1;
  state.audit = [{ id: "read", at: new Date().toISOString(), tool: "mcp", kind: "get", args: {}, result_ids: [], ok: 1 }];
  const status = (hub: StatusSnapshot["hub"]) => ({ hub, settings: { audio: true } } as StatusSnapshot);
  const view = await show({ hub: { state: "starting" } });
  const visibility = (state: string) => act(async () => {
    Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  try {
    await visibility("hidden");
    state.distill.last_ok_at = new Date().toISOString();
    await act(async () => view.rerender(<Page snapshot={status({ state: "running" })} />));
    await settle();
    expect(view.text()).not.toContain("All set");
    expect(view.container.querySelector(".first-read")).toBeNull();
    await visibility("visible");
    expect(view.text()).toContain("All set");
    expect(view.container.querySelector(".first-read")).toBeNull();
    await settle(2550);
    expect(view.text()).toContain("Other AI tool looked up your records for the first time");
  } finally {
    await view.unmount();
    Reflect.deleteProperty(document, "visibilityState");
  }
}, 5000);

test("an acknowledgement shows its backend error and an expired event still advances the queue", async () => {
  state.events = [
    { id: "event", at: new Date().toISOString(), action: "pair.complete" },
    { id: "next", at: new Date().toISOString(), action: "key.set" },
  ];
  const view = await show();
  try {
    const acknowledge = () => click(byText(view.container, "button", "Got it"));
    state.ackFailure = 409;
    await acknowledge();
    expect(view.container.querySelector(".notice-problem")?.textContent).toBe("An operation is in progress. Try again shortly.");
    expect(view.text()).toContain("A new managing device connected");
    state.ackFailure = 404;
    await acknowledge();
    expect(view.container.querySelector(".notice-problem")).toBeNull();
    expect(view.text()).toContain("changed an AI model key");
  } finally { await view.unmount(); }
});

test("leaving before the first-read anchor is visible does not use up the notice", async () => {
  const { intersect, restore } = controlViewport();
  state.reads = 1;
  state.distill.last_ok_at = new Date().toISOString();
  state.audit = [{ id: "fixture", at: new Date().toISOString(), tool: "mcp", kind: "get", args: {}, result_ids: [], ok: 1 }];
  try {
    const view = await show();
    const anchor = view.container.querySelector("[data-first-read-anchor]")!;
    await intersect(anchor, false);
    expect(view.container.querySelector(".first-read")).toBeNull();
    await view.unmount();
    expect(localStorage.getItem("tacit.firstAgentRead")).toBeNull();
    const reopened = await show();
    try {
      await intersect(reopened.container.querySelector("[data-first-read-anchor]")!, true);
      expect(reopened.container.querySelector(".first-read")).not.toBeNull();
    } finally { await reopened.unmount(); }
  } finally { restore(); }
});

test("an expanded checklist checks off the last step before celebrating, and stops when scrolled away", async () => {
  const { intersect, restore } = controlViewport();
  const health = { last_ok_at: new Date().toISOString(), config_error: null };
  const checklist = (blocked: boolean) => <SetupChecklist slot={blocked ? "needs_you" : "none"}
    backend={{ state: "ready" }} microphone={blocked ? "blocked" : "ok"} health={health} modelMissing={false}
    offersTools={false} lang="en" openSettings={() => {}} />;
  const view = await render(checklist(true));
  const anchor = () => view.container.querySelector("[data-setup-anchor]")!;
  try {
    await intersect(anchor(), true);
    await act(async () => { view.rerender(checklist(false)); });
    expect(view.container.querySelector('.setup-step[data-done="true"]')?.textContent).toBe("Microphone");
    expect(view.container.textContent).not.toContain("All set");
    await settle(580);
    expect(view.container.textContent).toContain("All set");
    await intersect(anchor(), false);
    expect(view.container.textContent).not.toContain("All set");
    await intersect(anchor(), true);
    expect(view.container.textContent).not.toContain("All set");

    await act(async () => { view.rerender(checklist(true)); });
    await intersect(anchor(), false);
    await act(async () => { view.rerender(checklist(false)); });
    expect(view.container.querySelector(".setup-steps")).toBeNull();
    expect(view.container.textContent).not.toContain("All set");
  } finally { await view.unmount(); restore(); }
});

test("an expanded checklist credits system permissions already granted", async () => {
  const view = await show({ hub: { state: "starting" } });
  try { expect(byText(view.container, '.setup-step[data-done="true"]', "Grant system permissions")).toBeDefined(); }
  finally { await view.unmount(); }
});
