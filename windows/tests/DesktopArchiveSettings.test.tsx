import { expect, open, test } from "nsh/test";
import samples from "../../schema/fixtures/desktop-archive-settings.json";
import type { ArchiveStatus, IncrementalBackupState } from "../src/api";

const location = "D:/Fiction/Cloud Drive/Tacit Backups";
const drive: IncrementalBackupState = {
  path: location, drive: true, include_media: true, store: "sample",
  last: { created_at: "2026-11-13T07:15:00.000Z", records: 71, media: { recordings: 2, frames: 1, pending: 0 } },
};
const unset: ArchiveStatus = { ...samples.status.reply, target: "drive" };
const saved: ArchiveStatus = { ...samples.enable.reply, target: "drive", recordings: 3, frames: 1, saved_at: samples.check.reply.saved_at };

async function setup(options: {
  profile?: IncrementalBackupState | null; initial?: ArchiveStatus | null; mac?: boolean; english?: boolean; remote?: boolean;
  receipt?: Partial<ArchiveStatus>; pending?: boolean; statusError?: boolean; checkError?: boolean; stale?: boolean;
} = {}) {
  const app = await open("./DesktopArchiveSettings.tsx", {
    platform: options.mac ? "macos" : "windows", width: 660, height: 600,
    host: { params: { profile: drive, initial: unset, trace: true, ...options } },
  });
  return { app, text: () => app.texts().join(" "), calls: () => app.texts("id:calls").join("") };
}

for (const platform of ["windows", "macos"] as const) {
  test(platform + " keeps both archive consent controls inside a short window with a long path", async () => {
    const width = 440, height = 440;
    const profile = { ...drive, path: location + "/Selected projects".repeat(12) + "/Backups" };
    const app = await open("./DesktopArchiveSettings.tsx", { platform, width, height,
      host: { params: { mac: platform === "macos", english: true, profile, initial: unset } } });
    await app.waitFor("id:archive-enable");
    await app.press("id:archive-enable");
    await app.waitFor("id:archive-confirm-enable");
    for (const control of ["Cancel", "id:archive-confirm-enable"]) {
      const box = app.layout(control)!;
      expect(box.height).toBeGreaterThan(18);
      expect(box.y + box.height).toBeLessThanOrEqual(height - 8);
      expect(box.x + box.width).toBeLessThanOrEqual(width - 8);
    }
    await app.press("Cancel");
    await app.waitFor("id:archive-enable");
  });
}

test("only consent enables an archive, an ordinary backup saves it and a separate check shows the actual batch", async () => {
  const { app, text, calls } = await setup();
  await app.waitFor("id:archive-enable");
  await app.press("id:archive-enable");
  for (const part of [location, "私密记录", "本机仍有", "本机保留天数不变", "主动删除", "剪掉", "撤回", "获准加入网盘备份",
    "各自开启长期保存", "旧版本和离线副本", "不会从旧备份补回", "网盘客户端", "完整密钥备份", "停止后保留"]) expect(text()).toContain(part);
  expect(text()).not.toContain(unset.plan);
  await app.keyboard.press("Escape");
  expect(calls()).not.toContain("enable");
  await app.press("id:archive-enable");
  await app.press("id:archive-confirm-enable");
  await app.waitFor("已开启，从下次备份开始保存。");
  expect(app.layout("id:archive-check")).toBeNull();
  expect(calls()).toBe("status enable");
  await app.press("id:backup-now");
  await app.waitFor("id:archive-check");
  expect(text()).toContain("尚未核验");
  await app.press("id:archive-check");
  await app.waitUntil(() => text().includes("共 7 个文件，本批核验 2 个，均通过"));
  expect(text()).toContain("核验下一批");
  expect(text()).toContain("文件夹 ·");
  expect(text()).toContain("3 段录音、1 张截图");
  for (const part of ["已核验全部", "已上传", "云端已核验", "自动清理空间", saved.plan]) expect(text()).not.toContain(part);
  await app.press("id:archive-disable");
  await app.waitFor("id:archive-confirm-disable");
  expect(text()).toContain("各台设备上重新确认");
  expect(text()).toContain("时间线将停止从档案回听");
  await app.keyboard.press("Escape");
  expect(calls()).not.toContain("stop");
  await app.press("id:archive-disable");
  await app.press("id:archive-confirm-disable");
  await app.waitFor("已停止长期保存和档案回听。已有副本保留，自动备份继续。");
  expect(app.layout("id:backup-now")).not.toBeNull();
  expect(calls()).toBe("status enable save status check stop");
});

test("an older or incomplete backup and a linked computer have no archive controls", async () => {
  for (const profile of [null, { path: "Text" }, { ...drive, media_scope: "audio" as const },
      { ...drive, media_scope: "frames" as const }, drive]) {
    const { app, text, calls } = await setup({ profile, initial: null });
    await app.waitFor("id:backup-folder");
    expect(text()).not.toContain("长期保存");
    if (profile !== drive) expect(calls()).toBe("none");
  }
  const { app, calls } = await setup({ mac: true, remote: true });
  await app.waitFor("id:linked-recordings");
  expect(calls()).toBe("none");
  expect(app.layout("id:archive-enable")).toBeNull();
});

test("a plan change while reviewing consent cannot opt in a replacement on the same drive", async () => {
  const { app, calls } = await setup();
  await app.waitFor("id:archive-enable");
  await app.press("id:archive-enable");
  await app.keyboard.press("alt+p");
  await app.waitFor("备份位置或授权已变化，请重新核对。");
  expect(app.enabled("id:archive-confirm-enable")).toBe(false);
  await app.keyboard.press("Escape");
  expect(calls()).not.toContain("enable");
});

test("a different destination between the two reads is rejected even before calling enable", async () => {
  const { app, calls, text } = await setup();
  await app.waitFor("id:archive-enable");
  await app.press("id:archive-enable");
  await app.keyboard.press("alt+m");
  await app.press("id:archive-confirm-enable");
  await app.waitFor("备份位置或授权已变化，请重新核对。");
  await app.waitUntil(() => text().includes("D:/Fiction/Replacement"));
  expect(calls()).not.toContain("enable");
});

test("offline stop is independent of cloud reads and never erases earlier copies", async () => {
  const { app, calls, text } = await setup({ mac: true,
    profile: { ...drive, error: "backup_destination_unavailable" },
    initial: { ...saved, eligible: false, issue: "unavailable" },
  });
  await app.waitFor("id:archive-disable");
  expect(text()).toContain("暂时无法访问保存位置");
  await app.press("id:archive-disable");
  await app.press("id:archive-confirm-disable");
  await app.waitFor("id:archive-enable");
  expect(text()).toContain("已有副本保留");
  expect(calls()).toBe("status stop");
});

test("Mac and Windows distinguish direct storage from a drive folder and fit the English confirmation", async () => {
  for (const target of ["cloud", "folder", "drive"] as const) {
    const path = target === "cloud" ? "S3 · storage.example" : target === "drive" ? location : "/Volumes/Sample/Backups";
    const { app, text } = await setup({ mac: target === "folder", english: true,
      profile: { path, cloud: target === "cloud", drive: target === "drive", include_media: true },
      initial: { ...unset, target },
    });
    await app.waitFor("id:archive-enable");
    await app.setViewport(440, 470);
    await app.press("id:archive-enable");
    await app.waitFor("id:archive-confirm-enable");
    expect(text()).toContain(path);
    expect(text()).toContain("private records");
    if (target === "drive") {
      for (const phrase of ["each device for drive backups", "opt in on that device", "your drive app"])
        expect(text()).toContain(phrase);
    } else expect(text()).not.toContain("your drive app");
    for (const id of ["archive-confirm", "archive-key-notice", "archive-confirm-enable"]) {
      const rect = app.layout("id:" + id)!;
      expect(rect.clipped).toBe(false);
      expect(rect.x + rect.width).toBeLessThanOrEqual(440);
      expect(rect.y + rect.height).toBeLessThanOrEqual(470);
    }
    await app.press("id:archive-confirm-enable");
    await app.waitFor("On. Long-term storage starts with the next backup.");
  }
});

test("a pending verification acknowledges the action and never starts a second backup or check", async () => {
  const { app, calls, text } = await setup({ initial: saved, pending: true, receipt: { checked: 7 } });
  await app.waitFor("id:archive-check");
  await app.press("id:archive-check");
  await app.waitFor("正在读回核验…");
  for (const id of ["archive-check", "backup-now", "manage-space", "backup-drive"]) {
    expect(app.enabled("id:" + id)).toBe(false);
  }
  await app.keyboard.press("alt+v");
  await app.waitUntil(() => text().includes("已核验全部 7 个文件"));
  expect(calls()).toBe("status check");
});

test("a failed read-back cannot leave a previous successful result on screen", async () => {
  const checked = { ...saved, checked_at: samples.check.reply.checked_at, checked: 7, total: 7 };
  const { app, text } = await setup({ initial: checked, checkError: true });
  await app.waitFor("id:archive-check");
  expect(text()).toContain("已核验全部 7 个文件");
  await app.press("id:archive-check");
  await app.waitUntil(() => text().includes("文件可能缺失或损坏"));
  expect(text()).not.toContain("已核验全部");
  expect(app.enabled("id:archive-check")).toBe(true);
  expect(app.enabled("id:archive-disable")).toBe(true);
});

test("the archive receipt must describe a successful current batch, not an older or malformed result", async () => {
  for (const receipt of [{ checked: 9 }, { checked: -1 }, { checked_at: "" }, { checked_at: "2026-09-20T09:00:00Z" }]) {
    const { app, text } = await setup({ initial: saved, receipt });
    await app.waitFor("id:archive-check");
    await app.press("id:archive-check");
    await app.waitFor("暂时无法确认核验结果，请重试。");
    expect(text()).not.toContain("本批核验");
    expect(text()).not.toContain("已核验全部");
  }
});

test("a read error can be retried and a stale write is never retried with a new plan", async () => {
  const { app, calls, text } = await setup({ statusError: true, stale: true });
  await app.waitFor("id:archive-retry");
  expect(app.layout("id:archive-enable")).toBeNull();
  await app.press("id:archive-retry");
  await app.waitFor("id:archive-enable");
  await app.press("id:archive-enable");
  await app.press("id:archive-confirm-enable");
  await app.waitFor("备份位置或授权已变化，请重新核对。");
  expect(text()).not.toContain("检查空间");
  expect(calls().split(" ").filter(v => v === "enable")).toHaveLength(1);
  expect(app.layout("id:archive-disable")).toBeNull();
});

test("verification will not read a new destination that has replaced the displayed folder", async () => {
  const { app, calls, text } = await setup({ initial: saved });
  await app.waitFor("id:archive-check");
  await app.keyboard.press("alt+m");
  await app.press("id:archive-check");
  await app.waitFor("备份位置或授权已变化，请重新核对。");
  await app.waitUntil(() => text().includes("D:/Fiction/Replacement"));
  expect(calls()).not.toContain("check");
});

test("malformed status, ineligible plans and a damaged archive do not imply a verified copy", async () => {
  const malformed = await setup({ initial: { ...unset, plan: samples.invalidPlans[3] } });
  await malformed.app.waitFor("id:archive-retry");
  expect(malformed.app.layout("id:archive-enable")).toBeNull();
  const ineligible = await setup({ initial: { ...unset, eligible: false, issue: "changed" } });
  await ineligible.app.waitUntil(() => ineligible.calls() === "status");
  expect(ineligible.text()).not.toContain("长期保存");
  expect(ineligible.text()).not.toContain("备份位置或授权已变化");
  for (const issue of ["incomplete", "failed"] as const) {
    const { app, text } = await setup({ initial: saved, receipt: { issue, checked: 7 } });
    await app.waitFor("id:archive-check");
    await app.press("id:archive-check");
    await app.waitUntil(() => text().includes(issue === "incomplete" ? "部分资料不完整" : "文件可能缺失或损坏"));
    expect(text()).not.toContain("已核验全部");
    expect(text()).not.toContain("尚未核验");
    expect(app.enabled("id:archive-disable")).toBe(true);
  }
});
