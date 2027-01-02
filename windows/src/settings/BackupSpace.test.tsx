import { test, expect } from "bun:test";
import fixture from "../../../schema/fixtures/backup-providers.json";
import cleanup from "../../../schema/fixtures/backup-cleanup.json";
import retained from "../../../schema/fixtures/backup-archive-space.json";
import type { BackupSpace, CloudBackup } from "../api";
import { backupPresets, buildCloudBackup, emptyBackupFields, type BackupPreset } from "./backupProviders";
import { backupRetention, cleanupPlan, cleanupReceipt, retentionCount } from "./backupCleanup";

test("provider presets and retention agree with the shared fixture", () => {
  expect(backupRetention).toEqual(fixture.retention);
  for (const { id, ...preset } of fixture.presets) expect(backupPresets[id as BackupPreset]).toEqual(preset);

  const account = "ab".repeat(16);
  const region = "us-west-004";
  const urls = {
    r2: { account },
    b2: { region },
    infinicloud: { endpoint: "https://example.infini-cloud.net/dav/my-backup" },
    jianguoyun: { endpoint: "https://dav.jianguoyun.com/dav/folder" },
    pan123: { endpoint: "https://webdav.123pan.cn/webdav/backup" },
  };
  for (const preset of fixture.presets) {
    const id = preset.id as keyof typeof urls;
    const fields = {
      ...emptyBackupFields(id),
      username: "fixture",
      password: "synthetic",
      bucket: "backup-fixture",
      ...urls[id],
    };
    const target = buildCloudBackup(id, fields) as CloudBackup;
    expect(target.provider).toBe(preset.provider);
    expect(target.region).toBe(preset.region.replace("{region}", region));
    expect(target.endpoint).toBe(
      id === "infinicloud" || id === "jianguoyun" || id === "pan123"
        ? urls[id].endpoint + "/"
        : preset.endpoint.replace("{account}", account).replace("{region}", region),
    );
  }
  const fields = { ...emptyBackupFields("s3"), username: "fixture", password: "synthetic", bucket: "backup-fixture" };
  expect(buildCloudBackup("r2", { ...fields, account: account + ".example" })).toBe("account");
  expect(buildCloudBackup("b2", { ...fields, region: "us-west-004.example" })).toBe("region");
  expect(buildCloudBackup("jianguoyun", { ...fields, endpoint: "https://dav.jianguoyun.com.example/dav/" })).toBe(
    "endpoint",
  );
  expect(buildCloudBackup("infinicloud", { ...fields, endpoint: "https://example.teracloud.jp/dav/" })).toMatchObject({
    provider: "webdav",
  });
  expect(buildCloudBackup("s3", { ...fields, endpoint: "https://storage.example/s3" })).toBe("endpoint");
  expect(buildCloudBackup("webdav", { ...fields, endpoint: "http://127.0.0.1:8080/dav" })).toMatchObject({
    endpoint: "http://127.0.0.1:8080/dav/",
    bucket: "",
    region: "",
  });
});

test("123 Cloud Drive accepts only the WebDAV root and its subfolders on the HTTPS service", () => {
  const fields = { ...emptyBackupFields("pan123"), username: "fixture", password: "synthetic" };
  const root = "https://webdav.123pan.cn/webdav/";
  const build = (endpoint: string) => buildCloudBackup("pan123", { ...fields, endpoint });
  expect(fields.endpoint).toBe(root);
  expect(build(root)).toMatchObject({ provider: "webdav", endpoint: root });
  expect(build(root.slice(0, -1))).toMatchObject({ endpoint: root });
  expect(build("https://WEBDAV.123PAN.CN:443/webdav/备份/my files")).toMatchObject({
    endpoint: root + encodeURIComponent("备份") + "/my%20files/",
  });
  for (const address of [
    "http://webdav.123pan.cn/webdav/",
    "https://webdav.123pan.cn:444/webdav/",
    "https://webdav.123pan.cn.example/webdav/",
    "https://webdav.123pan.cn@example.com/webdav/",
    "https://example.com@webdav.123pan.cn/webdav/",
    "https://%77ebdav.123pan.cn/webdav/",
    "https://webdav.123pan.cn/webdav-other/",
    "https://webdav.123pan.cn/other/../webdav/",
    root + "a/../b", root + "%2e%2e/", root + "a%2Fb/", root + "a%5Cb/", root + "%00",
    root + "bad%", root + "a?query", root + "a#fragment",
  ]) expect(build(address), address).toBe("endpoint");
});

test("preview must be complete, consistent and tied to the exact retention count", () => {
  const token = "0af7".repeat(16);
  const preview: BackupSpace = {
    keep: 3,
    points: 6,
    removable_points: 3,
    plan: token,
    used_bytes: 500,
    estimated_bytes: 100,
    reclaimable_bytes: 250,
    limit_bytes: null,
    monthly_upload_bytes: null,
    warning: null,
  };
  expect(cleanupPlan("3", preview)).toBe(token);
  for (const input of ["", "1.1", "0", "-15", "100001", "3e1", " 3", "x"]) {
    expect(retentionCount(input)).toBeUndefined();
    expect(cleanupPlan(input, preview)).toBeUndefined();
  }
  expect(cleanupPlan("2", preview)).toBeUndefined();
  for (const patch of [
    { plan: null },
    { plan: "broken" },
    { plan: "z".repeat(64) },
    { points: 0 },
    { reclaimable_bytes: -1 },
    { removable_points: 4 },
    { points: 3, removable_points: 0, reclaimable_bytes: 0 },
  ])
    expect(cleanupPlan("3", { ...preview, ...patch })).toBeUndefined();
  expect(cleanupPlan("3", { ...preview, points: 3, removable_points: 0 })).toBe(token);
});

test("one extra archived point must be explicitly accounted for outside the recent backups", () => {
  const keep = String(retained.keep);
  expect(cleanupPlan(keep, retained)).toBe(retained.plan);
  expect(cleanupPlan("2", retained)).toBeUndefined();
  expect(cleanupPlan(keep, { ...retained, extra_archive_point: false })).toBeUndefined();
  expect(cleanupPlan(keep, { ...retained, reclaimable_bytes: 0 })).toBeUndefined();
  expect(cleanupPlan(keep, { ...retained, removable_points: 3 })).toBeUndefined();
  expect(cleanupPlan(keep, { ...retained, removable_points: 1 })).toBeUndefined();
  expect(cleanupPlan(keep, { ...retained, points: 1, removable_points: 0 })).toBeUndefined();
  expect(cleanupPlan(keep, { ...retained, points: 2, removable_points: 0, reclaimable_bytes: 0 })).toBeUndefined();
  expect(cleanupPlan(keep, { ...retained, points: 2, removable_points: 0 })).toBe(retained.plan);
});

test("cleanup reports only confirmed progress, even when retrying leftover files", () => {
  expect(cleanupReceipt(cleanup.partial, "en")).toContain(
    "Removed 2 backups (350 MB of files deleted). Cleanup was incomplete.",
  );
  expect(cleanupReceipt(cleanup.partial_leftovers, "zh")).toContain("已清理 42 MB 的剩余文件。 部分清理未完成");
  expect(cleanupReceipt(cleanup.unconfirmed, "zh")).toBe("部分清理未完成，请重新检查备份空间。");
  expect(cleanupReceipt(cleanup.leftovers, "zh")).toBe("已清理 58 MB 的剩余文件。");
  expect(cleanupReceipt(cleanup.complete, "en")).toBe("Removed 1 backup (125 MB of files deleted).");
});
