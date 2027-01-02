import { test, open, expect } from "nsh/test";

for (const mac of [false, true]) {
  const platform = mac ? "macos" : "windows";
  const openView = (params = {}) => open("./ArchivePlayback.tsx", {
    platform, width: 680, height: 520, host: { params: { mac, testing: true, ...params } },
  });
  test(platform + " only explicit play reads the archive, pending work is cancellable and late events are ignored", async () => {
    const a = await openView();
    await a.waitFor("从档案回听");
    expect(a.texts()).toContain("1 lookups, 0 requests");
    await a.press("id:archive-play-0");
    await a.waitFor("正在取回… 取消");
    await a.waitFor("waiting 1");
    await a.press("id:archive-play-0");
    await a.waitFor("stop 1");
    await a.keyboard.press("alt+e");
    await a.keyboard.press("alt+1");
    await a.waitFor("从档案回听");
    await a.press("id:archive-play-0");
    await a.waitFor("waiting 2");
    await a.keyboard.press("alt+2");
    await a.waitFor("停止播放");
    await a.keyboard.press("alt+w");
    await a.waitFor("stop 2");
    expect(a.texts().join(" ")).not.toContain("停止播放");
  });
  test(platform + " offline failure retries the same line and locking cancels the active download", async () => {
    const a = await openView({ offline: true });
    await a.waitFor("从档案回听");
    await a.press("id:archive-play-0");
    await a.waitFor("未能取回，重试");
    await a.waitFor("请检查备份位置和访问权限。");
    await a.press("id:archive-play-0");
    await a.waitFor("waiting 2");
    expect(a.texts().join(" ")).not.toContain("请检查备份位置和访问权限。");
    await a.keyboard.press("alt+l");
    await a.waitFor("stop 2");
    expect(a.texts()).not.toContain("从档案回听");
  });
  test(platform + " a merged paragraph lets the user choose the exact registered sentence", async () => {
    const a = await openView({ merged: true });
    await a.waitFor("从档案回听");
    await a.press("id:archive-play-0");
    await a.waitUntil(() => !!a.menu());
    const options = a.menu()!;
    expect(options).toHaveLength(2);
    expect(options[1]!.label).toContain("等风停了再移回去。");
    expect(a.texts()).toContain("1 lookups, 0 requests");
    await a.chooseMenuItem(options[1]!.label!);
    await a.waitFor("waiting 1");
    await a.keyboard.press("alt+e");
    await a.waitFor("从档案回听");
  });
  test(platform + " a failed merged line can be changed without shifting the main playback action", async () => {
    const a = await openView({ merged: true, offline: true, switchLine: true, longName: true });
    await a.setViewport(415, 550);
    const play = "id:archive-play-0";
    await a.waitFor(play);
    const start = a.layout(play)!;
    function checkPosition() {
      const box = a.layout(play)!;
      expect(box.x).toBe(start.x);
      expect(box.y).toBe(start.y);
      expect(box.clipped).toBe(false);
    }
    await a.press(play);
    await a.waitUntil(() => !!a.menu());
    await a.chooseMenuItem(a.menu()![1]!.label!);
    await a.waitFor("请检查备份位置和访问权限。");
    checkPosition();
    expect(a.texts()).toContain("换一句");
    await a.press("id:archive-choice-0");
    await a.waitUntil(() => !!a.menu());
    expect(a.texts()).toContain("1 lookups, 1 requests");
    await a.chooseMenuItem(a.menu()![0]!.label!);
    await a.waitFor("waiting 2");
    expect(a.texts()).not.toContain("换一句");
    checkPosition();
    await a.keyboard.press("alt+2");
    await a.waitFor("停止播放");
    checkPosition();
    await a.press(play);
    await a.waitFor("stop 2");
  });
  test(platform + " a playable local recording is preferred without even looking for an archive", async () => {
    const a = await openView({ local: true });
    await a.waitFor("id:play-0");
    expect(a.texts()).toContain("0 lookups, 0 requests");
    expect(a.texts()).not.toContain("从档案回听");
  });
}
test("unregistered, copied, private, read-only, stale and withdrawn sources never offer archived audio", async () => {
  for (const scenario of ["legacy", "synced", "private", "viewer", "stale", "withdrawn"]) {
    const a = await open("./ArchivePlayback.tsx", {
      platform: "windows", width: 680, height: 520, host: { params: { testing: true, [scenario]: true } },
    });
    await a.waitFor("id:turn-0");
    if (scenario === "stale" || scenario === "withdrawn") await a.waitFor("1 lookups, 0 requests");
    else expect(a.texts()).toContain("0 lookups, 0 requests");
    expect(a.texts()).not.toContain("从档案回听");
  }
});

test("the reusable silent demo starts in the reader and contains no test counters", async () => {
  const a = await open("./ArchivePlayback.tsx", { platform: "macos", width: 680, height: 520, host: { params: { mac: true, english: true } } });
  await a.waitFor("Play from archive");
  expect(a.texts().join(" ")).not.toContain("lookups");
  await a.press("id:archive-play-0");
  await a.waitFor("Retry from archive");
  await a.press("id:archive-play-0");
  await a.waitFor("Retrieving… Cancel");
  await a.press("id:archive-play-0");
  await a.waitFor("Play from archive");
});
