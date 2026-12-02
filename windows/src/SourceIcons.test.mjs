import { expect, test } from "bun:test";
import fixture from "../../schema/fixtures/timeline-app-icons.json";
import { recordDisplayTitle, recordSourceApp, sourceLabel, sourcePresentation, timelineSourceApps } from "./SourceIcons";

test("app and source names that match Object.prototype members are plain text", () => {
  expect(sourceLabel({ source: "windows.screen", app: "constructor" }, "en")).toBe("constructor");
  expect(sourceLabel({ source: "windows.screen", app: "__proto__" }, "en")).toBe("__proto__");
  expect(sourceLabel({ source: "constructor", app: "toString" }, "zh")).toBe("toString");
  expect(sourceLabel({ source: "hasOwnProperty" }, "en")).toBe("Record");
});

test("known executables and agent sources keep their names", () => {
  expect(sourceLabel({ source: "windows.screen", app: "chrome.exe" }, "en")).toBe("Google Chrome");
  expect(sourceLabel({ source: "windows.wechat", app: "Weixin.exe" }, "en")).toBe("WeChat");
  expect(sourceLabel({ source: "mac.wechat", app: "com.tencent.xinWeChat" }, "en")).toBe("WeChat");
  expect(sourceLabel({ source: "codex.session" }, "zh")).toBe("Codex");
});

for (const fixtureCase of fixture.cases) {
  test(`timeline icon contract | ${fixtureCase.id}`, () => {
    expect(sourcePresentation(fixtureCase, "zh")).toMatchObject({ label: fixtureCase.label, kind: fixtureCase.kind });
  });
}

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
