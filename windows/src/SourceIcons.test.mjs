import { expect, test } from "bun:test";
import { AGENT_SESSIONS } from "../../packages/record/agent-tools";
import { deviceLabels } from "./deviceLabels";
import sourceMarks from "../../schema/fixtures/source-marks.json";
import fixture from "../../schema/fixtures/timeline-app-icons.json";
import {
  recordDisplayTitle,
  recordSourceApp,
  searchSourceName,
  sourceGlyph,
  markStyle,
  sourceLabel,
  sourcePresentation,
  timelineSourceApps,
} from "./sources";

test("watch recordings keep their own name and mark even when a desktop app is known", () => {
  const source = "watch.audio";
  expect(sourcePresentation({ source, app: "zoom.exe" }, "en")).toMatchObject({
    label: "Apple Watch recording",
    key: source,
    executables: [],
  });
  expect(searchSourceName(source, "zh")).toBe("手表录音");
  expect(deviceLabels([], "en", ["watch-abcde234"])("watch-abcde234")).toBe("Apple Watch");
});

test("app and source names that match Object.prototype members are plain text", () => {
  expect(sourceLabel({ source: "windows.screen", app: "constructor" }, "en")).toBe("constructor");
  expect(sourceLabel({ source: "windows.screen", app: "__proto__" }, "en")).toBe("__proto__");
  expect(sourceLabel({ source: "constructor", app: "toString" }, "zh")).toBe("toString");
  expect(sourceLabel({ source: "hasOwnProperty" }, "en")).toBe("Record");
});

test("session records without app metadata still look up the registered native icons", () => {
  for (const { source, windowsExecutables } of AGENT_SESSIONS) {
    for (const exe of windowsExecutables ?? []) {
      expect(sourcePresentation({ source }, "zh").executables, source).toContain(exe);
    }
  }
});

test("known executables and agent sources keep their names", () => {
  expect(sourceLabel({ source: "windows.screen", app: "chrome.exe" }, "en")).toBe("Google Chrome");
  expect(sourceLabel({ source: "windows.wechat", app: "Weixin.exe" }, "en")).toBe("WeChat");
  expect(sourceLabel({ source: "mac.wechat", app: "com.tencent.xinWeChat" }, "en")).toBe("WeChat");
  expect(sourceLabel({ source: "codex.session" }, "zh")).toBe("Codex");
});

test("imported WeChat uses the same Windows icon identity as captured WeChat", () => {
  const desktop = { source: "windows.wechat", app: "com.tencent.xinWeChat" };
  const phone = { source: "android.wechat", app: "com.tencent.mm" };
  expect(searchSourceName(phone.source, "zh")).toBe("微信");
  expect(sourcePresentation(phone, "zh")).toEqual(sourcePresentation(desktop, "zh"));
  expect(timelineSourceApps({ apps: [desktop, phone], sources: [] }, "zh")).toHaveLength(1);
});

for (const fixtureCase of fixture.cases) {
  test(`timeline icon contract | ${fixtureCase.id}`, () => {
    expect(sourcePresentation(fixtureCase, "zh")).toMatchObject({ label: fixtureCase.label, kind: fixtureCase.kind });
  });
}

for (const { source, glyph, family, tone } of sourceMarks.cases) {
  test(`source mark | ${source}`, () => {
    const { kind } = sourcePresentation({ source }, "en");
    expect(markStyle(sourceGlyph(source, kind))).toEqual({ glyph, family, tone });
  });
}

test("identified apps retain the generic mark for their source category", () => {
  for (const [app, glyph] of [
    ["zen.exe", "globe"],
    ["com.t3tools.t3code", "sparkle"],
  ]) {
    const { kind } = sourcePresentation({ source: "windows.screen", app }, "en");
    expect(sourceGlyph("windows.screen", kind)).toBe(glyph);
  }
});

test("WeChat, browsers and sessions have distinct local artwork even on a reader without these apps", () => {
  for (const app of [
    { source: "mac.wechat" },
    { source: "windows.wechat", app: "WeChat.exe" },
    { source: "android.wechat", app: "com.tencent.mm" },
    { source: "windows.screen", app: "weixin.exe" },
    { source: "android.usage", app: "com.tencent.mm" },
    { source: "windows.screen", name: "微信" },
  ]) {
    expect(sourcePresentation(app, "zh").logo).toBe("wechat");
  }
  for (const { source, id } of AGENT_SESSIONS) {
    expect(sourcePresentation({ source }, "en").logo, source).toBe(id);
  }
  for (const [app, logo] of [
    ["Chrome", "chrome"],
    ["com.microsoft.edgemac", "edge"],
    ["org.mozilla.firefox", "firefox"],
    ["com.apple.safari", "safari"],
    ["Brave.exe", "brave"],
  ]) {
    expect(sourcePresentation({ source: "windows.browser", app }, "zh").logo).toBe(logo);
  }
  expect(sourcePresentation({ source: "windows.screen", app: "T3 Code (Nightly).exe" }, "en").logo).toBe("t3-code");
  expect(sourcePresentation({ source: "windows.screen", app: "Code.exe" }, "en").logo).toBe("vscode-copilot");
});

test("recorded apps stay recognizable when the reader has no installed icon", async () => {
  for (const [app, logo] of [
    ["TELEGRAM.EXE", "telegram"],
    ["腾讯会议", "tencent-meeting"],
    ["VooV Meeting", "tencent-meeting"],
    ["钉钉", "dingtalk"],
    ["飞书", "feishu"],
    ["Lark.exe", "feishu"],
    ["wxwork.exe", "wecom"],
    ["企业微信", "wecom"],
    ["QQ.exe", "qq"],
    ["CiscoCollabHost.exe", "webex"],
    ["WindowsTerminal.exe", "windows-terminal"],
    ["app.zen-browser.zen", "zen"],
  ]) {
    expect(sourcePresentation({ source: "windows.screen", app }, "zh").logo, app).toBe(logo);
    expect(await Bun.file(new URL(`./assets/logos/${logo}.svg`, import.meta.url)).exists(), logo).toBe(true);
  }
});

test("an unrelated app, an unknown chat and a call do not borrow a familiar logo", () => {
  for (const app of [
    { source: "windows.screen", app: "my-wechat.exe", name: "微信" },
    { source: "windows.screen", app: "TelegramHelper.exe", name: "Telegram" },
    { source: "windows.audio", app: "wemeetapp.exe" },
    { source: "someone.new", app: "constructor" },
    { source: "android.notification" },
    { source: "windows.audio", app: "Weixin.exe" },
    { source: "android.audio", app: "zoom.exe" },
    { source: "watch.audio", app: "chrome.exe" },
  ]) {
    expect(sourcePresentation(app, "zh").logo).toBeUndefined();
  }
});

test("compact and project rows retain different applications from the same source", () => {
  const apps = fixture.cases.filter((row) => row.id.startsWith("distinct-uninstalled-app"));
  const results = timelineSourceApps({ apps: [...apps, apps[0]], sources: ["windows.screen"] }, "zh");
  expect(results.map(({ app }) => sourceLabel(app, "zh"))).toEqual(apps.map((app) => app.label));
});

test("raw record rows use the recorded name and suppress unknown placeholders", () => {
  const named = fixture.cases.find((row) => row.id === "helper-without-bundle");
  const unnamed = fixture.cases.find((row) => row.id === "unidentified-window");
  expect(
    sourceLabel(
      recordSourceApp({ source: named.source, context: { app: named.app }, title: `${named.name} · Plan` }),
      "zh",
    ),
  ).toBe(named.label);
  expect(
    recordDisplayTitle({ source: unnamed.source, context: { app: unnamed.app }, title: "unknown · Plan" }, "zh"),
  ).toBe(`${unnamed.label} · Plan`);
});

test("recorded meeting and chat app aliases resolve to native Windows icon candidates", () => {
  for (const [app, exe] of [
    ["Zoom", "zoom.exe"],
    ["腾讯会议", "wemeetapp.exe"],
    ["VooV Meeting", "wemeetapp.exe"],
    ["Microsoft Teams", "ms-teams.exe"],
    ["钉钉", "dingtalk.exe"],
    ["Slack", "slack.exe"],
    ["Discord", "discord.exe"],
  ]) {
    expect(sourcePresentation({ source: "windows.screen", app }, "zh").executables).toContain(exe);
    expect(sourcePresentation({ source: "windows.screen", app: "unknown", name: app }, "zh").executables).toContain(
      exe,
    );
  }
});

test("all Mac placeholder names fall back to the source without obscuring the window title", () => {
  for (const app of ["unknown", " UNKNOWN APP ", "null", "N/A", "未知", "未知应用"]) {
    const row = { source: "windows.screen", context: { app }, title: `${app} · Seed library` };
    expect(sourceLabel(recordSourceApp(row), "zh")).toBe("应用活动");
    expect(recordDisplayTitle(row, "zh")).toBe("应用活动 · Seed library");
  }
});

test("one WeChat icon for desktop and phone aliases without merging other apps", () => {
  const phone = { source: "android.wechat", app: "com.tencent.mm" };
  const desktop = { source: "windows.wechat", app: "com.tencent.xinWeChat" };
  const win = { source: "windows.wechat", app: "Weixin.exe" };
  const work = { source: "windows.screen", app: "wxwork.exe" };
  const other = { source: "windows.screen", app: "my-wechat.exe", name: "微信" };
  const codex = { source: "codex.session" };
  for (const lang of ["zh", "en"]) {
    const logos = (apps, sources = []) =>
      timelineSourceApps({ apps, sources }, lang).map(({ app }) => sourcePresentation(app, lang).logo);
    expect(logos([desktop, phone])).toEqual(["wechat"]);
    expect(logos([win, phone])).toEqual(["wechat"]);
    expect(logos([phone, { ...win, app: "WeChat.exe" }])).toEqual(["wechat"]);
    expect(logos([desktop, { source: "android.usage", app: "com.tencent.mm" }])).toEqual(["wechat"]);
    expect(logos([phone], ["windows.wechat", "mac.wechat"])).toEqual(["wechat"]);
    expect(logos([win, phone, codex, work])).toEqual(["wechat", "codex", "wecom"]);
    expect(logos([phone, other])).toEqual(["wechat", undefined]);
    expect(logos([{ source: "windows.audio", app: "Weixin.exe" }, phone])).toEqual([undefined, "wechat"]);
  }
});
