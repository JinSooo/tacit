import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { api, type AudioSelection, type LocalSpace, type LocalSpaceKind } from "../api";
import { SettingsStage } from "./testing";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";

beforeAll(installDom);
afterAll(removeDom);

const space = (bytes: number, freedBytes = 0, incomplete = false, files?: string[]): LocalSpace =>
  ({ bytes, freedBytes, incomplete, selection: files && { scope: "fixture-pairing", files } });

test("free space clears cache independently and confirms audio before deleting or retrying", async () => {
  const originalResults = [space(400, 600, true, ["remaining"]), space(0, 400)];
  const original = api.localSpace;
  const local = mock(async (kind: LocalSpaceKind, reclaim?: boolean, _selection?: AudioSelection) => {
    if (kind === "viewerCache") return reclaim ? space(0, 2_000) : space(2_000);
    return reclaim ? originalResults.shift()! : space(1_000, 0, false, ["first", "remaining"]);
  });
  api.localSpace = local;
  const cleared = mock(() => {});
  const view = await render(<SettingsStage panel="general" page={{ page: "spaceCleanup" }} resetReader={cleared} />);
  try {
    await settle();
    const cache = byText(view.container, "button", "Clear cache") as HTMLButtonElement;
    const audio = byText(view.container, "button", "Delete…") as HTMLButtonElement;
    expect(view.container.querySelector('section[aria-label="Free up space on this computer"]')).not.toBeNull();
    expect(view.container.textContent).toContain("2 kB");
    expect(view.container.textContent).toContain("1 kB");
    expect(cache.disabled).toBe(false);
    expect(audio.disabled).toBe(false);
    await click(cache);
    expect(local).toHaveBeenLastCalledWith("viewerCache", true);
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(cache.disabled).toBe(true);
    expect(audio.disabled).toBe(false);
    expect(view.container.querySelector("dialog")).toBeNull();

    await click(audio);
    const confirmation = () => view.container.querySelector("dialog")!;
    expect(confirmation().textContent).toContain("1 kB");
    expect(confirmation().textContent).toContain("Saved transcripts will remain available.");
    expect(confirmation().textContent).toContain("These recordings cannot be transcribed again.");
    expect(local.mock.calls).toHaveLength(3);
    await click(byText(confirmation(), "button", "Cancel"));
    expect(local.mock.calls).toHaveLength(3);

    await click(audio);
    await click(byText(confirmation(), "button", "Delete"));
    expect(local).toHaveBeenLastCalledWith("originalAudio", true, { scope: "fixture-pairing", files: ["first", "remaining"] });
    expect(view.container.querySelector("[role=alert]")?.textContent).toContain("Some original audio could not be deleted");
    expect(view.container.textContent).toContain("400 byte");
    expect(audio.disabled).toBe(false);
    await click(audio);
    await click(byText(confirmation(), "button", "Delete"));
    expect(audio.disabled).toBe(true);
    expect(local).toHaveBeenLastCalledWith("originalAudio", true, { scope: "fixture-pairing", files: ["remaining"] });
    expect(cleared).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("[role=alert]")).toBeNull();
  } finally {
    await view.unmount();
    api.localSpace = original;
  }
});

test("replacement files need a fresh confirmation and its updated size", async () => {
  const original = api.localSpace;
  const local = mock(async (_kind: LocalSpaceKind, reclaim?: boolean, _selection?: AudioSelection) =>
    reclaim ? space(2_000, 0, false, ["replacement"]) : space(1_000, 0, false, ["previous"]));
  api.localSpace = local;
  const view = await render(<SettingsStage panel="general" page={{ page: "spaceCleanup" }} />);
  try {
    const audio = byText(view.container, "button", "Delete…");
    await click(audio);
    await click(byText(view.container.querySelector("dialog")!, "button", "Delete"));
    expect(view.container.textContent).toContain("Check them again.");
    await click(audio);
    expect(view.container.querySelector("dialog")?.textContent).toContain("2 kB");
    expect(local).toHaveBeenLastCalledWith("originalAudio", true, { scope: "fixture-pairing", files: ["previous"] });
  } finally {
    await view.unmount();
    api.localSpace = original;
  }
});

test("a failed retry after partial cleanup waits for a fresh size before allowing confirmation", async () => {
  const original = api.localSpace;
  const fresh = deferred<LocalSpace>();
  const audioSpace = mock(() => fresh.promise)
    .mockResolvedValueOnce(space(1_000, 0, false, ["first", "remaining"]))
    .mockResolvedValueOnce(space(400, 600, true, ["remaining"]))
    .mockRejectedValueOnce("local_space_busy");
  api.localSpace = kind => kind === "viewerCache" ? Promise.resolve(space(0)) : audioSpace();
  const view = await render(<SettingsStage panel="general" page={{ page: "spaceCleanup" }} />);
  try {
    const audio = byText(view.container, "button", "Delete…") as HTMLButtonElement;
    const submit = async () => {
      await click(audio);
      await click(byText(view.container.querySelector("dialog")!, "button", "Delete"));
    };
    await submit();
    expect(view.container.textContent).toContain("400 byte");
    await submit();
    expect(view.container.querySelector("[role=alert]")?.textContent).toContain("Tacit is processing recordings. Try again shortly.");
    expect(view.container.textContent).not.toContain("1 kB");
    expect(view.container.textContent).toContain("Calculating…");
    expect(audio.disabled).toBe(true);
    fresh.resolve(space(250, 0, false, ["remaining"]));
    await settle();
    expect(audio.disabled).toBe(false);
    await click(audio);
    expect(view.container.querySelector("dialog")?.textContent).toContain("250 byte");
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
  const view = await render(<SettingsStage panel="general" page={{ page: "spaceCleanup" }} lang="zh" />);
  try {
    expect(view.container.textContent).toContain("暂时无法核对可清理的文件。");
    expect(byText(view.container, "button", "重试")).toBeDefined();
    expect((byText(view.container, "button", "删除") as HTMLButtonElement).disabled).toBe(true);
  } finally {
    await view.unmount();
    api.localSpace = original;
  }
});


test("open space estimates refresh after 15 seconds and the recording confirmation holds its selection", async () => {
  const original = api.localSpace;
  const realInterval = window.setInterval;
  const timer = mock((callback: TimerHandler, delay: number) => realInterval(callback, delay === 15_000 ? 20 : delay));
  Object.assign(window, { setInterval: timer });
  let now = space(1000, 0, false, ["first"]);
  const local = mock(async (kind: LocalSpaceKind) => kind === "viewerCache" ? space(0) : now);
  api.localSpace = local;
  const view = await render(<SettingsStage panel="general" page={{ page: "spaceCleanup" }} />);
  try {
    expect(timer.mock.calls.some(([, delay]) => delay === 15_000)).toBe(true);
    expect(view.container.textContent).toContain("1 kB");
    const audio = byText(view.container, "button", "Delete…");
    await click(audio);
    now = space(2000, 0, false, ["new"]);
    const readCount = () => local.mock.calls.filter(([kind]) => kind === "originalAudio").length;
    const before = readCount();
    await settle(35);
    expect(readCount()).toBe(before);
    expect(view.container.querySelector("dialog")?.textContent).toContain("1 kB");
    await click(byText(view.container.querySelector("dialog")!, "button", "Cancel"));
    await settle(35);
    expect(readCount()).toBeGreaterThan(before);
    await click(audio);
    expect(view.container.querySelector("dialog")?.textContent).toContain("2 kB");
  } finally {
    await view.unmount();
    api.localSpace = original;
    window.setInterval = realInterval;
  }
});
