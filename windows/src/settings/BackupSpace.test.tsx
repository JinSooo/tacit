import fixture from "../../../schema/fixtures/backup-providers.json";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import type { BackupSpace, CloudBackup, IncrementalBackupState } from "../api";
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
const listBackupPoints = mock(async (_folder?: string, _target?: CloudBackup) => [
  { id: "test-point", sealed: false, created_at: "2026-01-01T08:00:00Z" },
]);

mock.module("../api", () => ({
  native: true,
  hubRequest: async () => { throw new Error("not part of this test"); },
  auditTarget: async () => null,
  RequestError: class extends Error {},
  api: {
    incrementalBackupStatus, estimateBackup, backupSpace, pruneBackup, saveIncrementalBackup, listBackupPoints,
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
  for (const spy of [estimateBackup, backupSpace, pruneBackup, saveIncrementalBackup]) spy.mockClear();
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
