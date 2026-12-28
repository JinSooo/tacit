// Android 安装包上传到 GitHub Release 之后运行：把 site/src/latest.json 的 android 条目
// 改成这一版并附带安装包地址与 SHA-256，提交后部署官网，已装用户就能在应用内下载校验并安装更新。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeRelease } from "./latest-json.ts";
import { verifyReleaseAsset } from "./release-asset.ts";
import { publishReleaseMirror, releaseMirrorRepo, type ReleaseServices } from "./release-mirror.ts";

export async function publishAndroidUpdate(
  args: string[], root = join(import.meta.dir, ".."),
  { checkAsset, publishMirror = publishReleaseMirror }: ReleaseServices = {},
): Promise<string> {
  const mirrorRepo = releaseMirrorRepo(args);
  const gradle = readFileSync(join(root, "android/app/build.gradle.kts"), "utf8");
  const version = /\bversionName\s*=\s*"([^"]+)"/.exec(gradle)?.[1]?.trim();
  if (!version) throw new Error("读不到 android/app/build.gradle.kts 的 versionName");

  const apkPath = join(root, "dist", `Tacit-${version}.apk`);
  const checksum = readFileSync(`${apkPath}.sha256`, "utf8");

  const tag = `android-v${version}`;
  const apk = `https://github.com/JinSooo/tacit/releases/download/${tag}/Tacit-${version}.apk`;
  const sha256 = await verifyReleaseAsset(apk, apkPath, { checksum }, checkAsset);
  const mirror = mirrorRepo && await publishMirror("android", version, apkPath, mirrorRepo, { verifiedSha: sha256 });

  writeRelease(root, "android", {
    version, url: `https://github.com/JinSooo/tacit/releases/tag/${tag}`, apk, sha256,
    ...(mirror && { mirrors: [mirror] }),
  });
  return version;
}

if (import.meta.main) {
  const version = await publishAndroidUpdate(process.argv.slice(2));
  console.log(`已把官网的 Android 最新版本改成 ${version}；提交后运行 bun site/build.ts 并部署。`);
}
