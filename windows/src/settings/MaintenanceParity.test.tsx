import backupMedia from "../../../schema/fixtures/backup-media.json";
import backupScopes from "../../../schema/fixtures/backup-scopes.json";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { act } from "react";
import type { CloudBackup, HistoryBackupVerification } from "../api";
import type { DistillRequest } from "../backendTypes";
import { modelErrorText, visibleModelError } from "../modelStatus";
import { maintenanceErrorText } from "../maintenanceErrors";
import type { ModelConfig } from "../settingsTypes";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";

let restoreCount = 1;
let runtimeMissing = false;
const copySecret = mock(async () => {});
const requests = mock(async (): Promise<DistillRequest[]> => []);
const verifyHistoryBackup = mock(async (): Promise<HistoryBackupVerification> => ({ status: "unavailable" }));
const testModel = mock(async () => ({ ok: true }));
const listBackupPoints = mock(async (_path?: string, _target?: CloudBackup) =>
  [{ id: "test-backup", sealed: false, created_at: "2026-01-06T10:07:00Z" }]);
const incrementalBackupStatus = mock(async (): Promise<{ path: string; include_media?: boolean }> => ({ path: "C:\\Example\\Backup" }));
const saveIncrementalBackup = mock(async (_folder?: string, _target?: CloudBackup, _include?: string) => ({}));
const extractBackupMedia = mock(async (_request: unknown) => ({ folder: "C:\\Example\\Backup\\Tacit Media test" }));
const restoreLocalBackup = mock(async (_request: unknown) => ({ database: { records: restoreCount } }));
const pickBackupDestination = mock(async () => "C:\\Example\\Backup");
const createBackup = mock(async (parent: string) => ({ path: parent + "\\tacit-backup", records: 14 }));
const syncAll = mock(async () => ({ snapshot: undefined, receipt: { accepted: 3, failed: [], finished_at: "2026-01-06T10:07:00Z" } }));
const requestSummary = mock(async () => { throw "fixture_failure"; });
const importHistory = mock(async () => ({ accepted: 14, failed: ["browser"], finished_at: "2026-01-06T10:07:00Z" }));
mock.module("../api", () => ({
  native: true,
  hubRequest: async () => { throw new Error("not part of this test"); },
  auditTarget: async () => null,
  RequestError: class extends Error {},
  api: {
    icon: async () => null,
    testModel, pickBackupDestination, createBackup, importHistory, requests, verifyHistoryBackup, syncAll, requestSummary,
    autostart: async () => false,
    settingsUpdateNotice: async () => null,
    exportKeys: async () => {
      if (runtimeMissing) throw "bundle_incomplete";
      return "fictional-backup-key";
    },
    incrementalBackupStatus, saveIncrementalBackup,
    listBackupPoints, restoreLocalBackup, extractBackupMedia,
    copySecret,
    pickHistoryBackup: async () => "C:\\Example\\Backup\\history.db",
  },
}));
const { SettingsStage } = await import("./testing");
const { RestoreBackupDialog } = await import("./AutomaticBackup");
const { SetupChecklist } = await import("../timeline/SetupChecklist");

beforeAll(installDom);
afterAll(removeDom);

test("full backup explains its contents and waits for a separate start after choosing a folder", async () => {
  const view = await render(<SettingsStage panel="advanced" page={{ page: "fullBackup" }} />);
  try {
    await click(byText(view.container, "button", "Back up…"));
    const dialog = view.container.querySelector("dialog")!;
    const start = byText(dialog, "button", "Back up") as HTMLButtonElement;
    expect(dialog.textContent).toContain("Includes all text records and summary settings, encrypted. Audio and keys aren’t included.");
    expect(start.disabled).toBe(true);
    await click(byText(dialog, "button", "Choose save location…"));
    expect(dialog.textContent).toContain("Backup");
    expect(start.disabled).toBe(false);
    expect(createBackup).not.toHaveBeenCalled();
    await click(start);
    expect(createBackup).toHaveBeenCalledWith("C:\\Example\\Backup");
    expect(dialog.textContent).toContain("Backup finished with 14 text records.");
  } finally { await view.unmount(); }
});

test("history import reports newly accepted records, failed sources and time of completion", async () => {
  const view = await render(<SettingsStage panel="sources" page={{ page: "catchUp" }} snapshot={{ paused: true, extensionSources: { available: false, items: [] } } as never} />);
  try {
    const recent = byText(view.container, ".row", "Reimport the past 7 days")!;
    await click(byText(recent, "button", "Import"));
    expect(importHistory).toHaveBeenCalledWith("recent");
    expect(recent.querySelector('[role="status"]')?.textContent).toMatch(/Finished at \d{1,2}:\d\d(?: [AP]M)?, 14 new records\. Could not read Browser\./);
    const all = byText(view.container, ".row", "Import all history")!;
    await click(byText(all, "button", "Import"));
    expect(importHistory).toHaveBeenLastCalledWith("all");
    expect(recent.textContent).toContain("14 new records");
    expect(view.container.textContent).toContain("Reinstall Tacit to restore sources");
    expect(view.container.querySelectorAll('[role="status"]')).toHaveLength(2);
  } finally { await view.unmount(); }
});

test("a result for the previous model is discarded when the first-start checklist changes model", async () => {
  const oldRequest = deferred<{ ok: boolean }>();
  testModel.mockReturnValueOnce(oldRequest.promise);
  const checklist = (model: ModelConfig) => <SetupChecklist slot="needs_you" backend={{ state: "ready" }}
    health={{ last_ok_at: null, config_error: "fixture" }} modelMissing={false} model={model} offersTools={false} lang="en" openSettings={() => {}} />;
  const view = await render(checklist({ provider: "openai-compatible", model: "old-example" }));
  try {
    await click(byText(view.container, "button", "Test connection"));
    await act(async () => { view.rerender(checklist({ provider: "openai-compatible", model: "new-example" })); });
    oldRequest.resolve({ ok: true });
    await settle();
    expect(view.container.textContent).not.toContain("Connection successful.");
    await click(byText(view.container, "button", "Test connection"));
    expect(view.container.textContent).toContain("Connection successful.");
  } finally { await view.unmount(); }
});

test("catch-up exposes summary progress and the failed backfill's date range", async () => {
  requests.mockResolvedValueOnce([
    { id: "round", kind: "round", status: "running", progress: { done: 2, total: 3 } },
    { id: "backfill", kind: "backfill", status: "failed", from: "2026-01-01", to: "2026-01-04", error: "auth:401" },
  ]);
  const view = await render(<SettingsStage panel="sources" page={{ page: "catchUp" }} />);
  try {
    expect(view.container.textContent).toContain("Summary: Preparing, 2 of 3 days complete");
    expect(view.container.textContent).toContain("2026-01-01 to 2026-01-04: Failed. Check your API key");
  } finally { await view.unmount(); }
});

test("all four desktop scopes reopen with the correct choices and apply the requested changes", async () => {
  for (const [index, current] of backupScopes.entries()) {
    incrementalBackupStatus.mockResolvedValueOnce(current.status);
    const view = await render(<SettingsStage panel="general" page={{ page: "backup", id: "started" }} />);
    try {
      const audio = view.container.querySelector<HTMLInputElement>('input[aria-label="Local recordings"]')!;
      const frames = view.container.querySelector<HTMLInputElement>('input[aria-label="Key screenshots"]')!;
      expect([audio.checked, frames.checked]).toEqual([current.recordings, current.screenshots]);
      const next = backupScopes[(index + 1) % backupScopes.length]!;
      if (next.recordings !== current.recordings) await click(audio);
      if (next.screenshots !== current.screenshots) await click(frames);
      await click(byText(view.container, "button", "Apply and back up"));
      expect(saveIncrementalBackup).toHaveBeenLastCalledWith(undefined, undefined, next.argument);
    } finally { await view.unmount(); }
  }
});

test("existing text-only backups require opting into media and report incomplete recordings after applying", async () => {
  const view = await render(<SettingsStage panel="general" page={{ page: "backup", id: "started" }} />);
  try {
    const toggle = view.container.querySelector<HTMLInputElement>('input[aria-label="Local recordings"]')!;
    expect(toggle.checked).toBe(false);
    const calls = saveIncrementalBackup.mock.calls.length;
    await click(toggle);
    expect(saveIncrementalBackup.mock.calls.length).toBe(calls);
    const frames = view.container.querySelector<HTMLInputElement>('input[aria-label="Key screenshots"]')!;
    expect(frames.checked).toBe(false);
    await click(frames);
    incrementalBackupStatus.mockResolvedValueOnce(backupMedia);
    await click(byText(view.container, "button", "Apply and back up"));
    expect(saveIncrementalBackup).toHaveBeenLastCalledWith(undefined, undefined, "include");
    expect(view.container.textContent).toContain("1 incomplete");
  } finally { await view.unmount(); }
});

test("the backup key hint survives reopening and clears after copying or switching backend", async () => {
  const stage = (generation: number) => <SettingsStage panel="general" generation={generation} page={{ page: "backup", id: "started" }} />;
  const view = await render(stage(0));
  try {
    const note = "Next: copy the key backup and save it in a password manager.";
    expect(view.container.textContent).toContain(note);
    await click(byText(view.container, "button", "Toolbar back"));
    await click(byText(view.container, ".link-row button", "Automatic backup"));
    expect(view.container.textContent).toContain(note);
    await click(byText(view.container, "button", "Copy"));
    expect(view.container.textContent).not.toContain(note);
  } finally { await view.unmount(); }

  const switched = await render(stage(0));
  try {
    expect(switched.container.textContent).toContain("Next: copy the key backup");
    await act(async () => { switched.rerender(stage(1)); });
    expect(switched.container.textContent).not.toContain("Next: copy the key backup");
  } finally { await switched.unmount(); }
});

test("the welcome dialog clears S3 credentials when switching to WebDAV and restores through the selected account", async () => {
  const view = await render(<RestoreBackupDialog lang="en" close={() => {}} initial={{ ready: true, finish: async () => {} }} />);
  const control = (name: string) => view.container.querySelector<HTMLInputElement>(`[aria-label="${name}"]`)!;
  const fill = async (name: string, value: string) => act(async () => {
    const element = control(name);
    const props = Object.keys(element).find(key => key.startsWith("__reactProps"))!;
    (element as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[props]
      .onChange({ target: { value } });
  });
  try {
    await click(byText(view.container, "button", "S3 / WebDAV"));
    expect(control("Secret Access Key").type).toBe("password");
    await fill("Secret Access Key", "synthetic");
    await act(async () => {
      const select = view.container.querySelector<HTMLSelectElement>('select[aria-label="Service"]')!;
      select.value = "webdav";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(control("App password").type).toBe("password");
    expect(control("App password").value).toBe("");
    await fill("Folder URL", "https://dav.example/folder/");
    await fill("Username", "fictional");
    await fill("App password", "synthetic-dav");
    await act(async () => { control("App password").form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    const config = listBackupPoints.mock.calls.at(-1)?.[1];
    expect(config?.provider).toBe("webdav");
    expect(config?.password).toBe("synthetic-dav");
    expect(view.container.textContent).not.toContain("synthetic-dav");
    await fill("Paste key", "synthetic-recovery");
    const previousRestores = restoreLocalBackup.mock.calls.length;
    await click(byText(view.container, "button", "Save media as"));
    expect(extractBackupMedia).toHaveBeenLastCalledWith({ cloud: config, folder: undefined, output: "C:\\Example\\Backup",
      point: "test-backup", format: "database", secret: "synthetic-recovery" });
    expect(control("Paste key").value).toBe("");
    expect(view.container.textContent).toContain("Tacit Media test");
    expect(restoreLocalBackup.mock.calls.length).toBe(previousRestores);
    await fill("Paste key", "synthetic-recovery");
    await click(byText(view.container, "button.primary", "Restore"));
    expect(restoreLocalBackup).toHaveBeenLastCalledWith({ cloud: config, folder: undefined,
      point: "test-backup", format: "database", secret: "synthetic-recovery" });
    expect(view.container.textContent).toContain("Restored 1 record.");
  } finally { await view.unmount(); }
});

test("a completed restore shows a single record and makes starting recording the primary action", async () => {
  const finish = mock(async () => {});
  const view = await render(<RestoreBackupDialog lang="en" close={() => {}} initial={{ ready: true, finish }} />);
  try {
    await click(byText(view.container, "button", "Restore from backup…"));
    const key = view.container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      const props = Object.keys(key).find(name => name.startsWith("__reactProps"))!;
      (key as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[props]
        .onChange({ target: { value: "fictional-key" } });
    });
    await click(byText(view.container, "button", "Restore"));
    expect(view.container.textContent).toContain("Restored 1 record.");
    expect(byText(view.container, "button", "Choose backup folder…")).toBeUndefined();
    await click(byText(view.container, "button.primary", "Start recording"));
    expect(finish).toHaveBeenCalledTimes(1);
  } finally { await view.unmount(); }
});

test("backup verification shows a specific busy label and groups the result count", async () => {
  const result = deferred<HistoryBackupVerification>();
  verifyHistoryBackup.mockReturnValueOnce(result.promise);
  const view = await render(<SettingsStage panel="advanced" page={{ page: "fullBackup" }} />);
  try {
    await click(byText(view.container, "button", "Verify…"));
    const dialog = view.container.querySelector("dialog")!;
    await click(byText(dialog, "button", "Choose backup…"));
    await act(async () => {
      dialog.querySelector<HTMLInputElement>('input[type="password"]')!.value = "fictional-key";
      dialog.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(dialog.textContent).toContain("Verifying…");
    await act(async () => result.resolve({ status: "ok", count: 1234, first: "2026-01-01T12:00:00Z", last: "2026-01-03T12:00:00Z" }));
    expect(dialog.textContent).toContain("1,234 records");
  } finally { await view.unmount(); }
});

test("a reread keeps its successful receipt if summarizing could not start", async () => {
  const view = await render(<SettingsStage panel="sources" page={{ page: "catchUp" }} lang="zh" />);
  try {
    await click(byText(view.container, "button", "重新读取"));
    expect(requestSummary).toHaveBeenCalledWith({ kind: "round" });
    const receipt = view.container.querySelector('[role="status"]')?.textContent;
    expect(receipt).toContain("3");
    expect(receipt).toContain("整理没能开始，请稍后重试。");
  } finally { await view.unmount(); }
});

test("failed backfills keep the service's plain-language reason", async () => {
  requests.mockResolvedValueOnce([{ id: "history", kind: "backfill", status: "failed", error: "本次整理没有可用的模型。" }]);
  const view = await render(<SettingsStage panel="sources" page={{ page: "catchUp" }} lang="zh" />);
  try { expect(view.container.textContent).toContain("没有成功，本次整理没有可用的模型。"); }
  finally { await view.unmount(); }
});

test("model errors appear immediately without a previous success and retry after a recent success", () => {
  const now = new Date().toISOString();
  const failure = { at: now, error: "content_refused", tier: "minute" as const, recovered: false };
  expect(visibleModelError({ last_ok_at: now, last_error: failure })).toBeUndefined();
  expect(visibleModelError({ last_ok_at: null, enabled_at: now, last_error: failure })).toBe(failure);
  expect(visibleModelError({ last_ok_at: now, last_error: { ...failure, tier_last_ok_at: null } })?.error).toBe("content_refused");
  expect(visibleModelError({ last_ok_at: now, last_error: { ...failure, error: "auth:401" } })?.error).toBe("auth:401");
  expect(modelErrorText("cli_network", "zh")).toBe("命令行工具连不上模型服务，请检查网络或代理。");
  expect(modelErrorText("test_busy", "zh")).toBe("上一次测试还没结束");
});

test("maintenance errors point to the save location and the recording settings page", () => {
  expect(maintenanceErrorText("backup_output_invalid", "zh")).toBe("保存位置不可用，请选择一个已有且可写的文件夹。");
  expect(maintenanceErrorText("backup_file_changed", "zh")).toBe("备份时记录库仍在写入，请稍后再试。");
  expect(maintenanceErrorText("source_inactive", "zh")).toContain("「记录」");
});

test("Chinese restore receipts group a four-digit record count", async () => {
  restoreCount = 1234;
  const view = await render(<RestoreBackupDialog lang="zh" close={() => {}} initial={{ ready: true, finish: async () => {} }} />);
  try {
    await click(byText(view.container, "button", "从备份恢复…"));
    const key = view.container.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => {
      const props = Object.keys(key).find(name => name.startsWith("__reactProps"))!;
      (key as unknown as Record<string, { onChange: (event: { target: { value: string } }) => void }>)[props]
        .onChange({ target: { value: "fictional-key" } });
    });
    await click(byText(view.container, "button.primary", "恢复"));
    expect(view.container.textContent).toContain("已恢复 1,234 条记录。");
  } finally {
    restoreCount = 1;
    await view.unmount();
  }
});

test("key backup asks for a reinstall when the runtime is missing", async () => {
  runtimeMissing = true;
  copySecret.mockClear();
  const view = await render(<SettingsStage panel="advanced" page={{ page: "backup" }} />);
  try {
    const row = byText(view.container, ".row", "Key backup")!;
    await click(byText(row, "button", "Copy"));
    expect(view.container.querySelector("[role=alert]")?.textContent).toBe("Reinstall Tacit and try again.");
    expect(copySecret).not.toHaveBeenCalled();
  } finally {
    runtimeMissing = false;
    await view.unmount();
  }
});

test("catch-up jobs can run independently and keep their receipts when reopened", async () => {
  const pending = deferred<Awaited<ReturnType<typeof importHistory>>>();
  importHistory.mockReturnValueOnce(pending.promise);
  const view = await render(<SettingsStage panel="sources" page={{ page: "catchUp" }} snapshot={{ settings: {}, hub: { state: "starting" }, screen: {}, audio: {}, browser: {}, agentSessions: {} } as never} />);
  try {
    const recent = () => byText(view.container, ".row", "Reimport the past 7 days")!;
    const all = () => byText(view.container, ".row", "Import all history")!;
    await click(byText(recent(), "button", "Import"));
    expect((byText(recent(), "button", "In progress") as HTMLButtonElement).disabled).toBe(true);
    expect((byText(all(), "button", "Import") as HTMLButtonElement).disabled).toBe(false);
    await click(byText(all(), "button", "Import"));
    await click(byText(view.container, "button", "Toolbar back"));
    await act(async () => pending.resolve({ accepted: 22, failed: [], finished_at: "2026-01-06T10:07:00Z" }));
    await click(byText(view.container, "button", "Import and summarize history"));
    expect(recent().textContent).toContain("22 new records");
    expect(all().textContent).toContain("14 new records");
  } finally { await view.unmount(); }
});

test("catch-up shows the reason the summary requests could not be read", async () => {
  requests.mockRejectedValueOnce("background_unavailable");
  const view = await render(<SettingsStage panel="sources" page={{ page: "catchUp" }} />);
  try {
    expect(view.container.querySelector('[role="alert"]')?.textContent).toContain("Can't reach background service");
  } finally { await view.unmount(); }
});
