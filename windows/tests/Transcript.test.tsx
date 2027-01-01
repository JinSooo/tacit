import { test, open, expect } from "nsh/test";
const size = { platform: "windows", width: 930, height: 720, clipboard: "" } as const;
test("refocusing preserves the original selection on an unchanged read and replaces changed content", async () => {
  const a = await open("./Transcript.tsx", size);
  await a.waitFor("id:show-original");
  await a.press("id:show-original");
  await a.waitFor("id:original-0");
  await a.keyboard.press("mod+a");
  await a.waitFor("id:copy-selected");
  await a.keyboard.press("alt+f");
  await a.waitFor("text:reads=2");
  await a.wait(80);
  expect(a.layout("id:copy-selected")).not.toBeNull();
  await a.keyboard.press("alt+s");
  await a.keyboard.press("alt+f");
  await a.waitFor("text:reads=3");
  await a.waitFor("text:变更后的计划。");
  expect(a.layout("id:copy-selected")).toBeNull();
});

async function original() {
  const a = await open("./Transcript.tsx", size);
  await a.waitFor("id:show-original");
  await a.press("id:show-original");
  await a.waitFor("id:line-menu-0");
  await a.press("id:line-menu-0");
  await a.waitUntil(() => !!a.menu());
  return a;
}
test("line changes require a second save on the current version and keep the draft", async () => {
  const a = await original();
  await a.chooseMenuItem("改这句…");
  await a.waitFor("id:line-input");
  expect(a.value("id:line-input")).toBe("准备试种。");
  await a.clear("id:line-input");
  await a.type("id:line-input", "周五试种。");
  await a.press("id:line-save");
  await a.waitFor("明天试种。");
  expect(a.value("id:line-input")).toBe("周五试种。");
  await a.press("id:line-save");
  await a.waitFor("corrected");
  expect(a.layout("id:line-editor")).toBeNull();
});
test("naming a participant waits for IME composition and binds both revisions", async () => {
  const a = await original();
  await a.chooseMenuItem("这是谁…");
  await a.waitFor("id:line-input");
  expect(a.value("id:line-input")).toBe("青苗");
  await a.clear("id:line-input");
  await a.type("id:line-input", "禾苗");
  await a.compose("id:line-input", "miao");
  await expect(a.press("id:line-save")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await a.compose("id:line-input", "");
  await a.press("id:line-save");
  await a.waitFor("alias accepted");
});
test("losing direct access retires the open editor without reopening on reconnection", async () => {
  const a = await original();
  await a.chooseMenuItem("改这句…");
  await a.waitFor("id:line-input");
  await a.keyboard.press("alt+o");
  await a.waitFor("id:line-menu-0", { state: "gone" });
  expect(a.layout("id:line-editor")).toBeNull();
  await a.keyboard.press("alt+d");
  await a.waitFor("id:line-menu-0");
  expect(a.layout("id:line-editor")).toBeNull();
});
test("share checks the live version and shares just the summary until full text is chosen", async () => {
  const a = await open("./Transcript.tsx", size);
  await a.waitFor("id:share");
  await a.press("id:share");
  await a.waitFor("id:share-conversation");
  await a.press("id:share-conversation");
  await a.waitFor("无法打开系统分享，你仍可复制这段文字。");
  expect(a.texts()).toContain("shared 下周试种。");
  await a.press("id:share-full");
  await a.press("id:copy-conversation");
  await a.waitUntil(() => !!a.clipboard());
  expect(a.clipboard()).toBe("青苗：准备试种。\n\n我：好。");
  await a.keyboard.press("alt+s");
  await a.press("id:share-conversation");
  await a.waitFor("id:share-conversation", { state: "gone" });
  expect(a.texts()).toContain("shared 下周试种。");
});
test("a share preview cannot outlive live access", async () => {
  const a = await open("./Transcript.tsx", size);
  await a.waitFor("id:share");
  await a.press("id:share");
  await a.waitFor("id:share-conversation");
  await a.keyboard.press("alt+o");
  await a.waitFor("id:share", { state: "gone" });
  expect(a.layout("id:share-preview")).toBeNull();
});
test("withdrawing a recording closes an open share preview", async () => {
  const a = await open("./Transcript.tsx", size);
  await a.waitFor("id:share");
  await a.press("id:share");
  await a.waitFor("id:share-conversation");
  await a.keyboard.press("alt+w");
  await a.waitFor("id:share-preview", { state: "gone" });
  expect(a.clipboard()).toBe("");
});
