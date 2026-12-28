// Windows 发版用到的固定名字和格式：release-windows.ts（在 Windows 上打包）和
// publish-windows-update.ts（在 Mac 上改官网文件）共用，名字只在这里写一次。
export const REPO = "JinSooo/tacit";
/** Tauri 更新器清单里 Windows x64 的平台键。 */
export const PLATFORM_KEY = "windows-x86_64";

export const windowsTag = (version: string) => `windows-v${version}`;
export const releasePage = (version: string) => `https://github.com/${REPO}/releases/tag/${windowsTag(version)}`;
/** `e2e` 是端到端测试专用构建（可以改更新源），文件名带 `-e2e`，不会和正式安装包混淆。 */
export const installerName = (version: string, e2e = false) => `Tacit-${version}${e2e ? "-e2e" : ""}-setup.exe`;
export const installerUrl = (version: string) => `https://github.com/${REPO}/releases/download/${windowsTag(version)}/${installerName(version)}`;
/** Tauri 的 NSIS 默认产物名。端到端构建用自己的应用名，能和装好的 Tacit 并存。 */
export const tauriInstallerName = (version: string, e2e = false) => `Tacit${e2e ? "E2E" : ""}_${version}_x64-setup.exe`;

export const isVersion = (value: string) => /^\d+\.\d+\.\d+$/.test(value);

export interface VersionSources { tauriConf: string; packageJson: string; cargoToml: string; cargoLock: string }

/** 版本号以 tauri.conf.json 为准，windows/package.json、Cargo.toml 和 Cargo.lock 必须一致，发版参数也必须是它。 */
export function checkVersions(requested: string, sources: VersionSources): string[] {
  const found = {
    "Cargo.lock": /^name = "tacit"\r?\nversion = "([^"]+)"/m.exec(sources.cargoLock)?.[1] ?? "(没找到)",
    "tauri.conf.json": JSON.parse(sources.tauriConf).version as string,
    "windows/package.json": JSON.parse(sources.packageJson).version as string,
    "Cargo.toml": /^\[package\][^[]*?^version\s*=\s*"([^"]+)"/ms.exec(sources.cargoToml)?.[1] ?? "(没找到)",
  };
  const problems: string[] = [];
  if (!isVersion(requested)) problems.push(`版本号 ${requested} 不是 x.y.z`);
  for (const [file, version] of Object.entries(found)) {
    if (version !== requested) problems.push(`${file} 的版本是 ${version}，不是 ${requested}`);
  }
  return problems;
}

export const windowsCommandResource = "bin/tacit.exe";
export const windowsCommandStage = `../../dist/windows/stage/${windowsCommandResource}`;

export const windowsCommandBuildArgs = (targetDir: string, e2e: boolean) =>
  ["build", "--locked", "--release", "--manifest-path", "windows/src-tauri/command/Cargo.toml", "--target-dir", targetDir,
    ...(e2e ? ["--features", "e2e"] : [])];

/** `tauri build` 的参数。只有显式要求端到端构建才带 test-update-base 和允许 http 更新源的配置；正式构建绝不带。 */
export function tauriBuildArgs(options: { e2e: boolean; signOnMac?: boolean }): string[] {
  return ["x", "tauri", "build", "--config", "src-tauri/windows/release.conf.json", "--bundles", "nsis",
    ...(options.signOnMac ? ["--config", JSON.stringify({ bundle: { createUpdaterArtifacts: false } })] : []),
    ...(options.e2e ? ["--config", "src-tauri/windows/e2e.conf.json", "--features", "test-update-base"] : [])];
}

/** Tauri 更新器读的静态清单（官网 /windows-update.json）。 */
export function buildUpdateManifest(options: { version: string; signature: string; pubDate: string }) {
  return {
    version: options.version,
    notes: "",
    pub_date: options.pubDate,
    platforms: { [PLATFORM_KEY]: { signature: options.signature.trim(), url: installerUrl(options.version) } },
  };
}

const USAGE = "用法：bun scripts/release-windows.ts <版本> (<更新私钥路径> | --sign-on-mac) [--bun-zip <路径>] [--e2e]";

export function parseReleaseArgs(argv: string[]) {
  const positional: string[] = [];
  let bunZip: string | undefined;
  let e2e = false, signOnMac = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--e2e") e2e = true;
    else if (arg === "--sign-on-mac") signOnMac = true;
    else if (arg === "--bun-zip") { bunZip = argv[++i]; if (!bunZip || bunZip.startsWith("--")) throw new Error(USAGE); }
    else if (arg.startsWith("--")) throw new Error(`不认识的参数 ${arg}\n${USAGE}`);
    else positional.push(arg);
  }
  if (positional.length !== (signOnMac ? 1 : 2) || (!signOnMac && !positional[1])) throw new Error(USAGE);
  return { version: positional[0]!, key: signOnMac ? undefined : positional[1], bunZip, e2e };
}
