import { test, open, expect } from "nsh/test";

const view = { platform: "windows", width: 730, height: 555 } as const;

test("only a playable original with its own timed source can be kept, cancel restores the original deadline", async () => {
  const a = await open("./RecordingRetention.tsx", view);
  await a.waitFor("id:recording-retention");
  expect(a.texts()).toContain("保留原声 · 14:00:00");
  expect(a.texts()).toContain("read first first-rev");
  await a.press("id:recording-retention");
  await a.waitFor("id:retention-save");
  expect(a.texts().join(" ")).toContain("完整录音");
  expect(a.texts().join(" ")).toContain("其他录音不受影响");
  expect(a.texts().join(" ")).toContain("其余部分继续保留");
  expect(a.texts().join(" ")).toContain("不会开启上传");
  expect(a.texts()).toContain("no writes");
  await a.press("id:retention-save");
  await a.waitFor("write first first-rev true");
  await a.waitFor("已保留 · 14:00:00");
  await a.press("id:recording-retention");
  await a.waitFor("id:retention-save");
  expect(a.texts().join(" ")).toContain("从录音结束算起的 7 天期限");
  await a.press("id:retention-save");
  await a.waitFor("write first first-rev false");
  await a.waitFor("保留原声 · 14:00:00");
  await a.waitFor("id:play-0");
});

test("stopping from a surviving part explains the scope before acting", async () => {
  const a = await open("./RecordingRetention.tsx", { ...view, host: { params: { past: true, kept: true, remaining: true } } });
  await a.press("id:recording-retention");
  await a.waitFor("id:retention-save");
  expect(a.texts().join(" ")).toContain("2020年2月8日 14:00:00 – 14:00:10");
  expect(a.texts().join(" ")).toContain("所有剩余片段");
  expect(a.texts().join(" ")).toContain("转写文字会保留");
  expect(a.texts()).toContain("no writes");
  await a.press("id:retention-save");
  await a.waitFor("write first first-rev false");
});

test("stopping after expiry withdraws playback while leaving the text visible", async () => {
  const a = await open("./RecordingRetention.tsx", { ...view, host: { params: { past: true, kept: true } } });
  await a.press("id:recording-retention");
  await a.waitFor("id:retention-save");
  expect(a.texts().join(" ")).toContain("录音结束后已超过 7 天");
  expect(a.texts().join(" ")).toContain("转写文字会保留");
  await a.press("id:retention-save");
  await a.waitFor("write first first-rev false");
  await a.waitFor("id:retention-confirmation", { state: "gone" });
  expect(a.layout("id:recording-retention")).toBeNull();
  expect(a.layout("id:play-0")).toBeNull();
  expect(a.texts().join(" ")).toContain("纸样放在桌上");
});

test("a worker lock allows a deliberate retry, never a background write", async () => {
  const a = await open("./RecordingRetention.tsx", { ...view, host: { params: { busy: true } } });
  await a.press("id:recording-retention");
  await a.press("id:retention-save");
  await a.waitFor("正在处理录音，请稍后重试。");
  expect(a.texts()).toContain("no writes");
  await a.press("id:retention-save");
  await a.waitFor("write first first-rev true");
});

test("a choice among recordings never sweeps in an unreferenced neighbour or a second original", async () => {
  const a = await open("./RecordingRetention.tsx", { ...view, host: { params: { multiple: true } } });
  await a.press("id:recording-retention");
  await a.waitUntil(() => !!a.menu());
  const menu = a.menu()!;
  expect(menu).toHaveLength(2);
  expect(menu[1]!.label).toContain("14:00:20");
  await a.chooseMenuItem(menu[1]!.label!);
  await a.waitFor("id:retention-save");
  expect(a.texts()).toContain("no writes");
  await a.press("id:retention-save");
  await a.waitFor("write second second-rev true");
  await a.press("id:recording-retention");
  await a.waitUntil(() => !!a.menu());
  expect(a.menu()![0]!.label).toContain("保留这次原声");
  expect(a.menu()![1]!.label).toContain("已保留");
});

test("Mac English uses local turn availability and explains cancellation when automatic expiry is off", async () => {
  const a = await open("./RecordingRetention.tsx", { ...view, platform: "macos",
    host: { params: { mac: true, preferences: {}, english: true, kept: true, days: 0 } } });
  await a.waitFor("id:recording-retention");
  expect(a.texts().join(" ")).toContain("Kept · ");
  await a.press("id:recording-retention");
  await a.waitFor("id:retention-save");
  expect(a.texts().join(" ")).toContain("Automatic removal is off");
  await a.press("id:retention-save");
  await a.waitFor("write first first-rev false");
  await a.waitUntil(() => a.texts().join(" ").includes("Keep audio · "));
});

test("stale changes fail closed and a loss of access dismisses confirmation", async () => {
  const a = await open("./RecordingRetention.tsx", { ...view, host: { params: { stale: true } } });
  await a.press("id:recording-retention");
  await a.press("id:retention-save");
  await a.waitFor("未能确认保留状态，请关闭后重新查看。");
  expect(a.texts()).toContain("no writes");
  await a.keyboard.press("alt+v");
  await a.waitFor("id:retention-confirmation", { state: "gone" });
  expect(a.layout("id:recording-retention")).toBeNull();
});

test("a missing playable turn, another platform, a synced copy or a viewer never asks to keep audio", async () => {
  for (const mode of ["silent", "phone", "synced", "viewer"]) {
    const a = await open("./RecordingRetention.tsx", { ...view, host: { params: { [mode]: true } } });
    await a.waitFor("id:turn-0");
    expect(a.layout("id:recording-retention")).toBeNull();
    expect(a.texts()).toContain("no queries");
    expect(a.texts()).toContain("no writes");
  }
});
