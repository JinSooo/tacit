// Windows 安装包上传到 GitHub Release 之后在 Mac 上运行：把 site/src/latest.json 的 windows 条目
// 和 site/src/windows-update.json 改成这一版。只改文件，不推送、不部署、不创建 Release。
//   bun scripts/publish-windows-update.ts <版本> [<Tacit-版本-setup.exe.sig 路径>]
// 签名文件默认是 dist/windows/Tacit-<版本>-setup.exe.sig（从打包的 Windows 机器拷回来）。
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { formatLatest, type Latest } from "./latest-json.ts";
import { buildUpdateManifest, installerName, installerUrl, isVersion, releasePage } from "./windows-release.ts";

const root = join(import.meta.dir, "..");

if (import.meta.main) {
  const [version, sigArg] = process.argv.slice(2);
  if (!version || !isVersion(version)) throw new Error("用法：bun scripts/publish-windows-update.ts <版本> [<.sig 路径>]");
  const conf = JSON.parse(readFileSync(join(root, "windows/src-tauri/tauri.conf.json"), "utf8")).version as string;
  if (conf !== version) throw new Error(`windows/src-tauri/tauri.conf.json 的版本是 ${conf}，不是 ${version}`);
  const sigPath = resolve(sigArg ?? join(root, "dist", "windows", `${installerName(version)}.sig`));
  const signature = readFileSync(sigPath, "utf8").trim();
  if (!signature) throw new Error(`${sigPath} 是空的`);

  const asset = installerUrl(version);
  const head = await fetch(asset, { method: "HEAD", redirect: "follow" });
  if (!head.ok) throw new Error(`Release 上还没有 ${asset}（HTTP ${head.status}），先上传安装包`);

  const latestPath = join(root, "site/src/latest.json");
  const latest = JSON.parse(readFileSync(latestPath, "utf8")) as Latest;
  latest.windows = { version, url: releasePage(version) };
  writeFileSync(latestPath, formatLatest(latest));
  const manifest = buildUpdateManifest({ version, signature, pubDate: new Date().toISOString() });
  writeFileSync(join(root, "site/src/windows-update.json"), JSON.stringify(manifest, null, 2) + "\n");
  console.log(`已把官网的 Windows 最新版本改成 ${version}；提交后运行 bun site/build.ts 并部署。`);
}
