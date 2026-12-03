import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { api, RequestError, type RecentDeletionPreview } from "./api";
import { RecentDeletionButton } from "./RecentDeletionButton";
import { byText, click, deferred, installDom, removeDom, render } from "./testing";

beforeAll(installDom);
afterAll(removeDom);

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
  const changed = mock(() => {});
  const view = await render(<RecentDeletionButton lang="en" generation={4} changed={changed} />);
  try {
    const open = () => click(byText(view.container, "button", "Delete recent records"));
    const confirm = () => byText(view.container, "button", "Delete permanently") as HTMLButtonElement;
    await open();
    expect(confirm().disabled).toBe(true);
    await click(byText(view.container, "button", "Cancel"));
    expect(remove).not.toHaveBeenCalled();
    await open();
    const select = view.container.querySelector("select")!;
    await act(async () => { select.value = "60"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { short.resolve({ ...base, minutes: 15, count: 40, selection: "late-preview" }); });
    expect(view.container.querySelector("[role=status]")?.textContent).toContain("2 records");
    await click(confirm());
    expect(remove).toHaveBeenLastCalledWith(base, 4);
    expect(confirm().disabled).toBe(true);
    expect(changed).not.toHaveBeenCalled();
    await click(byText(view.container, "button", "Refresh preview"));
    expect(view.container.querySelector("[role=status]")?.textContent).toContain("3 records");
    expect(remove).toHaveBeenCalledTimes(1);
    await click(confirm());
    expect(remove).toHaveBeenLastCalledWith(fresh, 4);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("dialog")).toBeNull();
  } finally {
    await view.unmount();
    api.previewRecentDeletion = originalPreview;
    api.forgetRecent = originalForget;
  }
});
