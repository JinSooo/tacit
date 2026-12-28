import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatLatest } from "./latest-json.ts";
import { publishWindowsUpdate } from "./publish-windows-update.ts";
import { MODELSCOPE_REPO } from "./release-mirror.ts";
import { BUN_WINDOWS, fetchBunWindows, stageRuntime, WINDOWS_PREBUILD } from "./stage-runtime.ts";
import {
  buildUpdateManifest, checkVersions, installerName, installerUrl, PLATFORM_KEY, parseReleaseArgs, releasePage,
  tauriBuildArgs, tauriInstallerName, windowsTag, windowsCommandBuildArgs, windowsCommandResource, windowsCommandStage,
} from "./windows-release.ts";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const tauriConf = JSON.parse(read("windows/src-tauri/tauri.conf.json"));

test("Windows publishes only a verified mirror and --skip-mirror removes the previous link", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-windows-update-"));
  try {
    for (const folder of ["windows/src-tauri", "dist/windows", "site/src"]) {
      mkdirSync(join(dir, folder), { recursive: true });
    }
    const version = "1.2.3";
    const installer = join(dir, "dist/windows", installerName(version));
    writeFileSync(installer, "example installer");
    // A detached test signature over "example installer". Only the public fixture is retained.
    const pubkey = "dW50cnVzdGVkIGNvbW1lbnQ6IHRlc3Qga2V5ClJXUjBaWE4wWlhJd01jMXdkN09zR08wQ2Ezb2xCY3d5eVV4TjdWRWg1UStrVEU1eTBjU1NQVFV6Cg==";
    const signature = "dW50cnVzdGVkIGNvbW1lbnQ6IHRlc3QgZmlsZQpSVVIwWlhOMFpYSXdNVHlSL0xua3lwWkI1NUJIdjdzN0thWDQ4MkZqZkNxRHJ4R0V0K05TZkpSR1p2T2JWc3k0cFQ5cEx4K2VKckZPemZTVnl0SG16eWpFVklyaVY5eFppd0k9CnRydXN0ZWQgY29tbWVudDogdGltZXN0YW1wOjE3MDQwNjcyMDAJZmlsZTpUYWNpdC0xLjIuMy1zZXR1cC5leGUJcHJlaGFzaGVkCmNieXJTTnZnT1E0WXNpNWIwclVxbElrU1JpUHROUXJldGREdVlSUmFBMTB2c2VraEM4OWI3MHlldXFOOWxSdWNzQWpaK24vbVJReVlQbTJaOEVCZ0N3PT0K";
    writeFileSync(`${installer}.sig`, signature + "\n");
    writeFileSync(join(dir, "windows/src-tauri/tauri.conf.json"), JSON.stringify({ version, plugins: { updater: { pubkey } } }));
    const latestPath = join(dir, "site/src/latest.json");
    const manifestPath = join(dir, "site/src/windows-update.json");
    const existing = formatLatest({ mac: { version: "2.3.4", url: "https://example.org/mac" } });
    writeFileSync(latestPath, existing);

    const checkAsset = async (url: string, init: RequestInit) => {
      expect(init.method).toBe("GET");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      if (url === installerUrl(version) + ".sig") return new Response(signature + "\n");
      expect(url).toBe(installerUrl(version));
      return new Response("example installer");
    };
    const mirror = "https://example.org/Tacit-1.2.3-setup.exe";
    let uploads = 0;
    const publishMirror = async (platform: string, mirrorVersion: string, artifact: string, repo: string) => {
      expect([platform, mirrorVersion, artifact, repo]).toEqual(["windows", version, installer, MODELSCOPE_REPO]);
      expect(readFileSync(artifact, "utf8")).toBe("example installer");
      if (++uploads === 1) throw new Error("fake SHA-256 mismatch");
      return mirror;
    };
    await expect(publishWindowsUpdate(["1.2.2"], dir, { checkAsset, publishMirror })).rejects.toThrow("不是 1.2.2");
    const config = join(dir, "windows/src-tauri/tauri.conf.json");
    const newer = "1.2.4";
    const renamed = join(dir, "dist/windows", installerName(newer));
    writeFileSync(config, JSON.stringify({ version: newer, plugins: { updater: { pubkey } } }));
    writeFileSync(renamed, readFileSync(installer));
    writeFileSync(renamed + ".sig", signature + "\n");
    await expect(publishWindowsUpdate([newer, "--skip-mirror"], dir, {
      checkAsset: async url => new Response(url.endsWith(".sig") ? signature + "\n" : "example installer"),
      publishMirror,
    })).rejects.toThrow("更新签名");
    writeFileSync(config, JSON.stringify({ version, plugins: { updater: { pubkey } } }));
    // Neither another installer nor a modified trusted comment may reach a mirror.
    writeFileSync(installer, "example installeX");
    await expect(publishWindowsUpdate([version], dir, { checkAsset, publishMirror })).rejects.toThrow("更新签名");
    writeFileSync(installer, "example installer");
    const altered = Buffer.from(signature, "base64").toString().replace("timestamp:1", "timestamp:2");
    writeFileSync(`${installer}.sig`, Buffer.from(altered).toString("base64"));
    await expect(publishWindowsUpdate([version], dir, { checkAsset, publishMirror })).rejects.toThrow("更新签名");
    writeFileSync(`${installer}.sig`, signature + "\n");
    await expect(publishWindowsUpdate([version], dir, {
      checkAsset: async () => new Response(null, { status: 404 }), publishMirror,
    })).rejects.toThrow("HTTP 404");
    // A 200 and even an identical Content-Length cannot prove which build was uploaded.
    await expect(publishWindowsUpdate([version, "--skip-mirror"], dir, {
      checkAsset: async () => new Response("example installeX"), publishMirror,
    })).rejects.toThrow("SHA-256");
    await expect(publishWindowsUpdate([version, "--skip-mirror"], dir, {
      checkAsset: async (url, init) => url.endsWith(".sig") ? new Response("stale signature") : checkAsset(url, init),
      publishMirror,
    })).rejects.toThrow(".sig");
    expect(uploads).toBe(0);
    expect(readFileSync(latestPath, "utf8")).toBe(existing);
    expect(existsSync(manifestPath)).toBe(false);
    await expect(publishWindowsUpdate([version], dir, { checkAsset, publishMirror })).rejects.toThrow("SHA-256");
    expect(readFileSync(latestPath, "utf8")).toBe(existing);
    expect(existsSync(manifestPath)).toBe(false);

    await publishWindowsUpdate([version], dir, { checkAsset, publishMirror });
    const entry = { version, url: releasePage(version) };
    expect(JSON.parse(readFileSync(latestPath, "utf8"))).toEqual({ ...JSON.parse(existing), windows: { ...entry, mirrors: [mirror] } });
    expect(JSON.parse(readFileSync(manifestPath, "utf8")).platforms[PLATFORM_KEY]).toEqual({
      url: installerUrl(version), signature,
    });

    await publishWindowsUpdate([version, "--skip-mirror"], dir, { checkAsset, publishMirror });
    expect(uploads).toBe(2);
    expect(JSON.parse(readFileSync(latestPath, "utf8")).windows).toEqual(entry);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("随包 Bun 的版本、下载地址和校验值写死", () => {
  expect(BUN_WINDOWS.version).toBe("1.4.5");
  expect(BUN_WINDOWS.url).toBe("https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-windows-x64-baseline.zip");
  expect(BUN_WINDOWS.sha256).toBe("3c081c73865e7a3453a9d514cc2ba3d699880621bcf67bb17241ff5194cb1d4b");
  expect(WINDOWS_PREBUILD).toBe("win32-x64.node");
});

test("Bun 压缩包与固定校验值不符时拒绝使用", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-bunzip-"));
  try {
    const fake = join(dir, "fake.zip");
    writeFileSync(fake, "not bun");
    await expect(fetchBunWindows(join(dir, "cache"), fake)).rejects.toThrow("sha256");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Windows 运行目录只保留 win32-x64 的 SQLite 原生模块", () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-stage-"));
  try {
    const src = join(dir, "src");
    for (const part of ["hub/src", "packages/record", "schema", "plugins", "web/dist"]) {
      mkdirSync(join(src, part), { recursive: true });
      writeFileSync(join(src, part, "file.txt"), part);
    }
    writeFileSync(join(src, "bun.lock"), "");
    writeFileSync(join(src, "package.json"), JSON.stringify({ dependencies: { "better-sqlite3-multiple-ciphers": "1" } }));
    const pkg = join(src, "node_modules/better-sqlite3-multiple-ciphers");
    mkdirSync(join(pkg, "prebuilds"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "better-sqlite3-multiple-ciphers" }));
    for (const name of ["win32-x64.node", "win32-arm64.node", "darwin-arm64.node"]) writeFileSync(join(pkg, "prebuilds", name), name);
    const dest = join(dir, "runtime");
    stageRuntime(src, dest, { prebuild: WINDOWS_PREBUILD });
    expect(readdirSync(join(dest, "node_modules/better-sqlite3-multiple-ciphers/prebuilds"))).toEqual(["win32-x64.node"]);
    expect(existsSync(join(dest, "hub/src/file.txt"))).toBe(true);
    expect(existsSync(join(dest, "web/dist/file.txt"))).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("发版名字：tag、安装包、Release 地址", () => {
  expect(windowsTag("0.1.0")).toBe("windows-v0.1.0");
  expect(installerName("0.1.0")).toBe("Tacit-0.1.0-setup.exe");
  expect(installerName("0.1.0", true)).toBe("Tacit-0.1.0-e2e-setup.exe");
  expect(tauriInstallerName("0.1.0")).toBe("Tacit_0.1.0_x64-setup.exe");
  expect(tauriInstallerName("0.1.0", true)).toBe("TacitE2E_0.1.0_x64-setup.exe");
  expect(releasePage("0.1.0")).toBe("https://github.com/JinSooo/tacit/releases/tag/windows-v0.1.0");
  expect(installerUrl("0.1.0")).toBe("https://github.com/JinSooo/tacit/releases/download/windows-v0.1.0/Tacit-0.1.0-setup.exe");
});

test("更新清单是 Tauri 静态格式，指向 Release 里的安装包", () => {
  const manifest = buildUpdateManifest({ version: "0.1.0", signature: "c2ln\n", pubDate: "2026-11-29T00:00:00.000Z" });
  expect(PLATFORM_KEY).toBe("windows-x86_64");
  expect(manifest).toEqual({
    version: "0.1.0", notes: "", pub_date: "2026-11-29T00:00:00.000Z",
    platforms: { "windows-x86_64": { signature: "c2ln", url: "https://github.com/JinSooo/tacit/releases/download/windows-v0.1.0/Tacit-0.1.0-setup.exe" } },
  });
});

test("发版前核对四处版本号", () => {
  const sources = { tauriConf: read("windows/src-tauri/tauri.conf.json"), packageJson: read("windows/package.json"), cargoToml: read("windows/src-tauri/Cargo.toml"), cargoLock: read("windows/src-tauri/Cargo.lock") };
  const version = tauriConf.version as string;
  expect(checkVersions(version, sources)).toEqual([]);
  expect(checkVersions("9.9.9", sources)).toHaveLength(4);
  expect(checkVersions(version, { ...sources, cargoLock: '[[package]]\nname = "tacit"\nversion = "0.0.1"\n' }))
    .toEqual(["Cargo.lock 的版本是 0.0.1，不是 " + version]);
  expect(checkVersions("v1", sources).length).toBeGreaterThan(0);
  expect(checkVersions(version, { ...sources, packageJson: '{"version":"0.0.1"}' })).toEqual(["windows/package.json 的版本是 0.0.1，不是 " + version]);
});

test("发版命令行：正式构建绝不带测试更新源", () => {
  expect(parseReleaseArgs(["0.1.0", "key"])).toEqual({ version: "0.1.0", key: "key", bunZip: undefined, e2e: false });
  expect(parseReleaseArgs(["0.1.0", "key", "--bun-zip", "b.zip", "--e2e"])).toEqual({ version: "0.1.0", key: "key", bunZip: "b.zip", e2e: true });
  expect(() => parseReleaseArgs(["0.1.0"])).toThrow("用法");
  expect(() => parseReleaseArgs(["0.1.0", "key", "--sign-on-mac"])).toThrow("用法");
  expect(() => parseReleaseArgs(["0.1.0", "key", "--bun-zip", "--e2e"])).toThrow("用法");
  const separate = parseReleaseArgs(["0.1.0", "--sign-on-mac", "--bun-zip", "b.zip"]);
  expect(separate).toEqual({ version: "0.1.0", key: undefined, bunZip: "b.zip", e2e: false });
  const build = tauriBuildArgs({ e2e: separate.e2e, signOnMac: !separate.key });
  expect(build).toContain('{"bundle":{"createUpdaterArtifacts":false}}');
  expect(build).not.toContain("--features");
  expect(tauriBuildArgs({ e2e: false }).join(" ")).not.toContain("createUpdaterArtifacts");
  expect(() => parseReleaseArgs(["0.1.0", "key", "--features"])).toThrow("不认识");
  expect(tauriBuildArgs({ e2e: false }).join(" ")).not.toContain("feature");
  expect(tauriBuildArgs({ e2e: false }).join(" ")).not.toContain("e2e");
  expect(tauriBuildArgs({ e2e: true })).toContain("test-update-base");
  expect(tauriBuildArgs({ e2e: true })).toContain("src-tauri/windows/e2e.conf.json");
  // 允许 http 更新源只出现在端到端配置里，正式配置里没有。
  for (const text of [read("windows/src-tauri/tauri.conf.json"), read("windows/src-tauri/windows/release.conf.json")]) {
    expect(text).not.toContain("dangerousInsecureTransportProtocol");
  }
  expect(read("windows/src-tauri/windows/e2e.conf.json")).toContain("dangerousInsecureTransportProtocol");
  expect(read("windows/src-tauri/Cargo.toml")).toMatch(/\[features\]\n(?:#.*\n)*test-update-base = \["dep:updater-http"\]\n/);
  expect(read("windows/src-tauri/Cargo.toml")).not.toMatch(/^default\s*=/m);
});

test("更新源只在测试构建里能改，发行版固定线上地址", () => {
  const rust = read("windows/src-tauri/src/updater.rs");
  // 读 TACIT_UPDATE_BASE 的那一处必须被 test-update-base 特性包着，别处不许读它。
  const gated = /#\[cfg\(feature = "test-update-base"\)\]\s*return std::env::var\("TACIT_UPDATE_BASE"\)/.test(rust);
  expect(gated).toBe(true);
  expect(rust.match(/std::env::var\("TACIT_UPDATE_BASE"\)/g)).toHaveLength(1);
  const base = /pub const UPDATE_BASE: &str = "([^"]+)"/.exec(rust)![1];
  expect(base).toBe("https://tacit.jinso.top");
  expect(tauriConf.plugins.updater.endpoints).toEqual([`${base}/windows-update.json`]);
  expect(rust).toContain('const LATEST_PATH: &str = "/latest.json"');
});

test("更新公钥已写进配置，安装包按当前用户装、不要求管理员", () => {
  const key = Buffer.from(tauriConf.plugins.updater.pubkey, "base64").toString();
  expect(key).toStartWith("untrusted comment: minisign public key");
  expect(tauriConf.plugins.updater.windows.installMode).toBe("passive");
  const release = JSON.parse(read("windows/src-tauri/windows/release.conf.json")).bundle;
  expect(release.targets).toEqual(["nsis"]);
  expect(release.createUpdaterArtifacts).toBe(true);
  expect(release.windows.nsis.installMode).toBe("currentUser");
  const appIcon = tauriConf.bundle.icon.find((path: string) => path.endsWith(".ico"));
  expect(appIcon).toBeDefined();
  expect(release.windows.nsis.installerIcon).toBe(appIcon);
  expect(release.resources).toMatchObject({
    "../../dist/windows/stage/runtime": "runtime",
    "../vendor/whisper/tacit_whisper.dll": "tacit_whisper.dll",
    "../vendor/whisper/tacit_whisper_avx2.dll": "tacit_whisper_avx2.dll",
    "../vendor/qwen/tacit_qwen.dll": "tacit_qwen.dll",
    "../vendor/qwen/qwen-asr-LICENSE.txt": "licenses/qwen-asr-LICENSE.txt",
    "../vendor/qwen/qwen3-asr-model-LICENSE.txt": "licenses/qwen3-asr-model-LICENSE.txt",
  });
  expect(Object.values(release.resources).some(name => String(name).endsWith(".bin"))).toBe(false);
});

const qwenDll = join(root, "windows/vendor/qwen/tacit_qwen.dll");
test.skipIf(process.platform !== "win32" || !existsSync(qwenDll))("Qwen DLL 可加载，坏模型静默失败并保留子进程", () => {
  const dir = mkdtempSync(join(tmpdir(), "tacit-qwen-"));
  try {
    const corrupt = join(dir, "虚构 模型");
    mkdirSync(corrupt);
    // A full header pointing past the end of the file must be rejected before reading weights.
    const header = Buffer.from('{"thinker.audio_tower.conv2d1.weight":{"dtype":"BF16","shape":[1],"data_offsets":[100,102]}}');
    const size = Buffer.alloc(8);
    size.writeBigUInt64LE(BigInt(header.length));
    writeFileSync(join(corrupt, "model.safetensors"), Buffer.concat([size, header]));
    const smokeTest = `
      import { dlopen } from "bun:ffi";
      const [dll, missing, corrupt] = process.argv.slice(-3);
      const lib = dlopen(dll, {
        tacit_qwen_open: { args: ["ptr", "ptr"], returns: "ptr" },
        tacit_qwen_set_prompt: { args: ["ptr", "ptr"], returns: "i32" },
        tacit_qwen_decode: { args: ["ptr", "ptr", "i32"], returns: "ptr" },
        tacit_qwen_close: { args: ["ptr"], returns: "void" },
        tacit_qwen_free_text: { args: ["ptr"], returns: "void" },
      });
      for (const model of [missing, corrupt]) {
        if (lib.symbols.tacit_qwen_open(Buffer.from(model + "\\0"), Buffer.alloc(1))) process.exitCode = 1;
      }
      lib.close();
    `;
    for (const fallback of ["", "1"]) {
      const env = { ...process.env };
      delete env.TACIT_QWEN_DISABLE_AVX2;
      if (fallback) env.TACIT_QWEN_DISABLE_AVX2 = fallback;
      const result = Bun.spawnSync([process.execPath, "-e", smokeTest, qwenDll, join(dir, "missing"), corrupt], { env });
      expect({ code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() })
        .toEqual({ code: 0, stdout: "", stderr: "" });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("安装和卸载只结束安装目录里的 Tacit 与 bun，不碰数据目录", () => {
  const hooks = read("windows/src-tauri/windows/hooks.nsh");
  expect(hooks).toContain("$INSTDIR");
  expect(hooks).toMatch(/NSIS_HOOK_PREINSTALL[\s\S]*TacitStopProcesses/);
  expect(hooks).toMatch(/NSIS_HOOK_PREUNINSTALL[\s\S]*TacitStopProcesses/);
  expect(hooks).not.toContain("record-anything");
  expect(hooks).not.toMatch(/LOCALAPPDATA|APPDATA/);
  expect(hooks).not.toContain("/IM");
  // NSIS has no `$"` escape: it went into the registry as is and broke the .zip and tacit:// commands (2026-12-18 test install).
  expect(hooks).not.toContain('$"');
});

test("官网 latest.json 的 windows 条目与更新清单一致，且不比正在发的版本新", () => {
  const latest = JSON.parse(read("site/src/latest.json")).windows as { version: string; url: string };
  expect(Bun.semver.order(latest.version, tauriConf.version)).toBeLessThanOrEqual(0);
  expect(latest.url).toBe(releasePage(latest.version));
  const manifestPath = join(root, "site/src/windows-update.json");
  if (existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.version).toBe(latest.version);
    expect(manifest.platforms[PLATFORM_KEY].url).toBe(installerUrl(latest.version));
    expect(manifest.platforms[PLATFORM_KEY].signature.length).toBeGreaterThan(0);
  } else {
    // 还没发过 Windows 版：占位条目 0.0.0，更新器没有清单可读。
    expect(latest.version).toBe("0.0.0");
  }
});

test("latest.json 改一个平台的条目时，其余平台原样保留", () => {
  const current = read("site/src/latest.json");
  expect(formatLatest(JSON.parse(current))).toBe(current);
  const parsed = JSON.parse(current);
  parsed.windows = { version: "0.1.0", url: releasePage("0.1.0") };
  const next = JSON.parse(formatLatest(parsed));
  expect(next.mac).toEqual(JSON.parse(current).mac);
  expect(next.android).toEqual(JSON.parse(current).android);
  expect(next.windows.version).toBe("0.1.0");
  // Mac 发版脚本改 mac 条目后也不能丢掉 windows。
  const afterMac = JSON.parse(formatLatest({ ...JSON.parse(current), mac: { version: "9.9.9", url: "u" } }));
  expect(afterMac.windows).toEqual(JSON.parse(current).windows);
});

test("Windows bundles the console launcher in bin, leaving Tacit.exe at the root", () => {
  const config = JSON.parse(read("windows/src-tauri/windows/release.conf.json"));
  expect(config.bundle.resources[windowsCommandStage]).toBe(windowsCommandResource);
  expect(tauriConf.mainBinaryName).toBe("Tacit");
  expect(windowsCommandResource).toBe("bin/tacit.exe");
  const build = windowsCommandBuildArgs("target", false);
  expect(build).toContain("windows/src-tauri/command/Cargo.toml");
  expect(windowsCommandBuildArgs("target", true)).toEqual([...build, "--features", "e2e"]);
  expect(read("windows/src-tauri/command/Cargo.toml")).not.toContain("tauri =");
});
