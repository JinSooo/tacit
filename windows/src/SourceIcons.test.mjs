import { expect, test } from "bun:test";
import { AGENT_SESSIONS } from "../../packages/record/agent-tools";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { deviceLabels } from "./deviceLabels";
import sourceMarks from "../../schema/fixtures/source-marks.json";
import fixture from "../../schema/fixtures/timeline-app-icons.json";
import { recordDisplayTitle, recordSourceApp, searchSourceName, SourceIcon, sourceLabel, sourcePresentation, timelineSourceApps } from "./SourceIcons";

test("watch recordings keep their own name and mark even when a desktop app is known", () => {
  const source = "watch.audio";
  expect(sourcePresentation({ source, app: "zoom.exe" }, "en")).toMatchObject({
    label: "Apple Watch recording", key: source, executables: [],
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
    const icon = renderToStaticMarkup(createElement(SourceIcon, { app: { source }, lang: "en" }));
    expect(icon).toContain(`data-glyph="${glyph}" data-family="${family}" data-tone="${tone}"`);
    expect(icon).toContain("<svg");
    expect(icon).not.toContain("<img");
  });
}

test("identified apps select their fallback mark when the Windows icon is unavailable", () => {
  for (const [app, glyph] of [["zen.exe", "globe"], ["com.t3tools.t3code", "sparkle"]]) {
    const icon = renderToStaticMarkup(createElement(SourceIcon, { app: { source: "windows.screen", app }, lang: "en" }));
    expect(icon).toContain(`data-glyph="${glyph}"`);
  }
});

test("compact and project rows retain different applications from the same source", () => {
  const apps = fixture.cases.filter(row => row.id.startsWith("distinct-uninstalled-app"));
  const results = timelineSourceApps({ apps: [...apps, apps[0]], sources: ["windows.screen"] }, "zh");
  expect(results.map(({ app }) => sourceLabel(app, "zh"))).toEqual(apps.map(app => app.label));
});

test("raw record rows use the recorded name and suppress unknown placeholders", () => {
  const named = fixture.cases.find(row => row.id === "helper-without-bundle");
  const unnamed = fixture.cases.find(row => row.id === "unidentified-window");
  expect(sourceLabel(recordSourceApp({ source: named.source, context: { app: named.app }, title: `${named.name} · Plan` }), "zh")).toBe(named.label);
  expect(recordDisplayTitle({ source: unnamed.source, context: { app: unnamed.app }, title: "unknown · Plan" }, "zh")).toBe(`${unnamed.label} · Plan`);
});

test("recorded meeting and chat app aliases resolve to native Windows icon candidates", () => {
  for (const [app, exe] of [
    ["Zoom", "zoom.exe"], ["腾讯会议", "wemeetapp.exe"], ["VooV Meeting", "wemeetapp.exe"], ["Microsoft Teams", "ms-teams.exe"],
    ["钉钉", "dingtalk.exe"], ["Slack", "slack.exe"], ["Discord", "discord.exe"],
  ]) {
    expect(sourcePresentation({ source: "windows.screen", app }, "zh").executables).toContain(exe);
    expect(sourcePresentation({ source: "windows.screen", app: "unknown", name: app }, "zh").executables).toContain(exe);
  }
});

test("all Mac placeholder names fall back to the source without obscuring the window title", () => {
  for (const app of ["unknown", " UNKNOWN APP ", "null", "N/A", "未知", "未知应用"]) {
    const row = { source: "windows.screen", context: { app }, title: `${app} · Seed library` };
    expect(sourceLabel(recordSourceApp(row), "zh")).toBe("应用活动");
    expect(recordDisplayTitle(row, "zh")).toBe("应用活动 · Seed library");
  }
});
