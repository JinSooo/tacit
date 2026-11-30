import { expect, test } from "bun:test";
import { sourceLabel } from "./SourceIcons";

test("app and source names that match Object.prototype members are plain text", () => {
  expect(sourceLabel({ source: "windows.screen", app: "constructor" }, "en")).toBe("constructor");
  expect(sourceLabel({ source: "windows.screen", app: "__proto__" }, "en")).toBe("__proto__");
  expect(sourceLabel({ source: "constructor", app: "toString" }, "zh")).toBe("toString");
  expect(sourceLabel({ source: "hasOwnProperty" }, "en")).toBe("Record");
});

test("known executables and agent sources keep their names", () => {
  expect(sourceLabel({ source: "windows.screen", app: "chrome.exe" }, "en")).toBe("Chrome");
  expect(sourceLabel({ source: "windows.wechat", app: "Weixin.exe" }, "en")).toBe("WeChat");
  expect(sourceLabel({ source: "mac.wechat", app: "com.tencent.xinWeChat" }, "en")).toBe("WeChat");
  expect(sourceLabel({ source: "codex.session" }, "zh")).toBe("Codex");
});
