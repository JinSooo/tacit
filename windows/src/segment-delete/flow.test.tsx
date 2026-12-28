import { act, useContext } from "react";
import { expect, mock, test } from "bun:test";
import fixture from "../../../schema/fixtures/segment-delete.json";
import { byText, click, deferred, render, settle } from "../testing";
import type { DayView } from "../backendTypes";
import { originalRows } from "../record/transcript";
import type { CutCommit, CutPreviewReply, CutRequest, CutStatusReply } from "./model";

class RequestError extends Error {
  constructor(readonly status: number, readonly reason?: string, readonly serviceCode?: string) { super("Fixture response"); }
}

const start = new Date(Number(fixture.epochUs) / 1000).toISOString();
const date = start.slice(0, 10);
const item = { id: "s1", t_start: start, t_end: start, title: "", active_seconds: 0, sources: [], record_ids: fixture.scene.segment.recordIds };
const diary = { date, drafts: [item], detail: null };
const preview = mock(async (_generation: number, request: CutRequest): Promise<CutPreviewReply> => signed(request));
const status = mock(async (_generation: number, op: string): Promise<CutStatusReply> => ({ op, state: "preview", ready: true }));
const commit = mock(async (_generation: number, body: CutCommit): Promise<CutStatusReply> => ({ op: body.request.op, state: "committed" }));
const cancel = mock(async (_generation: number, op: string) => ({ op, state: "cancelled" }));
mock.module("../api", () => ({
  native: false, RequestError,
  api: {
    timelineLocation: async () => ({ date, segment_id: null }),
    day: async () => diary,
    previewSegmentCut: preview, segmentCutStatus: status, commitSegmentCut: commit, cancelSegmentCut: cancel,
  },
}));

const { CutAccess, SegmentCutProvider } = await import("./SegmentCutSheet");
const { cutFailure, cutInterval, resolveCutScope, selectionPoints } = await import("./model");
const { holdCutOwner, withdrawCutOwners } = await import("./withdrawal");
const { useResource } = await import("../useResource");

const records = fixture.scene.roots.map(root => ({
  id: root.id, revision_id: root.revision, t_start: start, t_end: null, segment_cut: true,
  body: fixture.scene.lines.filter(line => line.root === root.id).map((line, index) =>
    (root.id === "a" && index === 1 ? "对方：" : "我：") + line.text).join("\n"),
}));
const rows = originalRows(records);
const points = selectionPoints(rows.filter(row => row.record.id === "m" && row.source.line_index === 1))!;
const confirmed = (view: Awaited<ReturnType<typeof open>>) => byText(view.container, ".button.attention", "Permanently delete") as HTMLButtonElement;

function signed(request: CutRequest, ready = true): CutPreviewReply {
  const scene = fixture.scene;
  return {
    op: request.op, state: "preview", planMac: "fixture-signature", ready,
    cut: scene.expected.cut as [number, number],
    copies: [{ target: "tablet", role: "viewer" }, { target: "archive", role: "backup" }, { target: "phone", role: "unverified" }],
    devices: { "mac-abcdefgh": "Studio", "android-abcdefgh": "Field recorder", tablet: "Tablet", archive: "Archive", phone: "Phone" },
    targets: scene.roots.slice(0, 2).map(root => ({
      root: root.id, owner: root.device, revision: root.revision, audio: root.id === "a" ? "expired" : "mapped",
      removed: scene.lines.filter(line => line.root === root.id && scene.expected.removedLines.includes(line.id))
        .map(line => ({ line: line.line, span: line.span as [number, number] })),
    })),
  };
}

async function open(dismissed = mock((_roots: string[]) => {}), refresh = mock(() => {})) {
  function Launch() {
    const access = useContext(CutAccess);
    return <button onClick={() => access?.open?.(rows, points, dismissed)}>Open</button>;
  }
  const view = await render(<SegmentCutProvider allowed generation={7} lang="en" refresh={refresh}><Launch /></SegmentCutProvider>);
  await click(byText(view.container, "button", "Open"));
  return view;
}

test("cancelling the preview returns to the keyboard-selectable transcript without opening a second plan", async () => {
  function Transcript() {
    const open = useContext(CutAccess)?.open;
    return <div tabIndex={open ? 0 : undefined} onKeyDown={() => open?.(rows, points, () => {})}>Transcript</div>;
  }
  const view = await render(<SegmentCutProvider allowed generation={7} lang="en" refresh={() => {}}><Transcript /></SegmentCutProvider>);
  try {
    const transcript = view.container.querySelector("div")!;
    const select = () => act(async () => {
      transcript.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }));
    });
    const before = preview.mock.calls.length;
    transcript.focus();
    await select();
    const sheet = view.container.querySelector("dialog")!;
    expect(sheet.open).toBe(true);
    // WebView2 drops focus as soon as a div loses its tab stop, even before showModal().
    expect(transcript.tabIndex).toBe(0);
    await select();
    expect(preview.mock.calls.length - before).toBe(1);
    await act(async () => { sheet.dispatchEvent(new Event("cancel", { cancelable: true })); });
    expect(document.activeElement === transcript).toBe(true);
  } finally { await view.unmount(); }
});

test("scope uses the full canonical draft or formal segment, with an unambiguous fallback", () => {
  const fallback = { date, segment_id: null };
  const formal = { ...item, id: "formal" };
  const day: DayView = { ...diary, detail: { items: [formal] } };
  expect(resolveCutScope(fallback, diary, "m")).toEqual({ date, segment: "s1", start, members: ["m", "a", "n"] });
  expect(resolveCutScope({ date, segment_id: "formal" }, day, "m").segment).toBe("formal");
  expect(() => resolveCutScope(fallback, day, "m")).toThrow();
  expect(() => resolveCutScope({ date, segment_id: "missing" }, day, "m")).toThrow();
  expect(cutInterval([2450000, 3649999])).toBe("00:02.5 – 00:03.6");
});

test("the signed expansion shows its neighbors, waits for ready and checks a lost commit exactly once", async () => {
  const ready = deferred<CutStatusReply>();
  preview.mockImplementationOnce(async (_, request) => signed(request, false));
  status.mockImplementationOnce(() => ready.promise);
  commit.mockImplementationOnce(async () => { throw new RequestError(0); });
  status.mockImplementationOnce(async (_, op) => ({
    op, state: "committed", devices: { "mac-abcdefgh": "Studio computer", "android-abcdefgh": " ", tablet: "Tablet", archive: "Archive" },
    delivery: [
      { target: "mac-abcdefgh", role: "recorder", phase: "cleaned" },
      { target: "android-abcdefgh", role: "recorder", phase: "pending" },
      { target: "tablet", role: "viewer", phase: "blocked", error_code: "upgrade_required" },
      { target: "archive", role: "backup", phase: "blocked", error_code: "storage" },
    ],
  }));
  status.mockImplementationOnce(async (_, op) => ({
    op, state: "committed", devices: { "mac-abcdefgh": "Late reply", "android-abcdefgh": "Field recorder" },
    delivery: [
      { target: "mac-abcdefgh", role: "recorder", phase: "pending" },
      { target: "android-abcdefgh", role: "recorder", phase: "cleaned" },
    ],
  }));
  const dismissed = mock((_roots: string[]) => {}), refresh = mock(() => {});
  const before = commit.mock.calls.length;
  const view = await open(dismissed, refresh);
  try {
    const sheet = view.container.querySelector("dialog")!;
    expect(sheet.textContent).toContain("00:02.4 – 00:03.6");
    expect(sheet.textContent).toContain("Waiting to connect");
    expect(sheet.textContent).toContain("Overlapping");
    expect(sheet.textContent).toContain("Audio already removed");
    expect(sheet.textContent).toContain("Unverified · kept");
    expect(sheet.textContent).toContain("separate backups and copies on unpaired devices will remain");
    expect(sheet.querySelectorAll(".cut-line")).toHaveLength(6);
    expect([...sheet.querySelectorAll('.cut-line[data-removed="true"]')].map(row => row.children[1]?.textContent)).toEqual(
      fixture.scene.lines.filter(line => fixture.scene.expected.removedLines.includes(line.id)).map(line => line.text),
    );
    expect(confirmed(view).disabled).toBe(true);
    const op = preview.mock.calls.at(-1)![1].op;
    await act(async () => ready.resolve({ op, state: "preview", ready: true }));
    expect(confirmed(view).disabled).toBe(false);
    await click(confirmed(view));
    expect(commit.mock.calls.length - before).toBe(1);
    expect(commit.mock.calls.at(-1)).toEqual([7, { v: 1, request: preview.mock.calls.at(-1)![1], planMac: "fixture-signature", cut: [2400000, 3600000] }]);
    expect(status.mock.calls.at(-1)).toEqual([7, op]);
    expect(sheet.textContent).toContain("Removed from the backend");
    expect(sheet.textContent).toContain("Studio computerCleaned");
    expect(sheet.textContent).toContain("Another deviceWaiting to connect");
    expect(sheet.textContent).toContain("TabletNeeds update");
    expect(sheet.textContent).toContain("ArchiveCleanup failed");
    expect(sheet.textContent).toContain("PhoneUnverified");
    expect(sheet.textContent).not.toContain("薄荷蜜罐");
    expect(refresh).toHaveBeenCalledTimes(1);
    await settle(2100);
    expect(sheet.textContent).toContain("Field recorderCleaned");
    expect(sheet.textContent).toContain("Studio computerCleaned");
    expect(dismissed).not.toHaveBeenCalled();
    await click(byText(sheet, "button", "Close"));
    expect(dismissed).toHaveBeenCalledWith(["m", "a"]);
  } finally { await view.unmount(); }
});

test("a ready preview containing an unknown line still cannot delete and closing cancels it", async () => {
  preview.mockImplementationOnce(async (_, request) => {
    const reply = signed(request);
    reply.targets[1]!.removed.push({ line: 99, span: [1, 2] });
    return reply;
  });
  const view = await open();
  try {
    expect(confirmed(view).disabled).toBe(true);
    expect(view.container.querySelector("[role=status]")?.textContent).toBe("Unverified");
    await act(async () => view.container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(cancel.mock.calls.at(-1)).toEqual([7, preview.mock.calls.at(-1)![1].op]);
    expect(view.container.querySelector("dialog")).toBeNull();
  } finally { await view.unmount(); }
});

test("a changed plan asks for a fresh confirmation and a refusal explains its cause", async () => {
  commit.mockImplementationOnce(async () => { throw new RequestError(409, undefined, "changed"); });
  commit.mockImplementationOnce(async () => { throw new RequestError(429, undefined, "untrusted free-form reply"); });
  const view = await open();
  try {
    await click(confirmed(view));
    expect(view.container.querySelector("h2")?.textContent).toBe("The preview changed. Check it again.");
    const previous = commit.mock.calls.at(-1)?.[1].request.op;
    expect(preview.mock.calls.at(-1)?.[1].op).not.toBe(previous);
    await click(confirmed(view));
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe("Deletion limit reached. Try again later.");
  } finally { await view.unmount(); }
});

test("root and origin withdraw matching owners and a global withdrawal discards in-flight data before re-reading", async () => {
  const root = mock(() => {}), origin = mock(() => {}), other = mock(() => {}), sound = mock(() => {});
  const stop = [holdCutOwner(["m"], [], root), holdCutOwner([], ["phone-1"], origin), holdCutOwner(["n"], [], other), holdCutOwner(["m"], [], sound, true)];
  const old = deferred<string>(), fresh = deferred<string>();
  const load = mock(async () => "Before");
  load.mockImplementationOnce(async () => "Before").mockImplementationOnce(() => old.promise).mockImplementationOnce(() => fresh.promise);
  function Resource({ revision }: { revision: number }) {
    return <div>{useResource("fixture", load, 0, true, revision).data}</div>;
  }
  const view = await render(<Resource revision={0} />);
  try {
    expect(view.container.textContent).toBe("Before");
    await act(async () => view.rerender(<Resource revision={1} />));
    withdrawCutOwners({ all: false, roots: ["m"], origins: ["phone-1"], playback_only: true });
    expect([sound.mock.calls.length, root.mock.calls.length, origin.mock.calls.length]).toEqual([1, 0, 0]);
    withdrawCutOwners({ all: false, roots: ["m"], origins: ["phone-1"] });
    expect([root.mock.calls.length, origin.mock.calls.length, other.mock.calls.length]).toEqual([1, 1, 0]);
    await act(async () => withdrawCutOwners({ all: true, roots: [], origins: [] }));
    expect(other).toHaveBeenCalledTimes(1);
    expect(view.container.textContent).toBe("");
    await act(async () => old.resolve("Stale"));
    expect(view.container.textContent).toBe("");
    await act(async () => fresh.resolve("After"));
    await settle();
    expect(view.container.textContent).toBe("After");
  } finally {
    stop.forEach(release => release());
    await view.unmount();
  }
});

test("closing while the preview is being read cancels the eventual plan", async () => {
  const pending = deferred<CutPreviewReply>();
  preview.mockImplementationOnce(() => pending.promise);
  const view = await open();
  try {
    const request = preview.mock.calls.at(-1)![1];
    await click(byText(view.container, "button", "Close"));
    expect(view.container.querySelector("dialog")).toBeNull();
    await act(async () => pending.resolve(signed(request)));
    expect(cancel.mock.calls.at(-1)).toEqual([7, request.op]);
    expect(view.container.querySelector("dialog")).toBeNull();
  } finally { await view.unmount(); }
});

test("preview errors are mapped to Mac wording without exposing backend text", async () => {
  const cases = [
    [409, "needs_review", "timing"], [409, "busy", "organizing"], [404, "not_found", "organizing"],
    [404, "接口不存在", "unsupported"], [400, "设备操作无效", "unsupported"], [409, "upgrade_required", "unsupported"],
    [409, "whole_preview_required", "whole"], [409, "changed", "selectAgain"], [500, "invented transcript", "unavailable"],
  ] as const;
  for (const [status, code, key] of cases) expect(cutFailure(new RequestError(status, undefined, code))).toBe(key);
  preview.mockImplementationOnce(async () => { throw new RequestError(500, undefined, "invented transcript"); });
  const view = await open();
  try {
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe("Couldn’t verify the selected lines. Try again later.");
  } finally { await view.unmount(); }
});
