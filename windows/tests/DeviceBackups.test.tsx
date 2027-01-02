import { test, open, expect } from "nsh/test";

test("linked desktop keeps uploaded text distinct from phone and local recordings", async () => {
  const a = await open("./DeviceBackups.tsx", { platform: "windows", width: 700, height: 820 });
  await a.waitFor("id:backup-devices");
  const text = a.texts().join("");
  expect(text).toContain("主电脑的文字备份");
  expect(text).toContain("写入网盘文件夹");
  expect(text).toContain("21 条文字");
  expect(text).toContain("主电脑现在有 33 条，请再备份一次");
  expect(text).not.toContain("上次电脑备份含 33 条文字");
  expect(text).toContain("未收录这台设备的文字");
  expect(text).toContain("手机备份含录音");
  expect(text).toContain("手机自动备份未开启");
  expect(text).toContain("无法确认手机原声");
  expect(text).not.toContain("工具设备");
  expect(a.layout("id:copy-backup-keys")).toBeNull();
  expect(a.layout("id:backup-now")).toBeNull();
  await a.press("English");
  expect(a.texts().join("")).toContain("21 records");
  await a.press("offline");
  expect(a.texts().join("")).not.toContain("21 records");
  expect(a.texts().join("")).toContain("Check Automatic Backup");
});

test("a viewer can check its own text, without management access or an audio grant", async () => {
  const a = await open("./DeviceBackups.tsx", { platform: "macos", width: 700, height: 820 });
  await a.waitFor("id:backup-devices");
  await a.press("view only");
  await a.waitFor("如需备份原声，请先在主电脑的“自动备份 › 其他设备”中允许这台电脑加入。");
  expect(a.texts().join("")).toContain("上次电脑备份含 12 条文字。");
  expect(a.texts().join("")).toContain("备份到云端");
  expect(a.texts().join("")).not.toContain("手机甲");
  expect(a.layout("id:backup-devices")).toBeNull();
  expect(a.layout("id:linked-copy")).toBeNull();
  await a.press("offline");
  expect(a.texts().join("")).not.toContain("含 12 条文字");
});

for (const platform of ["macos", "windows"] as const) {
  test(platform + " requires confirmation on this recorder and keeps text sync after stopping", async () => {
    const a = await open("./DeviceBackups.tsx", {
      platform, width: 730, height: 920, host: { params: { mac: platform === "macos" } },
    });
    await a.waitFor("id:linked-copy");
    expect(a.texts().join("")).toContain("这台电脑的原声");
    expect(a.layout("id:linked-enable")).toBeNull();
    expect(a.layout("id:linked-run")).toBeNull();
    await a.press("id:linked-copy");
    await a.waitFor("id:linked-enable");
    expect(a.texts().join("")).toContain("含私密录音");
    expect(a.texts().join("")).toContain("替换上次的文件");
    await a.press("id:linked-enable");
    await a.waitFor("id:linked-run");
    expect(a.texts().join("")).toContain("3 段录音");
    expect(a.layout("id:linked-archive")).toBeNull();
    expect(a.texts().join("")).toContain("2 段未纳入");
    expect(a.texts().join("")).toContain("Tacit Backups/Devices/Computer-f13c70b4.tacit-backup");
    await a.press("id:linked-stop");
    await a.waitFor("id:confirm");
    expect(a.texts().join("")).toContain("文字同步不受影响");
    await a.press("id:confirm");
    await a.waitFor("复制录音恢复密钥");
    expect(a.layout("id:linked-run")).toBeNull();
    expect(a.layout("id:linked-enable")).toBeNull();
    expect(a.texts().join("")).toContain("21 条文字");
  });

  test(platform + " archives only after separate confirmation and can stop while offline", async () => {
    const a = await open("./DeviceBackups.tsx", {
      platform, width: 655, height: 640, host: { params: { mac: platform === "macos", archive: true } },
    });
    await a.waitFor("id:linked-copy");
    expect(a.layout("id:linked-archive")).toBeNull();
    await a.press("id:linked-copy");
    await a.waitFor("id:linked-enable");
    await a.press("id:linked-enable");
    await a.waitFor("id:linked-archive");
    expect(a.texts().join("")).toContain("每场录音单独保存");
    await a.press("id:linked-archive");
    await a.waitFor("id:confirm");
    const message = a.texts().join("");
    expect(message).toContain("含私密录音");
    expect(message).toContain("同一把录音恢复密钥");
    expect(message).toContain("不会清除已写入的文件");
    expect(message).toContain("仍可另存后来删掉的原声");
    await a.press("取消");
    expect(a.texts().join("")).not.toContain(".archive");
    await a.press("id:linked-archive");
    await a.waitFor("id:confirm");
    await a.press("id:confirm");
    await a.waitUntil(() => a.texts().join("").includes("上次新增 2 场"));
    expect(a.texts().join("")).toContain("这台电脑的录音恢复密钥");
    expect(a.texts().join("")).toContain("每次成功后替换上次的文件");
    expect(a.texts().join("")).toContain("Computer-f13c70b4.archive");
    await a.press("English");
    expect(a.texts().join("")).toContain("Last added 2 recordings");
    await a.press("offline");
    await a.waitFor("id:linked-archive");
    await a.press("id:linked-archive");
    await a.waitFor("id:linked-archive", { state: "gone" });
    expect(a.layout("id:linked-stop")).not.toBeNull();
    expect(a.texts().join("")).toContain("Update daily");
  });

  test(platform + " lets the owner copy an existing key after only an archive succeeded and the grant ended", async () => {
    const a = await open("./DeviceBackups.tsx", {
      platform, width: 655, height: 640, host: { params: { mac: platform === "macos", archiveOnly: true } },
    });
    await a.waitFor("id:linked-copy");
    await a.press("id:linked-copy");
    await a.waitFor("已复制密钥");
    expect(a.layout("id:linked-enable")).toBeNull();
    expect(a.layout("id:linked-archive")).toBeNull();
  });

  test(platform + " an in-progress archive stays stoppable separately from the rolling file", async () => {
    const a = await open("./DeviceBackups.tsx", {
      platform, width: 730, height: 920, host: { params: { mac: platform === "macos", archive: true, stalled: true } },
    });
    await a.waitFor("id:linked-copy");
    await a.press("id:linked-copy");
    await a.waitFor("id:linked-enable");
    await a.press("id:linked-enable");
    await a.waitFor("id:linked-archive");
    await a.press("id:linked-archive");
    await a.waitFor("id:confirm");
    await a.press("id:confirm");
    await a.waitFor("正在逐场加密并发送录音…");
    await a.press("id:linked-archive");
    await a.waitFor("id:linked-run");
    expect(a.texts().join("")).not.toContain(".archive");
    expect(a.texts().join("")).toContain("每天更新");
  });

  test(platform + " can stop an ongoing recording transfer from the background", async () => {
    const a = await open("./DeviceBackups.tsx", { platform, width: 730, height: 920,
      host: { params: { mac: platform === "macos", background: platform === "macos" ? "busy" : "backup_busy" } } });
    await a.waitFor("id:linked-stop");
    expect(a.texts().join("")).toContain("备份正在进行");
    expect(a.layout("id:linked-enable")).toBeNull();
    expect(a.layout("id:linked-run")).toBeNull();
    await a.press("id:linked-stop");
    await a.waitFor("id:confirm");
    await a.press("id:confirm");
    await a.waitFor("id:linked-copy");
    expect(a.layout("id:linked-stop")).toBeNull();
  });
}
