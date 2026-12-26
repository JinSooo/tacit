import { expectCompositionBlocksSubmit } from "../ui/composition.testing";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { api, RequestError } from "../api";
import { requestErrorMessage } from "../words";
import { MenuButton } from "../ui/Menu";
import { useProjectActions } from "./ProjectActions";
import { byText, click, installDom, removeDom, render } from "../testing";
import { TaskDetailPage } from "./TaskPage";
import { decisionTarget, laterRecords } from "./decisionEvidence";
import type { Fact, TaskEvidence } from "../backendTypes";
import decisions from "../../../schema/fixtures/desktop-decision-review.json";

beforeAll(installDom);
afterAll(removeDom);

test("only one explicit current or direct previous decision can own the original", () => {
  const task = decisions.task as TaskEvidence;
  const [prior, current, pending] = task.facts!;
  const other = decisions.other as Fact;
  const target = (record: string, facts = task.facts!, records = task.records, history = ["final"]) =>
    decisionTarget({ record, project: "garden" }, task.id, task.project_id, facts, { ...task, facts, records }, history);
  expect(target("change")).toEqual({ id: current.id, previous: false });
  expect(target("draft")).toEqual({ id: current.id, previous: true });
  expect(target("draft", task.facts, task.records, [])).toBeUndefined();
  expect(target("draft", [{ ...prior, superseded_by: "intermediate" }, current])).toBeUndefined();
  expect(target("change", [other])).toBeUndefined();
  expect(target("change", [{ ...current, project_id: other.project_id }])).toBeUndefined();
  expect(target("change", [{ ...current, thread_id: null }])).toBeUndefined();
  expect(target("change", [current, { ...current, id: "ambiguous" }])).toBeUndefined();
  expect(target("change", [current, { ...prior, evidence: ["change"] }])).toBeUndefined();
  expect(target("draft", [prior, current, { ...prior, id: "another-prior", evidence: ["map"] }])).toBeUndefined();
  expect(target("receipt", [pending])).toBeUndefined();
  expect(target("rain")).toBeUndefined();
  expect(target("draft", task.facts, task.records!.filter(row => row.id !== "draft"))).toBeUndefined();
  expect(decisionTarget({ record: "change", project: "park" }, task.id, task.project_id, task.facts!, task, [])).toBeUndefined();
  expect(decisionTarget({ record: "change" }, task.id, task.project_id, task.facts!, { ...task, records: undefined }, [])).toBeUndefined();
});

test("later originals are visible and strictly after every support, even across offsets and past the preview", () => {
  const rows = (decisions.task as TaskEvidence).records!;
  expect(laterRecords(["change", "draft"], rows)?.map(row => row.id)).toEqual(decisions.later);
  expect(laterRecords(["change", "unknown"], rows)).toBeUndefined();
  expect(laterRecords(["change", "no-zone"], rows)).toBeUndefined();
  expect(laterRecords(["change", "missing"], rows)).toBeUndefined();
  expect(laterRecords([], rows)).toBeUndefined();
  expect(laterRecords(["rain"], rows)).toEqual([]);
  const hidden = rows.map(row => row.id === "receipt" ? { ...row, sensitivity: "private" as const }
    : row.id === "rain" ? { ...row, sync_copy: true } : row);
  expect(laterRecords(["change"], hidden)?.map(row => row.id)).toEqual(["map", "key"]);
  expect(laterRecords(["receipt"], hidden)).toBeUndefined();
});

test("a selected project never opens another project's task or a history lookup through a stale original", async () => {
  const task = decisions.task as TaskEvidence;
  const detail = spyOn(api, "taskDetail").mockResolvedValue(task);
  const evidence = spyOn(api, "taskEvidence").mockResolvedValue(task);
  const history = spyOn(api, "decisionHistoryLinks").mockResolvedValue(["final"]);
  const view = await render(<TaskDetailPage id={task.id} anchor={{ record: "draft", project: "park" }}
    lang="zh" projects={[]} changed={() => {}} openRecord={() => {}} openProject={() => {}} />);
  try {
    expect(view.container.textContent).not.toContain(task.title);
    expect(view.container.querySelector(".fact-row")).toBeNull();
    expect(evidence).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
  } finally { await view.unmount(); detail.mockRestore(); evidence.mockRestore(); history.mockRestore(); }
});

test("offline, moved and reference-only originals never infer later records or fetch another task", async () => {
  const task = decisions.task as TaskEvidence;
  const detail = spyOn(api, "taskDetail").mockResolvedValue(task);
  const location = spyOn(api, "timelineLocation").mockResolvedValueOnce({ date: "2026-09-01", segment_id: null, thread_id: "elsewhere" })
    .mockResolvedValue({ date: "2026-09-01", segment_id: null, thread_id: task.id });
  const evidence = spyOn(api, "taskEvidence").mockResolvedValue({ ...task, records: undefined });
  const history = spyOn(api, "decisionHistoryLinks").mockResolvedValue(["final"]);
  const original = spyOn(api, "record");
  const anchor = { record: "draft", project: "garden" };
  const open = (ready: boolean) => render(<TaskDetailPage id={task.id} anchor={anchor} historyReady={ready}
    lang="en" projects={[]} changed={() => {}} openRecord={() => {}} openProject={() => {}} />);
  try {
    const offline = await open(false);
    expect(offline.container.textContent).not.toContain(task.title);
    expect(detail).not.toHaveBeenCalled();
    expect(location).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    await offline.unmount();
    const moved = await open(true);
    expect(moved.container.textContent).not.toContain(task.title);
    expect(evidence).not.toHaveBeenCalled();
    await moved.unmount();
    const linked = await open(true);
    expect(linked.container.textContent).toContain(task.title);
    expect(linked.container.querySelector(".task-evidence")).toBeNull();
    expect(linked.container.querySelector(".decision-history-content")).toBeNull();
    expect(linked.container.textContent).not.toContain("Later records");
    expect(original).not.toHaveBeenCalled();
    expect(evidence.mock.calls).toEqual([[task.id]]);
    await linked.unmount();
  } finally { for (const spy of [detail, location, evidence, history, original]) spy.mockRestore(); }
});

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
