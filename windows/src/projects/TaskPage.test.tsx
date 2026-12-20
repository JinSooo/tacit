import { expectCompositionBlocksSubmit } from "../ui/composition.testing";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { api, RequestError } from "../api";
import { requestErrorMessage } from "../words";
import { MenuButton } from "../ui/Menu";
import { useProjectActions } from "./ProjectActions";
import { byText, click, installDom, removeDom, render } from "../testing";
import { TaskDetailPage } from "./TaskPage";

beforeAll(installDom);
afterAll(removeDom);

test("task artifacts open web links, reveal local paths and copy the rest", async () => {
  const local = "C:\\Example\\Seeds.txt", missing = "~/Missing.txt", shared = "\\\\server\\share\\List.txt";
  const url = "https://example.com/seeds", command = "print labels";
  const task = spyOn(api, "taskDetail").mockResolvedValue({
    id: "seeds", title: "Seed swap", detail: { artifacts: { urls: [url], files: [local, missing, shared], commands: [command] } },
  });
  const reveal = spyOn(api, "revealTaskPath").mockImplementation(async path => path === local);
  const view = await render(<TaskDetailPage id="seeds" lang="en" projects={[]} changed={() => {}} openRecord={() => {}} openProject={() => {}} />);
  try {
    expect(view.container.querySelector<HTMLAnchorElement>(".task-artifacts a")?.href).toBe(url);
    const button = (name: string) => byText(view.container, ".task-artifacts button", name);
    const link = view.container.querySelector(".task-artifacts a")!;
    expect(link.getAttribute("title")).toBe("Open");
    expect(link.querySelector("svg")).not.toBeNull();
    expect(link.classList.contains("task-artifact-mono")).toBe(false);
    expect(button(local)?.getAttribute("title")).toBe("Open");
    expect(button(local)?.querySelector("svg")).not.toBeNull();
    expect(button(command)?.getAttribute("title")).toBe("Copy command");
    expect(button(command)?.querySelector("svg")).not.toBeNull();
    await navigator.clipboard.writeText("sentinel");
    await click(button(local));
    expect(await navigator.clipboard.readText()).toBe("sentinel");
    for (const value of [missing, shared, command]) {
      await click(button(value));
      expect(await navigator.clipboard.readText()).toBe(value);
    }
    expect(button(command)?.textContent).toBe(command);
    expect(view.container.querySelector(".task-artifacts [role=status]")).toBeNull();
    expect(reveal.mock.calls).toEqual([[local], [missing]]);
  } finally { await view.unmount(); task.mockRestore(); reveal.mockRestore(); }
});

test("an active task omits its status and gives confidence and project context", async () => {
  const original = "The seed packets may be in the blue box.";
  const task = spyOn(api, "taskDetail").mockResolvedValue({
    id: "seeds", title: "Seed swap", status: "active", project_id: "library",
    facts: [{ id: "guess", kind: "inference", text: original, evidence: [], confidence: 0.6, origin: "llm" }],
  });
  const correct = spyOn(api, "correctFact").mockRejectedValue(new RequestError(503));
  const view = await render(<TaskDetailPage id="seeds" lang="en" projects={[{ id: "library", name: "Seed Library", confirmed: false }]}
    changed={() => {}} openRecord={() => {}} openProject={() => {}} />);
  try {
    expect(view.container.querySelector(".task-detail-status")).toBeNull();
    const project = view.container.querySelector(".task-project-tag");
    expect(project?.getAttribute("aria-description")).toBe("Unconfirmed project");
    expect(project?.getAttribute("title")).toBe("Project Seed Library, not yet confirmed");
    expect(view.container.querySelector(".fact-annotation")?.getAttribute("title")).toBe("How certain the model is about this inference");
    await click(byText(view.container, "button", "This is wrong"));
    const input = view.container.querySelector("textarea")!;
    const value = "Seed packets are in the blue box.";
    await typeIn(input, value);
    await expectCompositionBlocksSubmit(input.form!, input);
    expect(correct).not.toHaveBeenCalled();
    await click(input.form?.querySelector("[type=submit]"));
    expect(view.container.querySelector("[role=alert]")?.textContent).toContain("The background service encountered an error.");
    expect(input.value).toBe(value);
  } finally { await view.unmount(); task.mockRestore(); correct.mockRestore(); }
});

test("reading failures keep their status or connection meaning without displaying raw details", () => {
  const cases = [
    [new RequestError(404, undefined, "内容不存在"), "内容不存在"],
    [new RequestError(404, undefined, "接口不存在"), "这个版本的后台服务暂不支持此功能。"],
    [new RequestError(401), "访问权限不足或身份已失效，请检查连接设置。"],
    [new RequestError(403), "访问权限不足或身份已失效，请检查连接设置。"],
    [new RequestError(409), "操作正在进行，请稍后再试。"],
    [new RequestError(409, undefined, "switch_write_paused"), "正在切换后台，新的写入暂缓。"],
    [new RequestError(413), "响应过大，请缩小查询范围"],
    [new RequestError(502), "后台服务出错了，请稍后重试。"],
    [new RequestError(0, "timed_out"), "后台服务没有响应"],
    [new RequestError(0, "bad_response"), "后台服务返回的内容读不懂，请重试。如果还是不行，请复制诊断信息发给我们。"],
    [new RequestError(0, "device_link_unreadable"), "连不上后台服务：设备连接信息读不出来"],
    [new RequestError(0, "device_link"), "连不上后台服务：设备连接不可用"],
    [new RequestError(0, "needs_local_hub"), "需要连接这台电脑的后台"],
    [new RequestError(0, "invalid_binding"), "后台连接配置无法读取"],
    [new RequestError(0, "remote_unavailable"), "远端后台连接不可用"],
    [new RequestError(0, "needs_direct_hub"), "需要直连远端后台才能读取这些内容"],
    [new RequestError(0, "missing_token"), "后台服务可能还没启动，请重启 Tacit。"],
    [new RequestError(422, "EXAMPLE_INTERNAL_DETAIL"), "fallback"],
  ] as const;
  for (const [error, message] of cases) expect(requestErrorMessage(error, "zh", "fallback")).toBe(message);
});

test("an oversized direct reply displays the known detail in Chinese", () => {
  expect(requestErrorMessage(new RequestError(413, undefined, "响应体超过限制"), "zh")).toBe("响应体超过限制");
  expect(requestErrorMessage(new RequestError(413, undefined, "unrecognized detail"), "zh")).toBe("响应过大，请缩小查询范围");
  expect(requestErrorMessage(new RequestError(413, undefined, "Response body exceeds the limit"), "en"))
    .toBe("Response too large. Narrow the search.");
});

async function typeIn(input: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const key = Object.keys(input).find(name => name.startsWith("__reactProps"))!;
  const { onChange } = (input as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[key];
  await act(async () => onChange({ target: { value } }));
}

test("renaming an existing project disables Save while its name is being composed", async () => {
  const project = { id: "library", name: "Seed Library" };
  function ProjectMenu() {
    const { menu, dialog } = useProjectActions({ projects: [project], enabled: true, lang: "en", changed() {}, gone() {} });
    return <><MenuButton label="Project actions" icon={null}>{menu?.(project)}</MenuButton>{dialog}</>;
  }
  const rename = spyOn(api, "renameProject").mockResolvedValue(project);
  const view = await render(<ProjectMenu />);
  try {
    await click(view.container.querySelector('[aria-label="Project actions"]'));
    await click(byText(document, '[role="menuitem"]', "Rename…"));
    const input = view.container.querySelector("dialog input") as HTMLInputElement;
    await typeIn(input, "种子图书馆");
    await expectCompositionBlocksSubmit(input.form!, input);
    expect(rename).not.toHaveBeenCalled();
    await click(input.form?.querySelector('[type="submit"]'));
    expect(rename).toHaveBeenCalledWith("library", "种子图书馆");
  } finally { await view.unmount(); rename.mockRestore(); }
});
