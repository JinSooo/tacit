import { test, expect, open } from "nsh/test";
const view = { platform: "windows", width: 720, height: 670 } as const;

test("a suggestion is only a reference and using the name never saves a new voice", async () => {
  const a = await open("./FamiliarVoices.tsx", view);
  await a.press("id:open-speaker");
  await a.waitFor("id:voice-use-name");
  expect(a.value("id:line-input")).toBe("");
  await a.press("id:voice-play-current");
  await a.waitFor("text:played line 0");
  await a.press("id:voice-play-prior");
  await a.waitFor("text:played sample");
  await a.press("id:voice-use-name");
  expect(a.value("id:line-input")).toBe("小满");
  expect(a.texts()).toContain("aliases 0 voices 0");
  await a.press("id:line-save");
  await a.waitFor("text:aliases 1 voices 0");
  await a.waitFor("text:named 小满");
});

test("existing scene names can be explicitly taught without a new alias revision on Mac", async () => {
  const a = await open("./FamiliarVoices.tsx", { ...view, platform: "macos",
    host: { params: { mac: true, preferences: {}, english: true, named: true } } });
  await a.press("id:open-speaker");
  await a.waitFor("id:voice-remember");
  expect(a.layout("id:voice-use-name")).toBeNull();
  await a.press("id:voice-remember");
  expect(a.texts().join(" ")).toContain("Ask permission first");
  await a.press("id:line-save");
  await a.waitFor("text:taught 0 荷花");
  expect(a.texts()).toContain("aliases 0 voices 1");
});

test("switching the name after opting in does not teach the replacement", async () => {
  const a = await open("./FamiliarVoices.tsx", view);
  await a.press("id:open-speaker");
  await a.waitFor("id:voice-use-name");
  await a.type("id:line-input", "云舟");
  await a.press("id:voice-remember");
  expect(a.texts().join(" ")).toContain("请先征得对方同意");
  await a.press("id:voice-use-name");
  expect(a.texts().join(" ")).not.toContain("请先征得对方同意");
  await a.press("id:line-save");
  await a.waitFor("text:aliases 1 voices 0");
  await a.waitFor("text:named 小满");
});

test("a local failure leaves the confirmed alias intact and retries only the voice", async () => {
  const a = await open("./FamiliarVoices.tsx", { ...view, host: { params: { retry: true, expired: true } } });
  await a.press("id:open-speaker");
  await a.waitFor("id:voice-use-name");
  expect(a.layout("id:voice-play-prior")).toBeNull();
  await a.press("id:voice-use-name");
  await a.press("id:voice-remember");
  await a.press("id:line-save");
  await a.waitFor("text:aliases 1 voices 1");
  await a.waitUntil(() => a.texts().join(" ").includes("名字已保存"));
  await a.press("id:line-save");
  await a.waitFor("text:aliases 1 voices 2");
  await a.waitFor("text:taught 0 小满");
});

test("forgetting one voice requires confirmation and refreshes the list", async () => {
  const a = await open("./FamiliarVoices.tsx", view);
  await a.press("id:open-privacy");
  await a.press("id:saved-voices");
  await a.waitFor("id:voice-group-prior");
  expect(a.layout("id:voice-search")).toBeNull();
  await a.press("id:voice-group-prior");
  await a.press("id:voice-manage-prior");
  await a.waitUntil(() => !!a.menu());
  await a.chooseMenuItem("忘记这份声纹…");
  await a.waitFor("id:confirm");
  expect(a.texts().join(" ")).toContain("原录音和已确认的名字都保留");
  await a.press("id:confirm");
  await a.waitFor("text:forgotten prior");
  await a.waitUntil(() => a.texts().join("").includes("给对话里的人起名时"));
  expect(a.layout("id:voice-group-prior")).toBeNull();
});

test("hiding the reader withdraws a pending forget prompt and revealing it reloads the directory", async () => {
  const a = await open("./FamiliarVoices.tsx", view);
  await a.press("id:open-privacy");
  await a.press("id:saved-voices");
  await a.waitFor("id:voice-group-prior");
  await a.press("id:voice-group-prior");
  await a.press("id:voice-manage-prior");
  await a.waitUntil(() => !!a.menu());
  await a.chooseMenuItem("忘记这份声纹…");
  await a.waitFor("id:confirm");
  await a.keyboard.press("alt+h");
  await a.waitUntil(() => !a.layout("id:voice-group-prior"));
  expect(a.layout("id:confirm")).toBeNull();
  expect(a.texts().join("")).not.toContain("小满");
  await a.keyboard.press("alt+r");
  await a.waitFor("id:voice-group-prior");
  expect(a.layout("id:confirm")).toBeNull();
});

test("an unavailable directory supports retry and a lost connection withdraws names until access returns", async () => {
  const a = await open("./FamiliarVoices.tsx", { ...view, host: { params: { many: true, unavailable: true } } });
  await a.press("id:open-privacy");
  await a.press("id:saved-voices");
  await a.waitFor("text:重试");
  expect(a.texts().join("")).not.toContain("给对话里的人起名时");
  expect(a.texts()).toContain("暂时无法读取熟人声纹。");
  await a.press("text:重试");
  await a.waitFor("id:voice-search");
  await a.type("id:voice-search", "小满");
  await a.press("id:voice-group-prior");
  await a.waitFor("id:voice-manage-prior");
  await a.keyboard.press("alt+v");
  await a.waitFor("text:当前连接无法管理本机声纹。");
  expect(a.layout("id:voice-search")).toBeNull();
  expect(a.texts().join("")).not.toContain("小满");
  await a.keyboard.press("alt+g");
  await a.waitFor("id:voice-group-v0");
  expect(a.value("id:voice-search")).toBe("");
  expect(a.layout("id:voice-manage-prior")).toBeNull();
});

test("the audio page and privacy settings open the same grouped directory on a Mac", async () => {
  const a = await open("./FamiliarVoices.tsx", { ...view, platform: "macos",
    host: { params: { mac: true, preferences: {}, many: true, english: true } } });
  await a.press("id:open-audio");
  await a.waitFor("id:saved-voices");
  await a.press("id:saved-voices");
  await a.waitFor("id:voice-group-prior");
  expect(a.texts().filter(name => name === "小满")).toHaveLength(1);
  await a.press("id:voice-group-prior");
  await a.waitFor("text:Audio unavailable");
  expect(a.layout("id:voice-play-v1")).toBeNull();
  await a.press("id:voice-play-prior");
  await a.waitFor("text:played sample");
  await a.press("id:voice-group-v0");
  expect(a.layout("id:voice-manage-prior")).toBeNull();
  await a.waitFor("id:voice-manage-v0");
});

test("an expired example can be renamed, an interrupted save keeps the draft and only that row moves", async () => {
  const a = await open("./FamiliarVoices.tsx", { ...view, host: { params: { many: true, renameFail: true } } });
  await a.press("id:open-privacy");
  await a.press("id:saved-voices");
  await a.waitFor("id:voice-group-prior");
  await a.press("id:voice-group-prior");
  expect(a.texts()).toContain("2 份声纹");
  await a.press("id:voice-manage-v1");
  await a.waitUntil(() => !!a.menu());
  await a.chooseMenuItem("改名字…");
  await a.waitFor("id:voice-name");
  expect(a.value("id:voice-name")).toBe("小满");
  await a.clear("id:voice-name");
  await a.type("id:voice-name", "我");
  await expect(a.press("id:save-voice-name")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await a.clear("id:voice-name");
  await a.type("id:voice-name", " 麦冬 ");
  await a.compose("id:voice-name", "mai");
  await expect(a.press("id:save-voice-name")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await a.compose("id:voice-name", "");
  await a.press("id:save-voice-name");
  await a.waitUntil(() => a.texts().join("").includes("没有保存"));
  expect(a.value("id:voice-name")).toBe(" 麦冬 ");
  await a.press("id:save-voice-name");
  await a.waitFor("text:renamed v1 麦冬");
  await a.waitFor("id:voice-manage-v0");
  await a.waitFor("id:voice-manage-v1");
  expect(a.layout("id:voice-manage-prior")).toBeNull();
  expect(a.texts()).toContain("aliases 0 voices 0");
});

test("browse when no suggestion matches, cancel or select without losing the draft or accidentally teaching", async () => {
  const a = await open("./FamiliarVoices.tsx", { ...view, host: { params: { many: true, unmatched: true } } });
  await a.press("id:open-speaker");
  await a.waitFor("id:voice-browse");
  await a.type("id:line-input", "临时名");
  await a.press("id:voice-remember");
  await a.press("id:voice-browse");
  await a.waitFor("id:voice-search");
  await a.keyboard.press("Escape");
  await a.waitUntil(() => !a.layout("id:pick-voice"));
  expect(a.value("id:line-input")).toBe("临时名");
  await a.press("id:voice-browse");
  await a.waitFor("id:voice-search");
  await a.type("id:voice-search", "missing");
  await a.waitFor("text:没有找到这个名字。");
  await a.press("id:voice-clear");
  await a.type("id:voice-search", "aLEX");
  await a.waitFor("id:voice-group-v5");
  expect(a.layout("id:voice-group-prior")).toBeNull();
  await a.press("id:voice-group-v5");
  expect(a.layout("id:voice-manage-v5")).toBeNull();
  await a.press("id:choose-voice-v5");
  expect(a.value("id:line-input")).toBe("Alex");
  expect(a.texts().join("")).not.toContain("请先征得");
  await a.press("id:line-save");
  await a.waitFor("text:aliases 1 voices 0");
  await a.waitFor("text:named Alex");
});

for (const mode of ["short", "private", "cut"]) {
  test(mode + " recordings still permit manual naming without a voiceprint", async () => {
    const a = await open("./FamiliarVoices.tsx", { ...view, host: { params: { [mode]: true } } });
    await a.press("id:open-speaker");
    await a.waitFor("id:line-input");
    await a.type("id:line-input", "新芽");
    expect(a.layout("id:voice-remember")).toBeNull();
    await a.press("id:line-save");
    await a.waitFor("text:aliases 1 voices 0");
  });
}
