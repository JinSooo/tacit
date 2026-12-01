import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { api, type LocalSpace, type LocalSpaceKind } from "./api";
import { SettingsFreeSpace } from "./SettingsFreeSpace";
import { byText, click, installDom, removeDom, render, settle } from "./testing";

beforeAll(installDom);
afterAll(removeDom);

const space = (bytes: number, freedBytes = 0, incomplete = false): LocalSpace =>
  ({ bytes, freedBytes, incomplete });

test("free space clears cache independently and confirms audio before deleting or retrying", async () => {
  const originalResults = [space(400, 600, true), space(0, 400)];
  const original = api.localSpace;
  const local = mock(async (kind: LocalSpaceKind, reclaim?: boolean) => {
    if (kind === "viewerCache") return reclaim ? space(0, 2_000) : space(2_000);
    return reclaim ? originalResults.shift()! : space(1_000);
  });
  api.localSpace = local;
  const view = await render(<SettingsFreeSpace lang="en" />);
  try {
    await settle();
    const cache = byText(view.container, "button", "Clear cache") as HTMLButtonElement;
    const audio = byText(view.container, "button", "Delete originals…") as HTMLButtonElement;
    expect(view.container.querySelector('section[aria-label="Free up space"]')).not.toBeNull();
    expect(view.container.textContent).toContain("2 kB");
    expect(view.container.textContent).toContain("1 kB");
    expect(cache.disabled).toBe(false);
    expect(audio.disabled).toBe(false);
    await click(cache);
    expect(local).toHaveBeenLastCalledWith("viewerCache", true);
    expect(cache.disabled).toBe(true);
    expect(audio.disabled).toBe(false);
    expect(view.container.querySelector("dialog")).toBeNull();

    await click(audio);
    const confirmation = () => view.container.querySelector("dialog")!;
    expect(confirmation().textContent).toContain("Saved transcripts will remain.");
    expect(local.mock.calls).toHaveLength(3);
    await click(byText(confirmation(), "button", "Cancel"));
    expect(local.mock.calls).toHaveLength(3);

    await click(audio);
    await click(byText(confirmation(), "button", "Delete originals"));
    expect(local).toHaveBeenLastCalledWith("originalAudio", true);
    expect(view.container.querySelector("[role=alert]")?.textContent).toContain("Some original audio could not be deleted");
    expect(view.container.textContent).toContain("400 byte");
    expect(audio.disabled).toBe(false);
    await click(audio);
    await click(byText(confirmation(), "button", "Delete originals"));
    expect(audio.disabled).toBe(true);
    expect(view.container.querySelector("[role=alert]")).toBeNull();
  } finally {
    await view.unmount();
    api.localSpace = original;
  }
});

test("an unreadable size does not get displayed as empty", async () => {
  const original = api.localSpace;
  api.localSpace = async kind => {
    if (kind === "viewerCache") throw "local_space_unavailable";
    return space(0);
  };
  const view = await render(<SettingsFreeSpace lang="zh" />);
  try {
    expect(view.container.textContent).toContain("清理空间");
    expect(view.container.textContent).toContain("无法读取大小");
    expect(byText(view.container, "button", "重试")).toBeDefined();
    expect((byText(view.container, "button", "删除原音") as HTMLButtonElement).disabled).toBe(true);
  } finally {
    await view.unmount();
    api.localSpace = original;
  }
});
