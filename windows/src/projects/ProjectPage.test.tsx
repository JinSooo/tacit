import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import type { ProjectEvidence, TaskSummary, TimelinePage } from "../backendTypes";
import { byText, click, deferred, installDom, pickFromMenu, removeDom, render, settle } from "../testing";
import { act, useState, type ReactNode } from "react";

const item = (id: string, title: string, start: string) => ({
  id, title, t_start: start, t_end: start, active_seconds: 60, sources: ["codex.session"], record_ids: ["r-" + id],
});
const newest: TimelinePage = { days: [{ date: "2026-01-12", items: [item("a", "Plant swap sign-up", "2026-01-12T09:00:00")] }], next_cursor: "older" };

const calls = { timeline: [] as (string | null | undefined)[], deleted: 0 };
let responses: { first: () => Promise<TimelinePage>; older: () => Promise<TimelinePage> };
let story: TimelinePage | undefined;
let context: () => Promise<TaskSummary[]>;
let status: (id: string, value: string) => Promise<void>;
let evidence: () => Promise<ProjectEvidence[]>;

mock.module("../api", () => ({
  native: false,
  RequestError: class extends Error { constructor(readonly status: number) { super("x"); } },
  api: {
    projectContext: () => context(),
    setTaskStatus: (id: string, value: string) => status(id, value),
    projectEvidence: () => evidence(),
    timeline: (filter: object, before?: string | null) => {
      if ("thread_id" in filter && story) return Promise.resolve(story);
      calls.timeline.push(before);
      return before ? responses.older() : responses.first();
    },
    record: async (id: string) => ({ id, title: "r", body: "", source: "codex.session", t_start: "2026-01-12T09:00:00", t_end: "2026-01-12T09:01:00" }),
    deleteSegment: async () => { calls.deleted += 1; },
    icon: async () => null,
  },
}));
const { ProjectPage } = await import("./ProjectPage");
const { SegmentActionsProvider } = await import("../timeline/SegmentActions");
const { ReaderState } = await import("../ReaderState");

/** As in the app: every change to a segment makes all open pages read again. */
function Reader({ children }: { children: ReactNode }) {
  const [version, setVersion] = useState(0);
  return <ReaderState version={String(version)}><SegmentActionsProvider generation={0} allowed lang="en" changed={() => setVersion(value => value + 1)}>
    {children}</SegmentActionsProvider></ReaderState>;
}

const project = { id: "p1", name: "Seed Library", brief: "The seed swap opens Friday." };
const page = (openEvidence = (_project: string, _record: string) => {}, evidenceReady = true) =>
  <Reader><ProjectPage project={project as never} lang="en" collapsed={false} openTask={() => {}} openRecord={() => {}}
    openTaskDetail={() => {}} openEvidence={openEvidence} evidenceReady={evidenceReady} /></Reader>;
const mount = () => render(page());

async function deleteFirstActivity(container: HTMLElement) {
  await click(container.querySelector(".activity-button"));
  await settle();
  await click(container.querySelector(".delete-activity"));
  await click(document.querySelector("dialog button[type=submit]"));
  await settle();
}

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  calls.timeline = [];
  calls.deleted = 0;
  story = undefined;
  context = async () => [];
  status = async () => {};
  evidence = async () => [];
});

test("newer originals stay beside the old summary and open the intended scoped reader", async () => {
  responses = { first: async () => newest, older: async () => newest };
  evidence = async () => [{ id: "meeting", source: "mac.audio", t_start: "2026-01-12T10:00:00" }];
  const opened: string[][] = [];
  const { container, unmount } = await render(page((...entry) => opened.push(entry)));
  const section = () => byText(container, "h2", "Newer original records")?.parentElement;
  expect(container.textContent).toContain("The seed swap opens Friday.");
  expect(section()).toBeDefined();
  await click(section()?.querySelector("button"));
  expect(opened).toEqual([["p1", "meeting"]]);

  await act(async () => {
    context = async () => [];
  status = async () => {};
  evidence = async () => [];
    window.dispatchEvent(new window.Event("focus"));
  });
  expect(section()).toBeUndefined();
  await unmount();
});

test("a failed refresh withdraws the project evidence link even with a previously loaded result", async () => {
  responses = { first: async () => newest, older: async () => newest };
  evidence = async () => [{ id: "meeting", source: "mac.audio", t_start: "2026-01-12T10:00:00" }];
  const { container, unmount } = await mount();
  expect(container.textContent).toContain("Newer original records");
  await act(async () => {
    evidence = async () => { throw new Error("offline"); };
    window.dispatchEvent(new window.Event("focus"));
  });
  expect(container.textContent).not.toContain("Newer original records");
  expect(container.textContent).toContain("The seed swap opens Friday.");
  await unmount();
});

test("a slow 'load earlier' response never writes the pre-delete list back", async () => {
  const late = deferred<TimelinePage>();
  let deletedYet = false;
  responses = {
    first: async () => deletedYet ? { days: [], next_cursor: null } : newest,
    older: () => late.promise,
  };
  const { container, unmount } = await mount();
  await settle();
  await click(byText(container, "button", "Load earlier days"));
  deletedYet = true;
  await deleteFirstActivity(container);
  expect(calls.deleted).toBe(1);
  late.resolve({ days: [{ date: "2026-01-05", items: [item("b", "Older seed list", "2026-01-05T09:00:00")] }], next_cursor: null });
  await settle();
  expect(container.textContent).not.toContain("Plant swap sign-up");
  expect(container.textContent).not.toContain("Older seed list");
  await unmount();
});

test("after a delete, a failed re-read does not keep the removed summary", async () => {
  let deletedYet = false;
  responses = {
    first: async () => {
      if (deletedYet) throw new Error("offline");
      return { days: newest.days, next_cursor: null };
    },
    older: async () => ({ days: [], next_cursor: null }),
  };
  const { container, unmount } = await mount();
  await settle();
  deletedYet = true;
  await deleteFirstActivity(container);
  expect(container.textContent).not.toContain("Plant swap sign-up");
  await unmount();
});

test("a segment listed in an opened task's story is not repeated under recent progress", async () => {
  const shared = item("a", "Plant swap sign-up", "2026-01-12T09:00:00");
  const other = item("c", "Label the seed jars", "2026-01-12T11:00:00");
  const storyDay = [{ date: "2026-01-12", items: [shared] }];
  const progress = { days: [{ date: "2026-01-12", items: [other, shared] }], next_cursor: null };
  responses = { first: async () => progress, older: async () => ({ days: [], next_cursor: null }) };
  responses.first = async () => ({ ...progress, next_cursor: "older" });
  responses.older = async () => ({ days: [{ date: "2026-01-10", items: [item("b", "Printed packets", "2026-01-10T09:00:00")] }], next_cursor: null });
  story = { days: [...storyDay, ...(await responses.older()).days], next_cursor: null };
  context = async () => [{ id: "t1", title: "Spring swap", brief: "Plan it", open: [] }];
  const { container, unmount } = await mount();
  await settle();
  const count = () => container.textContent!.split("Plant swap sign-up").length - 1;
  expect(count()).toBe(1);
  await click(container.querySelector(".project-task-button"));
  await settle();
  expect(count()).toBe(1);
  expect(container.textContent).toContain("Label the seed jars");
  await click(byText(container, "button", "Load earlier days"));
  expect(container.textContent!.split("Printed packets").length - 1).toBe(1);
  await click(container.querySelector(".project-task-button"));
  await settle();
  expect(count()).toBe(1);
  await unmount();
});

test("the completed task stays in place for undo while the backend stops returning it", async () => {
  const task = { id: "jar-task", title: "Label the jars", needs_regen: 1 } as const;
  let active = true;
  const calls: string[][] = [];
  context = async () => active ? [task] : [];
  status = async (id, value) => { calls.push([id, value]); active = value === "active"; };
  responses = { first: async () => newest, older: async () => newest };
  const { container, unmount } = await mount();
  try {
    expect(container.textContent).toContain("Recent activity is not yet summarized");
    await pickFromMenu(container.querySelector(".project-task-button"), "Done");
    expect(container.querySelector(".project-task-closed")?.textContent).toContain("Label the jars");
    await click(byText(container, "button", "Undo"));
    expect(calls).toEqual([["jar-task", "done"], ["jar-task", "active"]]);
    expect(container.querySelector(".project-task-button")?.textContent).toContain("Label the jars");
    expect(byText(container, "button", "Undo")).toBeUndefined();
  } finally { await unmount(); }
});

test("a failed close restores the task with an error in the same row", async () => {
  const reply = deferred<void>();
  context = async () => [{ id: "task", title: "Label the jars" }];
  status = () => reply.promise;
  responses = { first: async () => newest, older: async () => newest };
  const { container, unmount } = await mount();
  try {
    await pickFromMenu(container.querySelector(".project-task-button"), "Abandon");
    expect(container.querySelector(".project-task-closed")?.textContent).toContain("Abandoned");
    await act(async () => reply.reject(new Error("offline")));
    expect(container.querySelector(".project-task-button")?.textContent).toContain("Label the jars");
    expect(container.querySelector(".project-task [role=alert]")).not.toBeNull();
  } finally { await unmount(); }
});

test("an empty project has one sentence instead of two empty sections", async () => {
  responses = { first: async () => ({ days: [], next_cursor: null }), older: async () => newest };
  const { container, unmount } = await mount();
  try {
    expect(container.querySelector(".empty-page")?.textContent).toBe("Nothing has happened in this project lately.");
    expect(container.querySelectorAll("h2")).toHaveLength(0);
  } finally { await unmount(); }
});
