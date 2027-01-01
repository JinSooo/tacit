import { test, open, expect } from "nsh/test";

async function timeline() {
  const a = await open("./Organize.tsx", { width: 1180, height: 990, platform: "windows" });
  await a.waitFor("id:organize");
  await a.waitFor("0 catchup");
  return a;
}

test("manual click supersedes automatic catch-up, follows cooldown, resumes and clears unfinished drafts", async () => {
  const a = await timeline();
  await a.press("id:organize");
  await a.waitFor("1 queued");
  await a.waitUntil(() => a.texts().some((text) => text.includes("模型服务暂时限流") && text.includes("自动接着整理")));
  await expect(a.press("id:organize")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await a.keyboard.press("alt+r");
  await a.waitFor("1 running");
  await a.waitFor("id:organize-message", { state: "gone" });
  await a.waitFor("正在整理…");
  await a.keyboard.press("alt+d");
  await a.waitFor("1 段没整理成，下一轮自动再试。");
  await a.waitFor("现在整理");
  await a.keyboard.press("alt+p");
  await a.waitFor("id:organize-message", { state: "gone" });
  await a.waitFor("id:organize", { state: "gone" });
  await a.press("id:day-menu");
  await a.waitUntil(() => !!a.menu());
  expect(a.menu()!.some((item) => item.label === "现在整理")).toBe(true);
});
test("a failed click can be retried and its progress stays on the original day", async () => {
  const a = await timeline();
  await a.keyboard.press("alt+f");
  await a.press("id:organize");
  await a.waitFor("1 catchup");
  await a.waitFor("重试");
  await a.keyboard.press("alt+f");
  await a.press("重试");
  await a.waitFor("2 queued");
  await a.waitFor("id:organize-message");
  await a.press("id:previous-day");
  await a.waitFor("昨天");
  await a.waitFor("id:organize-message", { state: "gone" });
  await a.waitFor("id:organize", { state: "gone" });
});
test("a request started elsewhere is discovered on focus, then re-enables the button after failure", async () => {
  const a = await timeline();
  await a.keyboard.press("alt+r");
  await a.waitFor("0 running");
  await a.waitFor("正在整理…");
  await expect(a.press("id:organize")).rejects.toMatchObject({ code: "ERR_NSH_TEST_DISABLED" });
  await a.keyboard.press("alt+e");
  await a.waitFor("id:organize-message");
  await a.waitFor("现在整理");
  expect(a.texts().join(" ")).not.toContain("auth:401");
});
