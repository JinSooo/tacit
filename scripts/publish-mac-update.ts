// Mac 安装包上传到 GitHub Release 之后运行：把 site/src/latest.json 的 Mac 条目和 site/src/appcast.json
// 改成这一版，提交后部署官网，已装用户才会看到“可以更新了”并能在应用里直接更新。
// 签名来自 scripts/release-dmg.sh 写出的 dist/Tacit-<版本>.dmg.sparkle。
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { writeRelease } from "./latest-json.ts";
import { verifyReleaseAsset } from "./release-asset.ts";
import { verifySparkleUpdate } from "./release-signatures.ts";
import { publishReleaseMirror, releaseMirrorRepo, type ReleaseServices } from "./release-mirror.ts";

export async function publishMacUpdate(
  args: string[], root = join(import.meta.dir, ".."),
  { checkAsset, publishMirror = publishReleaseMirror }: ReleaseServices = {},
): Promise<string> {
  const mirrorRepo = releaseMirrorRepo(args);
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version as string;
  const dmg = join(root, "dist", `Tacit-${version}.dmg`);
  const signed = readFileSync(`${dmg}.sparkle`, "utf8");
  const edSignature = /sparkle:edSignature="([^"]+)"/.exec(signed)?.[1];
  const length = Number(/length="(\d+)"/.exec(signed)?.[1]);
  if (!edSignature || length !== statSync(dmg).size) throw new Error(`${dmg}.sparkle 与安装包不符，重新运行 scripts/release-dmg.sh`);

  const tag = `mac-v${version}`;
  const asset = `https://github.com/JinSooo/tacit/releases/download/${tag}/Tacit-${version}.dmg`;
  const checksum = readFileSync(`${dmg}.sha256`, "utf8");
  const build = readFileSync(join(root, "collector/build.sh"), "utf8");
  const key = /<key>SUPublicEDKey<\/key>\s*<string>([^<]+)<\/string>/.exec(build)?.[1];
  if (!key) throw new Error("找不到 Mac 的应用内更新公钥");
  const verifiedSha = await verifyReleaseAsset(asset, dmg, {
    checksum, verify: bytes => bytes.length === length && verifySparkleUpdate(bytes, key, edSignature),
  }, checkAsset);
  const mirror = mirrorRepo && await publishMirror("mac", version, dmg, mirrorRepo, { verifiedSha });

  writeRelease(root, "mac", {
    version, url: `https://github.com/JinSooo/tacit/releases/tag/${tag}`, ...(mirror && { mirrors: [mirror] }),
  }, { version, length, edSignature });
  return version;
}

if (import.meta.main) {
  const version = await publishMacUpdate(process.argv.slice(2));
  console.log(`已把官网的 Mac 最新版本改成 ${version}；提交后运行 bun site/build.ts 并部署。`);
}
