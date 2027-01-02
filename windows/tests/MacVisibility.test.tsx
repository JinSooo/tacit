import { test, open, expect } from "nsh/test";

test("AppKit's initial occlusion does not restart the day request and lock withdraws its results", async () => {
  const a = await open("./MacVisibility.tsx", { platform: "macos", width: 1190, height: 900 });
  await a.keyboard.press("alt+1");
  await a.waitFor("day reads 0");
  await a.keyboard.press("alt+2");
  await a.waitFor("id:activities");
  expect(a.texts()).toContain("day reads 1");
  await a.keyboard.press("alt+3");
  await a.waitFor("id:activities", { state: "gone" });
  expect(a.texts()).toContain("day reads 1");
  await a.keyboard.press("alt+2");
  await a.waitFor("id:activities");
  expect(a.texts()).toContain("day reads 2");
});

const opening = { platform: "macos", width: 1190, height: 900, host: { params: { openingDay: true } } } as const;

test("the already requested local day survives one display transition, then a real hide pauses it", async () => {
  const a = await open("./MacVisibility.tsx", opening);
  await a.waitFor("id:activities");
  await a.keyboard.press("alt+4");
  await a.wait(80);
  expect(a.texts()).toContain("day reads 1");
  await a.keyboard.press("alt+1");
  await a.keyboard.press("alt+2");
  await a.waitFor("day reads 2");
});

test("a lock cancels the provisional hide and cannot unmount the next unlocked day", async () => {
  const a = await open("./MacVisibility.tsx", opening);
  await a.waitFor("id:activities");
  await a.keyboard.press("alt+5");
  await a.waitFor("id:activities", { state: "gone" });
  await a.keyboard.press("alt+2");
  await a.waitFor("id:activities");
  await a.wait(80);
  expect(a.texts()).toContain("day reads 2");
});

test("a reader that starts locked never loads a day until unlock", async () => {
  const a = await open("./MacVisibility.tsx", { ...opening, host: { params: { openingDay: true, locked: true } } });
  await a.waitFor("day reads 0");
  expect(a.layout("id:activities")).toBeNull();
  await a.keyboard.press("alt+2");
  await a.waitFor("id:activities");
  expect(a.texts()).toContain("day reads 1");
});

test("a first window that stays covered waits for its next real reveal", async () => {
  const a = await open("./MacVisibility.tsx", opening);
  await a.waitFor("id:activities");
  await a.keyboard.press("alt+1");
  await a.wait(90);
  expect(a.texts()).toContain("day reads 1");
  await a.keyboard.press("alt+2");
  await a.waitFor("day reads 2");
});
