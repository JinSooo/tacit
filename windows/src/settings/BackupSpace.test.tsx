import fixture from "../../../schema/fixtures/backup-providers.json";
import recovery from "../../../schema/fixtures/backup-recovery.json";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import type { BackupPoint, BackupRecovery, BackupSpace, CloudBackup, IncrementalBackupState } from "../api";
import { byText, click, deferred, installDom, removeDom, render, settle } from "../testing";
import { backupPresets, buildCloudBackup, emptyBackupFields, type BackupPreset } from "./backupProviders";

const localPath = "C:\\Example\\Backup";
const cloudPath = "S3 · storage.example";
const plan = "0af7".repeat(16);
const incrementalBackupStatus = mock(async (): Promise<IncrementalBackupState | null> => ({ path: localPath }));
const estimateBackup = mock(async () => ({ estimated_bytes: 950_000_000 }));
const space = (keep: number): BackupSpace => ({
  keep, points: 6, removable_points: Math.max(0, 6 - keep), plan: keep < 6 ? plan : null,
  used_bytes: 2_000_000_000, estimated_bytes: 500_000_000, reclaimable_bytes: keep < 6 ? 700_000_000 : 0,
  limit_bytes: null, monthly_upload_bytes: null, warning: null,
});
const backupSpace = mock(async (keep: number) => space(keep));
const pruneBackup = mock(async (_keep: number, _plan: string) => ({
  removed_points: 2, removed_bytes: 350_000_000, incomplete: true,
}));
const saveIncrementalBackup = mock(async (_parent?: string, _target?: CloudBackup) => ({}));
const pickBackupDestination = mock(async () => localPath);
const verifyBackupRecovery = mock(async (): Promise<BackupRecovery> => recovery.local as BackupRecovery);
const restoreLocalBackup = mock();
const extractBackupMedia = mock();
const listBackupPoints = mock(async (_folder?: string, _target?: CloudBackup): Promise<BackupPoint[]> => [
  { id: "test-point", sealed: false, created_at: "2026-01-01T08:00:00Z" },
]);

mock.module("../api", () => ({
  native: true,
  hubRequest: async () => { throw new Error("not part of this test"); },
  auditTarget: async () => null,
  RequestError: class extends Error {},
  api: {
    incrementalBackupStatus, estimateBackup, backupSpace, pruneBackup, saveIncrementalBackup, listBackupPoints,
    pickBackupDestination, verifyBackupRecovery, restoreLocalBackup, extractBackupMedia,
    settingsUpdateNotice: async () => null,
    autostart: async () => false,
  },
}));
const { SettingsStage } = await import("./testing");
const { backupRetention } = await import("./BackupSpace");
const { RestoreBackupDialog } = await import("./AutomaticBackup");

beforeAll(installDom);
afterAll(removeDom);
beforeEach(() => {
  incrementalBackupStatus.mockClear();
  incrementalBackupStatus.mockImplementation(async () => ({ path: localPath }));
  for (const spy of [estimateBackup, backupSpace, pruneBackup, saveIncrementalBackup, listBackupPoints,
    verifyBackupRecovery, restoreLocalBackup, extractBackupMedia]) spy.mockClear();
});

const page = () => render(<SettingsStage panel="general" page={{ page: "backup" }} />);
const button = (root: ParentNode, name: string) => [...root.querySelectorAll("button")].find(el => el.textContent === name);
const input = (root: ParentNode, name: string) => root.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!;
const change = (element: HTMLInputElement, value: string) => act(async () => {
  const props = Object.keys(element).find(key => key.startsWith("__reactProps"))!;
  Reflect.get(element, props).onChange({ target: { value } });
});
const select = (element: HTMLSelectElement, value: string) => act(async () => {
  element.value = value;
  element.dispatchEvent(new Event("change", { bubbles: true }));
});
const submit = (element: HTMLFormElement) => act(async () => {
  element.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
});

test("provider presets and retention agree with the shared fixture", () => {
  expect(backupRetention).toEqual(fixture.retention);
  for (const { id, ...preset } of fixture.presets) expect(backupPresets[id as BackupPreset]).toEqual(preset);

  const account = "ab".repeat(16);
  const region = "us-west-004";
  const urls = {
    r2: { account }, b2: { region },
    infinicloud: { endpoint: "https://example.infini-cloud.net/dav/my-backup" },
    jianguoyun: { endpoint: "https://dav.jianguoyun.com/dav/folder" },
  };
  for (const preset of fixture.presets) {
    const id = preset.id as keyof typeof urls;
    const fields = { ...emptyBackupFields(id), username: "fixture", password: "synthetic", bucket: "backup-fixture", ...urls[id] };
    const target = buildCloudBackup(id, fields) as CloudBackup;
    expect(target.provider).toBe(preset.provider);
    expect(target.region).toBe(preset.region.replace("{region}", region));
    expect(target.endpoint).toBe(id === "infinicloud" || id === "jianguoyun"
      ? urls[id].endpoint + "/"
      : preset.endpoint.replace("{account}", account).replace("{region}", region));
  }
  const fields = { ...emptyBackupFields("s3"), username: "fixture", password: "synthetic", bucket: "backup-fixture" };
  expect(buildCloudBackup("r2", { ...fields, account: account + ".example" })).toBe("account");
  expect(buildCloudBackup("b2", { ...fields, region: "us-west-004.example" })).toBe("region");
  expect(buildCloudBackup("jianguoyun", { ...fields, endpoint: "https://dav.jianguoyun.com.example/dav/" })).toBe("endpoint");
  expect(buildCloudBackup("infinicloud", { ...fields, endpoint: "https://example.teracloud.jp/dav/" })).toMatchObject({ provider: "webdav" });
  expect(buildCloudBackup("s3", { ...fields, endpoint: "https://storage.example/s3" })).toBe("endpoint");
  expect(buildCloudBackup("webdav", { ...fields, endpoint: "http://127.0.0.1:8080/dav" }))
    .toMatchObject({ endpoint: "http://127.0.0.1:8080/dav/", bucket: "", region: "" });
});

test("first setup estimates on demand and provider switches discard credentials and fields", async () => {
  incrementalBackupStatus.mockImplementation(async () => null);
  const { container, unmount } = await page();
  try {
    expect(estimateBackup).not.toHaveBeenCalled();
    await click(button(container, "Estimate local library"));
    expect(estimateBackup).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("950 MB");
    expect(backupSpace).not.toHaveBeenCalled();
    await click(button(container, "S3 / WebDAV…"));
    const dialog = container.querySelector("dialog")!;
    const provider = dialog.querySelector("select")!;
    await select(provider, "r2");
    await change(input(dialog, "Cloudflare account ID"), "07".repeat(16));
    await change(input(dialog, "Bucket"), "old-bucket");
    await change(input(dialog, "Access Key ID"), "old-account");
    await change(input(dialog, "Secret Access Key"), "old-secret");
    await select(provider, "b2");
    for (const label of ["Bucket", "Access Key ID", "Secret Access Key", "Region"]) expect(input(dialog, label).value).toBe("");
    expect(input(dialog, "Cloudflare account ID")).toBeNull();
    await select(provider, "jianguoyun");
    expect(input(dialog, "Folder URL").value).toBe("https://dav.jianguoyun.com/dav/");
    expect(input(dialog, "App password").value).toBe("");
    expect(dialog.textContent).toContain("Monthly upload reference · 1 GB");
    await click(button(dialog, "Estimate local library"));
    expect(dialog.textContent).toContain("may approach or exceed the reference monthly upload limit");
    expect(saveIncrementalBackup).not.toHaveBeenCalled();
    await change(input(dialog, "Folder URL"), "https://dav.jianguoyun.com/dav/folder");
    await change(input(dialog, "Username"), "fictional");
    await change(input(dialog, "App password"), "test-app-pass");
    await submit(dialog.querySelector("form")!);
    expect(saveIncrementalBackup).toHaveBeenCalledWith(undefined, {
      provider: "webdav", endpoint: "https://dav.jianguoyun.com/dav/folder/", username: "fictional",
      password: "test-app-pass", bucket: "", region: "",
    });
  } finally { await unmount(); }
});

test("the restore dialog lists points from the R2 account without running an estimate or a backup", async () => {
  const { container, unmount } = await render(<RestoreBackupDialog lang="zh" close={() => {}} />);
  try {
    await click(button(container, "S3 / WebDAV…"));
    const dialog = container.querySelector('dialog[aria-label="从云端恢复"]')!;
    await select(dialog.querySelector("select")!, "r2");
    const account = "af".repeat(16);
    await change(input(dialog, "Cloudflare 账号 ID"), account);
    await change(input(dialog, "存储桶"), "fixture-bucket");
    await change(input(dialog, "Access Key ID"), "fixture-account");
    await change(input(dialog, "Secret Access Key"), "fixture-key");
    await submit(dialog.querySelector("form")!);
    expect(listBackupPoints).toHaveBeenCalledWith(undefined, {
      provider: "s3", endpoint: `https://${account}.r2.cloudflarestorage.com`, region: "auto",
      bucket: "fixture-bucket", username: "fixture-account", password: "fixture-key",
    });
    expect(container.querySelector('select[aria-label="恢复点"]')).not.toBeNull();
    expect(estimateBackup).not.toHaveBeenCalled();
    expect(saveIncrementalBackup).not.toHaveBeenCalled();
  } finally { await unmount(); }
});

test("verify tests only the chosen point with the pasted key, then clears the result when the selection changes", async () => {
  const pending = deferred<BackupRecovery>();
  verifyBackupRecovery.mockReturnValueOnce(pending.promise);
  listBackupPoints.mockResolvedValueOnce([
    { id: "other", sealed: false, created_at: "2026-01-02T12:00:00Z" },
    { id: "chosen", sealed: true, created_at: "2026-01-01T10:00:00Z" },
  ]);
  const { container, unmount } = await page();
  try {
    await click(button(container, "Verify…"));
    const dialog = container.querySelector('dialog[aria-label="Verify backup"]')!;
    expect(dialog.textContent).toContain("without changing your records");
    expect(button(dialog, "Restore")).toBeUndefined();
    expect(button(dialog, "Verify")?.disabled).toBe(true);
    await click(button(dialog, "Choose backup folder…"));
    expect(dialog.textContent).toContain("A synced folder may download files");
    const points = dialog.querySelector<HTMLSelectElement>('select[aria-label="Restore point"]')!;
    await select(points, "1");
    const type = dialog.querySelector<HTMLSelectElement>('select[aria-label="Key type"]')!;
    expect(type.value).toBe("sealed");
    const key = input(dialog, "Paste key");
    expect(button(dialog, "Save media as…")).toBeUndefined();
    await act(async () => {
      const props = Object.keys(key).find(name => name.startsWith("__reactProps"))!;
      Reflect.get(key, props).onPaste({ preventDefault() {}, clipboardData: { getData: () => "first\r\nsecond\n" } });
    });
    expect(verifyBackupRecovery).not.toHaveBeenCalled();
    await click(button(dialog, "Verify"));
    expect(verifyBackupRecovery).toHaveBeenCalledWith({ folder: localPath, cloud: undefined, point: "chosen", format: "sealed", secret: "first second" });
    expect(key.value).toBe("");
    expect(key.disabled && points.disabled && type.disabled && button(dialog, "Close")?.disabled).toBe(true);
    pending.resolve(recovery.local as BackupRecovery);
    await settle();
    expect(dialog.textContent).toContain("1,234 records");
    expect(dialog.textContent).toContain("deletion log");
    expect(dialog.textContent).toContain("Verified every listed file (1 recording, 1 screenshot)");
    expect(dialog.textContent).toContain("1 recording wasn’t fully backed up.");
    await select(type, "database");
    expect(dialog.textContent).not.toContain("Key verified");
    await change(key, "old");
    verifyBackupRecovery.mockRejectedValueOnce("backup_cut_unverified");
    await click(button(dialog, "Verify"));
    expect(dialog.textContent).toContain("Cannot verify deleted segments");
    expect(key.value).toBe("");
    await change(key, "again");
    expect(dialog.textContent).not.toContain("Cannot verify");
    verifyBackupRecovery.mockResolvedValueOnce(recovery.damaged_media as BackupRecovery);
    await click(button(dialog, "Verify"));
    expect(dialog.textContent).toContain("1 record in a temporary library");
    expect(dialog.textContent).toContain("Media verification failed");
    await select(points, "0");
    expect(dialog.textContent).not.toContain("Key verified");
    expect(dialog.textContent).not.toContain("Media verification failed");
    await change(key, "wrong");
    verifyBackupRecovery.mockResolvedValueOnce({ ...recovery.local, key_verified: false } as BackupRecovery);
    await click(button(dialog, "Verify"));
    expect(dialog.textContent).toContain("This key cannot open the backup");
    expect(restoreLocalBackup).not.toHaveBeenCalled();
    expect(extractBackupMedia).not.toHaveBeenCalled();
    await click(button(dialog, "Close"));
    expect(container.querySelector("dialog")).toBeNull();
  } finally { await unmount(); }
});

test("cloud verification explains traffic before listing and waits for Verify before downloading text", async () => {
  const { container, unmount } = await render(<RestoreBackupDialog lang="zh" verifyOnly close={() => {}} />);
  try {
    await click(button(container, "S3 / WebDAV…"));
    const dialog = container.querySelector('dialog[aria-label="选择云端备份"]')!;
    expect(dialog.textContent).toContain("可能产生流量费");
    await select(dialog.querySelector("select")!, "webdav");
    await change(input(dialog, "文件夹地址"), "https://example.invalid/dav/");
    await change(input(dialog, "用户名"), "fixture");
    await change(input(dialog, "应用密码"), "fixture-pass");
    expect(listBackupPoints).not.toHaveBeenCalled();
    await submit(dialog.querySelector("form")!);
    expect(listBackupPoints).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain("完整文字库、清单和删除记录");
    expect(container.textContent).toContain("不会下载录音和截图");
    expect(container.textContent).not.toContain("网盘同步");
    await change(input(container, "粘贴密钥"), "fixture-key");
    expect(verifyBackupRecovery).not.toHaveBeenCalled();
    verifyBackupRecovery.mockResolvedValueOnce(recovery.cloud as BackupRecovery);
    await click(button(container, "验证"));
    expect(verifyBackupRecovery).toHaveBeenCalledWith({
      folder: undefined, cloud: listBackupPoints.mock.calls[0]![1], point: "test-point", format: "database", secret: "fixture-key",
    });
    expect(container.textContent).toContain("云端没有已同步的片段删除记录");
    expect(container.textContent).toContain("仅核对清单（1 段录音、0 张截图），未下载或验证素材文件");
    expect(container.textContent).not.toContain("已逐个验证");
    expect(restoreLocalBackup).not.toHaveBeenCalled();
    expect(extractBackupMedia).not.toHaveBeenCalled();
    expect(saveIncrementalBackup).not.toHaveBeenCalled();
    listBackupPoints.mockResolvedValueOnce([{ id: null, sealed: false, created_at: "2026-01-01T12:00:00Z" }]);
    await click(button(container, "选择备份文件夹…"));
    expect(container.textContent).not.toContain("密钥可用");
    expect(container.textContent).not.toContain("网盘同步");
    await change(input(container, "粘贴密钥"), "legacy-key");
    verifyBackupRecovery.mockResolvedValueOnce(recovery.legacy as BackupRecovery);
    await click(button(container, "验证"));
    expect(verifyBackupRecovery).toHaveBeenLastCalledWith({
      folder: localPath, cloud: undefined, point: null, format: "database", secret: "legacy-key",
    });
    expect(container.textContent).toContain("0 条文字记录");
    expect(container.textContent).toContain("无法确认备份后");
    expect(container.textContent).toContain("不含录音或截图");
  } finally { await unmount(); }
});

test("changing the retention count discards a late preview and requires confirmation of a fresh plan", async () => {
  const late = deferred<BackupSpace>();
  backupSpace.mockReturnValueOnce(late.promise);
  const { container, unmount } = await page();
  try {
    await click(button(container, "Manage space…"));
    const dialog = container.querySelector("dialog")!;
    const keep = input(dialog, "Recent backups to keep");
    expect(keep.value).toBe("3");
    expect(backupSpace).not.toHaveBeenCalled();
    await submit(dialog.querySelector("form")!);
    expect(backupSpace).toHaveBeenCalledWith(3);
    await change(keep, "100001");
    expect(button(dialog, "Check space")?.disabled).toBe(true);
    await change(keep, "4");
    await submit(dialog.querySelector("form")!);
    expect(backupSpace).toHaveBeenLastCalledWith(4);
    late.resolve(space(3));
    await settle();
    expect(dialog.textContent).toContain("Delete 2 older backups");
    expect(dialog.textContent).not.toContain("Delete 3 older backups");
    await click(button(dialog, "Delete older backups…"));
    const confirm = container.querySelector('dialog[aria-label="Delete older backups?"]')!;
    expect(confirm.textContent).toContain("2 older backups");
    expect(confirm.textContent).toContain("700 MB");
    expect(confirm.textContent).toContain("permanently lost");
    expect(pruneBackup).not.toHaveBeenCalled();
    await click(button(confirm, "Delete older backups"));
    expect(pruneBackup).toHaveBeenCalledWith(4, plan);
    expect(dialog.textContent).toContain("Cleanup was incomplete. Check backup space again.");
    expect(button(dialog, "Delete older backups…")).toBeUndefined();
    await click(button(dialog, "Close"));
    await click(button(container, "Manage space…"));
    expect(input(container.querySelector("dialog")!, "Recent backups to keep").value).toBe("3");
  } finally { await unmount(); }
});

test("space management discards the previous preview when the configured target changes", async () => {
  const { container, unmount } = await page();
  try {
    await click(button(container, "Manage space…"));
    await submit(container.querySelector("dialog form")!);
    expect(button(container, "Delete older backups…")).toBeDefined();
    incrementalBackupStatus.mockImplementation(async () => ({ path: cloudPath, cloud: true }));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(container.querySelector("dialog")).toBeNull();
    expect(backupSpace).toHaveBeenCalledTimes(1);
    await click(button(container, "Manage space…"));
    expect(container.querySelector("dialog")!.textContent).toContain(cloudPath);
    expect(button(container, "Delete older backups…")).toBeUndefined();
    expect(pruneBackup).not.toHaveBeenCalled();
  } finally { await unmount(); }
});

test("a changed plan, an empty preview and missing plan cannot trigger cleanup", async () => {
  const { container, unmount } = await page();
  try {
    await click(button(container, "Manage space…"));
    const dialog = container.querySelector("dialog")!;
    const form = dialog.querySelector("form")!;
    pruneBackup.mockRejectedValueOnce("backup_plan_changed");
    await submit(form);
    await click(button(dialog, "Delete older backups…"));
    await click(button(container.querySelector('dialog[aria-label="Delete older backups?"]')!, "Delete older backups"));
    expect(dialog.textContent).toContain("Check backup space again.");
    expect(button(container, "Delete older backups…")).toBeUndefined();
    await change(input(dialog, "Recent backups to keep"), "6");
    await submit(form);
    expect(dialog.textContent).toContain("There are no older backups to remove.");
    expect(button(container, "Delete older backups…")).toBeUndefined();
    backupSpace.mockResolvedValueOnce({ ...space(6), plan, reclaimable_bytes: 100_000_000 });
    await submit(form);
    expect(button(container, "Remove leftover files…")).toBeDefined();
    await click(button(dialog, "Remove leftover files…"));
    const leftovers = container.querySelector('dialog[aria-label="Remove leftover files?"]')!;
    expect(leftovers.textContent).toContain("(0 backups)");
    await click(button(leftovers, "Cancel"));
    backupSpace.mockResolvedValueOnce({ ...space(3), plan: null });
    await change(input(dialog, "Recent backups to keep"), "3");
    await submit(form);
    expect(dialog.textContent).toContain("can’t safely clean up");
    expect(button(container, "Delete older backups…")).toBeUndefined();
    expect(pruneBackup).toHaveBeenCalledTimes(1);
  } finally { await unmount(); }
});
