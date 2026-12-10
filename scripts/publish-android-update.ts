// Android 安装包上传到 GitHub Release 之后运行：把 site/src/latest.json 的 android 条目
// 改成这一版并附带安装包地址与 SHA-256，提交后部署官网，已装用户就能在应用内下载校验并安装更新。
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatLatest } from "./latest-json.ts";
import { publishReleaseMirror, releaseMirrorRepo } from "./release-mirror.ts";

const mirrorRepo = releaseMirrorRepo(process.argv.slice(2));
const root = join(import.meta.dir, "..");
const gradle = readFileSync(join(root, "android/app/build.gradle.kts"), "utf8");
const version = /\bversionName\s*=\s*"([^"]+)"/.exec(gradle)?.[1]?.trim();
if (!version) throw new Error("读不到 android/app/build.gradle.kts 的 versionName");

const apkPath = join(root, "dist", `Tacit-${version}.apk`);
const shaFile = readFileSync(`${apkPath}.sha256`, "utf8").trim();
const sha256 = shaFile.split(/\s+/)[0]?.toLowerCase() ?? "";
if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error(`${apkPath}.sha256 格式无效`);
const actual = new Bun.CryptoHasher("sha256").update(readFileSync(apkPath)).digest("hex");
if (actual !== sha256) throw new Error(`${apkPath} 与 .sha256 不一致，重新运行 scripts/release-apk.sh`);

const tag = `android-v${version}`;
const apk = `https://github.com/JinSooo/tacit/releases/download/${tag}/Tacit-${version}.apk`;
const head = await fetch(apk, { method: "HEAD", redirect: "follow" });
if (!head.ok) throw new Error(`Release 上还没有 ${apk}（HTTP ${head.status}），先上传安装包`);
const mirror = mirrorRepo && await publishReleaseMirror("android", version, apkPath, mirrorRepo);

const latestPath = join(root, "site/src/latest.json");
const latest = JSON.parse(readFileSync(latestPath, "utf8"));
latest.android = {
  version,
  url: `https://github.com/JinSooo/tacit/releases/tag/${tag}`,
  apk,
  sha256,
  ...(mirror && { mirrors: [mirror] }),
};
writeFileSync(latestPath, formatLatest(latest));
console.log(`已把官网的 Android 最新版本改成 ${version}；提交后运行 bun site/build.ts 并部署。`);
