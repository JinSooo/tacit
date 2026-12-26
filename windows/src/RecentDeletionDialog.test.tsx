import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act, useState } from "react";
import { api, RequestError, type RecentDeletionPreview } from "./api";
import { RecentDeletionDialog, deletionPeriod } from "./RecentDeletionDialog";
import periods from "../../schema/fixtures/recent-deletion.json";
import { byText, click, deferred, installDom, removeDom, render } from "./testing";

beforeAll(installDom);
afterAll(removeDom);

test("preview uses both frozen times, including midnight and the repeated hour", () => {
  for (const { from, to, zone, times, days, offsets } of periods) {
    const text = deletionPeriod(from, to, "zh", zone);
    for (const day of days) expect(text).toContain(day + "日");
    const parts = text.split(" – ");
    expect(parts).toHaveLength(2);
    times.forEach((time, i) => expect(parts[i]).toContain(time));
    for (const offset of offsets) expect(text).toContain(offset);
  }
});

test("an empty preview shows its cutoff, with no implication that every device synced", async () => {
  const before = api.previewRecentDeletion;
  const { from, to } = periods[0]!;
  api.previewRecentDeletion = async minutes => ({ minutes, from, to, count: 0, selection: "none" });
  const view = await render(<RecentDeletionDialog lang="zh" generation={1} changed={() => {}} close={() => {}} />);
  try {
    const message = view.container.querySelector("[role=status]")?.textContent;
    expect(message).toContain(deletionPeriod(from, to, "zh"));
    expect(message).toContain("还没收到");
    expect((byText(view.container, "button", "永久删除") as HTMLButtonElement).disabled).toBe(true);
  } finally {
    api.previewRecentDeletion = before;
    await view.unmount();
  }
});

test("cancelling a deletion returns the keyboard to the control that opened it", async () => {
  const preview = api.previewRecentDeletion;
  api.previewRecentDeletion = () => new Promise(() => {});
  function Page() {
    const [open, show] = useState(false);
    return <>
      <button onClick={() => show(true)}>Delete recent records</button>
      {open && <RecentDeletionDialog lang="en" generation={4} changed={() => {}} close={() => show(false)} />}
    </>;
  }
  const view = await render(<Page />);
  try {
    const trigger = view.container.querySelector("button")!;
    trigger.focus();
    await click(trigger);
    const cancel = byText(view.container, "dialog button", "Cancel") as HTMLButtonElement;
    cancel.focus();
    await click(cancel);
    expect(view.container.querySelector("dialog")).toBeNull();
    expect(document.activeElement === trigger).toBe(true);
  } finally {
    api.previewRecentDeletion = preview;
    await view.unmount();
  }
});

test("a changed range requires a new preview and a second confirmation", async () => {
  const short = deferred<RecentDeletionPreview>();
  const base = { minutes: 60, from: "2026-11-20T23:05:00Z", to: "2026-11-21T00:05:00Z", count: 2, selection: "first" };
  const fresh = { ...base, count: 3, selection: "fresh" };
  const originalPreview = api.previewRecentDeletion, originalForget = api.forgetRecent;
  let longPreviews = 0;
  api.previewRecentDeletion = async minutes => minutes === 15 ? short.promise : ++longPreviews === 1 ? base : fresh;
  const remove = mock(async (preview: RecentDeletionPreview, _generation: number) => {
    if (preview.selection === "first") throw new RequestError(409);
    return { deleted: 3 };
  });
  api.forgetRecent = remove;
  const originalNote = api.noteDiagnosticButton;
  const trace = api.noteDiagnosticButton = mock(async () => {});
  const changed = mock((_count: number) => {}), close = mock(() => {});
  const view = await render(<RecentDeletionDialog lang="en" generation={4} changed={changed} close={close} />);
  try {
    const confirm = () => byText(view.container, "button", "Delete permanently") as HTMLButtonElement;
    expect(confirm().disabled).toBe(true);
    await click(byText(view.container, "button", "Cancel"));
    expect(close).toHaveBeenCalledTimes(1);
    expect(remove).not.toHaveBeenCalled();
    expect(trace).not.toHaveBeenCalled();
    await click(byText(view.container, "button", "1 hr"));
    await act(async () => { short.resolve({ ...base, minutes: 15, count: 40, selection: "late-preview" }); });
    expect(view.container.querySelector("[role=status]")?.textContent).toContain("2 records");
    expect(view.container.querySelector("[role=status]")?.textContent).toContain(deletionPeriod(base.from, base.to, "en"));
    expect(view.container.querySelector("[role=status]")?.textContent).not.toContain("until now");
    await click(confirm());
    expect(remove).toHaveBeenLastCalledWith(base, 4);
    expect(confirm().disabled).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    await click(byText(view.container, "button", "Refresh preview"));
    expect(view.container.querySelector("[role=status]")?.textContent).toContain("3 records");
    expect(remove).toHaveBeenCalledTimes(1);
    await click(confirm());
    expect(remove).toHaveBeenLastCalledWith(fresh, 4);
    expect(trace.mock.calls).toEqual([["recent_delete.confirm"], ["retry"], ["recent_delete.confirm"]]);
    expect(changed.mock.calls).toEqual([[3]]);
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    await view.unmount();
    api.previewRecentDeletion = originalPreview;
    api.forgetRecent = originalForget;
    api.noteDiagnosticButton = originalNote;
  }
});
