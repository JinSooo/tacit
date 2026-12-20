import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { byText, click, installDom, removeDom, render, settle } from "../testing";

let models: unknown[];
let auditTool = "";
let auditPaging = false;
let auditAttempts: (string | undefined)[] = [];
const today = new Date().toISOString();

function reply(path: string, query?: Record<string, string>) {
  if (path === "/v1/runtime/models") {
    if (query?.cursor === "older") return {
        calls: [{ id: "earlier", at: "2026-01-01T09:00:00Z", task: "day_brief", model: "example-old-model", application_state: "applied" }], next_cursor: null,
      };
    return { calls: models, next_cursor: "older" };
    }
  if (path === "/v1/runtime/calls/first") return { content_state: "available", kind: "model", request: { sample: "fixture request" } };
  if (path === "/v1/audit") {
      auditTool = query?.tool ?? "";
      if (auditPaging) {
        auditAttempts.push(query?.cursor);
        if (auditAttempts.length === 1) return;
        if (auditAttempts.length === 3) throw "timed_out";
        if (query?.cursor) {
          return { reads: [{ id: "older", at: today, tool: "codex", kind: "tasks", args: {}, result_ids: [], ok: true }], next_cursor: null };
        }
      }
      const reads = [{
        id: "lookup", at: today, tool: "mcp", kind: "search", args: { q: "sample seeds", q_length: 12 }, result_ids: ["deleted", "present"], ok: true, bytes: 144,
      }, {
        id: "change", at: today, tool: "claude-code", kind: "task_status", args: { after: "done" }, result_ids: ["task"], ok: 0, bytes: 0,
      }, ...["cli", "ask"].flatMap(tool => [1, 2].map(n => ({
        id: `${tool}-${n}`, at: today, tool, kind: "context", args: {}, result_ids: ["present"], ok: true, bytes: 12,
      })))];
      return { reads: reads.filter(read => !auditTool || auditTool === read.tool), next_cursor: auditPaging ? "next" : null };
    }
  if (path === "/v1/runtime/background") return { events: query?.source === "distill"
      ? [{ at: today, step: "assign", failed: 2 }] : [{ at: today, code: "started" }] };
  if (path === "/v1/threads/task") return { title: "Fictional task" };
  if (path === "/v1/records/present") return { title: "Fictional seed inventory" };
}
mock.module("../mock", () => ({
  mockCommand: (name: string, args: { path: string; query?: Record<string, string> }) => {
    if (name !== "hub_request") throw new Error(name);
    const body = reply(args.path, args.query);
    return { status: body ? 200 : 404, body };
  },
}));
const { SettingsStage } = await import("./testing");

beforeAll(installDom);
afterAll(removeDom);

test("an expanded model call stays open and in place across refresh, then older calls load on demand", async () => {
  const first = { id: "first", at: today, task: "day", model: "example-first-model", error: "timeout", ms: 2130 };
  models = [first, { id: "second", at: today, task: "connection_test", model: "example-second-model", application_state: "applied" }];
  const view = await render(<SettingsStage panel="advanced" page={{ page: "runLog" }} />);
  try {
    const entry = byText(view.container, ".settings-log-summary", "Daily timeline");
    expect(byText(view.container, ".settings-log-summary", "Test connection")?.querySelector(".visually-hidden")?.textContent).toContain("Applied");
    expect(entry?.textContent).toContain("Failed");
    await click(entry);
    expect(view.container.textContent).toContain("fixture request");
    models = [{ id: "new", at: today, task: "ask", model: "example-new-model" }, ...models];
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(view.container.querySelector(".settings-log-summary")).toBe(entry!);
    expect(entry?.getAttribute("aria-expanded")).toBe("true");
    expect(view.container.textContent).not.toContain("example-new-model");
    expect(view.container.textContent).toContain("fixture request");
    await click(entry);
    expect(view.container.querySelector(".settings-log-summary")?.textContent).toContain("example-new-model");
    await click(byText(view.container, "button", "Load more"));
    expect(view.container.textContent).toContain("example-old-model");
    expect(view.container.querySelectorAll(".settings-page h2").length).toBeGreaterThan(1);
  } finally { await view.unmount(); }
});

test("AI audit links to existing items, explains removed items and filters by tool", async () => {
  const opening = mock(async () => {});
  const view = await render(<SettingsStage panel="privacy" page={{ page: "audit" }} openAuditTarget={opening} />);
  try {
    const search = byText(view.container, ".settings-log-summary", "Search records");
    expect(search?.textContent).toContain("Searched for 12 characters");
    expect(search?.textContent).toContain("Read 2 items");
    expect(search?.querySelector(".audit-tool")?.getAttribute("title")).toBe("Other AI tool");
    expect(search?.querySelector(".audit-tool [data-glyph]")?.getAttribute("data-glyph")).toBe("circle-dashed");
    expect(view.container.querySelector('.audit-tool[title="Ask"] [data-glyph]')?.getAttribute("data-glyph")).toBe("magnifying-glass");
    expect(view.container.querySelector('.audit-tool[title="Claude Code"] [data-glyph]')?.getAttribute("data-glyph")).toBe("asterisk");
    expect(search?.querySelector('[title="Number of projects, tasks, facts or records read"]')?.textContent).toBe("Read 2 items");
    expect(byText(view.container, ".settings-log-summary", "Finish a task")?.textContent).toContain("Failed");
    await click(search);
    expect(view.container.textContent).toContain("This item was deleted");
    const record = byText(view.container, "button", "Fictional seed inventory");
    expect(record?.querySelector('[title="Record"]')).toBeTruthy();
    await click(record);
    expect(opening).toHaveBeenCalledWith("record", "present");
    const filter = view.container.querySelector<HTMLSelectElement>('select[aria-label="Tool"]')!;
    expect(Array.from(filter.options, item => item.textContent)).toEqual(["All", "Ask", "Claude Code", "Command line", "Other AI tool"]);
    const repeated = view.container.querySelector('[title="2 consecutive identical reads. Expand to view each one."]');
    expect(repeated?.textContent).toBe("Repeated 2 times");
    await click(repeated?.closest("button") ?? undefined);
    expect(view.container.querySelector('[title="Number of projects and tasks returned"]')).toBeTruthy();
    const expandedRead = view.container.querySelector('[title="Number of projects and tasks returned"]')?.closest("button");
    await click(expandedRead ?? undefined);
    expect(byText(view.container, "button.link", "Show saved content")).toBeDefined();
    await act(async () => { filter.value = "claude-code"; filter.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle();
    expect(auditTool).toBe("claude-code");
    expect(byText(view.container, ".settings-log-summary", "Search records")).toBeUndefined();
    expect(byText(view.container, ".settings-log-summary", "Finish a task")).toBeDefined();
  } finally { await view.unmount(); }
});

test("the background tab groups events and shows the selected source and failure on the row", async () => {
  models = [];
  const view = await render(<SettingsStage panel="advanced" page={{ page: "runLog" }} />);
  try {
    await click(byText(view.container, "button", "Background activity"));
    expect(view.container.textContent).toContain("Activity capture started");
    const source = view.container.querySelector<HTMLSelectElement>('select[aria-label="Source"]')!;
    await act(async () => { source.value = "distill"; source.dispatchEvent(new Event("change", { bubbles: true })); });
    const row = byText(view.container, ".settings-log-summary", "Group activities");
    expect(row?.textContent).toContain("Some steps didn't complete");
    await click(row);
    expect(view.container.querySelector(".settings-log-detail pre")?.textContent).toContain('"failed": 2');
  } finally { await view.unmount(); }
});

test("AI reads can retry the first page and fetch older entries when the footer comes into view", async () => {
  let intersect: (() => void) | undefined;
  const original = globalThis.IntersectionObserver;
  class Intersection {
    constructor(callback: IntersectionObserverCallback) {
      intersect = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe() {}
    disconnect() {}
  }
  globalThis.IntersectionObserver = Intersection as unknown as typeof IntersectionObserver;
  auditPaging = true;
  auditAttempts = [];
  const view = await render(<SettingsStage panel="privacy" page={{ page: "audit" }} />);
  try {
    expect(auditAttempts).toEqual([undefined]);
    expect(view.container.textContent).toContain("This feature is unavailable in this version of the background service.");
    await click(byText(view.container, "button", "Retry"));
    expect(auditAttempts).toEqual([undefined, undefined]);
    expect(view.container.textContent).toContain("Search records");
    await act(async () => intersect!());
    expect(auditAttempts).toEqual([undefined, undefined, "next"]);
    expect(view.container.textContent).toContain("The background service didn't respond");
    expect(view.container.textContent).toContain("Search records");
    await click(byText(view.container, "button", "Retry"));
    expect(auditAttempts).toEqual([undefined, undefined, "next", "next"]);
    expect(view.container.textContent).toContain("View unfinished tasks");
    expect(view.container.textContent).toContain("Search records");
  } finally {
    await view.unmount();
    auditPaging = false;
    globalThis.IntersectionObserver = original;
  }
});

test("log timestamps follow English regional time and use 24-hour time in Chinese", async () => {
  const { LogRow } = await import("../report/LogRows");
  const language = Object.getOwnPropertyDescriptor(navigator, "language");
  const at = new Date(2026, 0, 2, 16, 25).toISOString();
  const entry = (lang: "en" | "zh") => <LogRow title="Example" at={at} lang={lang} open={false} toggle={() => {}} />;
  Object.defineProperty(navigator, "language", { value: "en-GB", configurable: true });
  const view = await render(entry("en"));
  try {
    expect(view.container.querySelector("time")?.textContent).toBe("16:25");
    Object.defineProperty(navigator, "language", { value: "en-US", configurable: true });
    await act(async () => view.rerender(entry("zh")));
    expect(view.container.querySelector("time")?.textContent).toBe("16:25");
  } finally {
    await view.unmount();
    if (language) Object.defineProperty(navigator, "language", language);
    else Reflect.deleteProperty(navigator, "language");
  }
});
