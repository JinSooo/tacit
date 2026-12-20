import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { api } from "../api";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";
import { expectCompositionBlocksSubmit } from "../ui/composition.testing";
import { PendingNotice } from "./PendingNotice";

beforeAll(installDom);
afterAll(removeDom);

test("pending rename waits for committed input and shows progress for a slow answer", async () => {
  const slow = deferred<unknown>();
  const resolve = spyOn(api, "resolve").mockReturnValue(slow.promise);
  const view = await render(<PendingNotice items={[{ id: "q1", kind: "project", payload: { name: "种子交换" } }]}
    projects={[]} lang="zh" changed={() => {}} />);
  try {
    await click(view.container.querySelector(".notice-toggle"));
    await click(byText(view.container, "button", "改名…"));
    const field = view.container.querySelector("dialog input") as HTMLInputElement;
    await expectCompositionBlocksSubmit(field.form!, field);
    expect(resolve).not.toHaveBeenCalled();
    await click(byText(field.form!, "button", "确定"));
    expect(resolve).toHaveBeenCalledWith("q1", "rename", { name: "种子交换" });
    expect(view.container.querySelector(".loading")).toBeNull();
    await settle(380);
    expect(view.container.querySelector("dialog .loading")?.getAttribute("aria-label")).toBe("正在读取");
    await act(async () => slow.resolve({}));
    expect(view.container.querySelector(".loading")).toBeNull();
  } finally { await view.unmount(); resolve.mockRestore(); }
});
