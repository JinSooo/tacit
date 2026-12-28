// Windows 安装包上传到 GitHub Release 之后在 Mac 上运行：把 site/src/latest.json 的 windows 条目
// 和 site/src/windows-update.json 改成这一版。默认也会上传安装包到魔搭。
//   bun scripts/publish-windows-update.ts <版本> [<Tacit-版本-setup.exe.sig 路径>] [--skip-mirror]
// 安装包与签名文件默认在 dist/windows/（从打包的 Windows 机器拷回来）。
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeRelease } from "./latest-json.ts";
import { verifyReleaseAsset } from "./release-asset.ts";
import { verifyTauriUpdate } from "./release-signatures.ts";
import { publishReleaseMirror, releaseMirrorRepo, type ReleaseServices } from "./release-mirror.ts";
import { buildUpdateManifest, installerName, installerUrl, isVersion, releasePage } from "./windows-release.ts";

const root = join(import.meta.dir, "..");

export async function publishWindowsUpdate(
  args: string[], repoRoot = root,
  { checkAsset, publishMirror = publishReleaseMirror }: ReleaseServices = {},
): Promise<string> {
  const [version, sigArg] = args.filter(arg => arg !== "--skip-mirror");
  if (!version || !isVersion(version)) throw new Error("用法：bun scripts/publish-windows-update.ts <版本> [<.sig 路径>] [--skip-mirror]");
  const mirrorRepo = releaseMirrorRepo(args);
  const config = JSON.parse(readFileSync(join(repoRoot, "windows/src-tauri/tauri.conf.json"), "utf8"));
  const conf = config.version as string;
  if (conf !== version) throw new Error(`windows/src-tauri/tauri.conf.json 的版本是 ${conf}，不是 ${version}`);
  const sigPath = resolve(sigArg ?? join(repoRoot, "dist", "windows", `${installerName(version)}.sig`));
  const signed = readFileSync(sigPath, "utf8");
  const signature = signed.trim();
  if (!signature) throw new Error(`${sigPath} 是空的`);

  const asset = installerUrl(version);
  const installer = join(dirname(sigPath), installerName(version));
  const key = config.plugins?.updater?.pubkey;
  if (typeof key !== "string" || !key) throw new Error("找不到 Windows 的应用内更新公钥");
  const verifiedSha = await verifyReleaseAsset(asset, installer, {
    signature: signed, verify: bytes => verifyTauriUpdate(bytes, key, signature, version),
  }, checkAsset);
  const mirror = mirrorRepo && await publishMirror("windows", version, installer, mirrorRepo, { verifiedSha });

  const manifest = buildUpdateManifest({ version, signature, pubDate: new Date().toISOString() });
  writeRelease(repoRoot, "windows", {
    version, url: releasePage(version), ...(mirror && { mirrors: [mirror] }),
  }, manifest);
  return version;
}

if (import.meta.main) {
  const version = await publishWindowsUpdate(process.argv.slice(2));
  console.log(`已把官网的 Windows 最新版本改成 ${version}；提交后运行 bun site/build.ts 并部署。`);
}
