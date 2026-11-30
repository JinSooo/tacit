import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { formatLatest } from "./latest-json.ts";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

// Mac 安装包里带着后台服务，三处版本号一起发。Android 从 v0.6.4 起单独发版、版本号独立，
// 由 scripts/release-apk.sh 核对 versionName 与 android-v<版本> tag（v0.4.1 时手机修复已发出、手机却仍显示旧版本号）。
test("Mac 安装包、后台服务和 MCP 的版本号一致", () => {
  const version = JSON.parse(read("package.json")).version as string;
  expect(/<key>CFBundleShortVersionString<\/key><string>([^<]+)<\/string>/.exec(read("collector/build.sh"))?.[1]).toBe(version);
  expect(/serverInfo: \{ name: "tacit", version: "([^"]+)" \}/.exec(read("hub/src/agent-cli/mcp.ts"))?.[1]).toBe(version);
});

// 官网的 latest.json 决定已装用户会不会看到“可以更新了”，appcast.json 决定点了“更新”能不能在应用里装上。
// 两者在安装包上传后由 scripts/publish-mac-update.ts 一起改，所以可以落后于正在发的版本，但彼此必须一致。
test("官网 latest.json 与应用内更新的 appcast 指向同一个已发布的 Mac 版本", () => {
  const version = JSON.parse(read("package.json")).version as string;
  const mac = JSON.parse(read("site/src/latest.json")).mac as { version: string; url: string };
  const appcast = JSON.parse(read("site/src/appcast.json")) as { version: string };
  // 官网上的版本不能比正在发的还新。
  expect(Bun.semver.order(mac.version, version)).toBeLessThanOrEqual(0);
  expect(appcast.version).toBe(mac.version);
  expect(mac.url).toBe(`https://github.com/JinSooo/tacit/releases/tag/mac-v${mac.version}`);
});

// 手机读同一份 latest.json 的 android 条目，安装包上传后由 scripts/publish-android-update.ts 一起改。
test("官网 latest.json 的 Android 条目指向已发布版本，且不比正在发的版本新", () => {
  const version = /\bversionName\s*=\s*"([^"]+)"/.exec(read("android/app/build.gradle.kts"))?.[1]!;
  const android = JSON.parse(read("site/src/latest.json")).android as {
    version: string; url: string; apk?: string; sha256?: string;
  };
  expect(Bun.semver.order(android.version, version)).toBeLessThanOrEqual(0);
  expect(android.url).toBe(`https://github.com/JinSooo/tacit/releases/tag/android-v${android.version}`);
  if (android.apk !== undefined || android.sha256 !== undefined) {
    expect(android.apk).toBe(`https://github.com/JinSooo/tacit/releases/download/android-v${android.version}/Tacit-${android.version}.apk`);
    expect(android.sha256).toMatch(/^[0-9a-f]{64}$/);
  }
});

test("formatLatest 保留 android 的 apk 与 sha256 字段", () => {
  const formatted = formatLatest({
    mac: { version: "0.7.9", url: "https://github.com/JinSooo/tacit/releases/tag/mac-v0.7.9" },
    android: {
      version: "0.7.7",
      url: "https://github.com/JinSooo/tacit/releases/tag/android-v0.7.7",
      apk: "https://github.com/JinSooo/tacit/releases/download/android-v0.7.7/Tacit-0.7.7.apk",
      sha256: "a".repeat(64),
    },
    windows: { version: "0.1.1", url: "https://github.com/JinSooo/tacit/releases/tag/windows-v0.1.1" },
  });
  const parsed = JSON.parse(formatted);
  expect(parsed.android.apk).toBe("https://github.com/JinSooo/tacit/releases/download/android-v0.7.7/Tacit-0.7.7.apk");
  expect(parsed.android.sha256).toBe("a".repeat(64));
  expect(formatLatest(parsed)).toBe(formatted);
});
