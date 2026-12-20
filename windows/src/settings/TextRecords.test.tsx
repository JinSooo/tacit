import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { byText, click, installDom, removeDom, render, settle } from "../testing";

let picked: { path: string; option: boolean } | null;
let outcome: () => Promise<unknown>;
let exported: [folder: string, includePrivate: boolean][];

mock.module("../api", () => ({
  native: true,
  hubRequest: async () => { throw new Error("not part of this test"); },
  auditTarget: () => null,
  RequestError: class extends Error {},
  api: {
    pickFolder: async () => picked,
    exportRecords: (folder: string, includePrivate: boolean) => { exported.push([folder, includePrivate]); return outcome(); },
    importRecords: () => outcome(),
    noteDiagnosticButton: async () => {},
  },
}));

const { frontPage, SettingsStage } = await import("./testing");

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  picked = { path: "C:\\Example", option: true };
  outcome = async () => undefined;
  exported = [];
});

test("exporting asks only for the folder and says why it could not finish", async () => {
  const view = await render(<SettingsStage panel="advanced" lang="zh" />);
  const page = frontPage(view.container);
  picked = null;
  await click(byText(page, "button", "导出…"));
  await settle();
  expect(exported).toEqual([]);
  expect(page.querySelector(".settings-message")).toBeNull();

  picked = { path: "C:\\Example", option: true };
  outcome = async () => { throw "export_records_changed"; };
  await click(byText(page, "button", "导出…"));
  await settle();
  expect(exported).toEqual([["C:\\Example", true]]);
  expect(page.querySelector(".settings-message.attention")?.textContent).toBe("导出期间有记录被修正或删除，请重试。");
  outcome = async () => { throw "unavailable"; };
  await click(byText(page, "button", "导出…"));
  await settle();
  expect(page.querySelector(".settings-message.attention")?.textContent).toContain("导出未完成");
  await view.unmount();
});

test("importing reports what was added, skipped and refused, and is not offered on a linked computer", async () => {
  const view = await render(<SettingsStage panel="advanced" lang="zh" />);
  const page = frontPage(view.container);
  outcome = async () => ({ imported: 1284, skipped: 36, rejected: 0 });
  await click(byText(page, "button", "导入…"));
  await settle();
  expect(page.querySelector(".settings-message")?.textContent).toBe("已导入 1,284 条，跳过 36 条已有的。");
  await view.unmount();

  const linked = await render(<SettingsStage panel="advanced" lang="zh" remote />);
  expect(linked.container.textContent).not.toContain("文字记录");
  await linked.unmount();
});
