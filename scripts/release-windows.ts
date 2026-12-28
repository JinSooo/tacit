// 在 Windows 机器上运行（用 Bun）：构建前端、准备运行时、打 NSIS 安装包并签更新签名。
//   bun scripts/release-windows.ts <版本> (<更新私钥路径> | --sign-on-mac) [--bun-zip <bun-windows-x64-baseline.zip>] [--e2e]
// 产物在 dist/windows/：Tacit-<版本>-setup.exe 和同名 .sig。上传 Release 前不要改文件名。
// --e2e 只用来在测试机上演练安装和更新（构建里允许 TACIT_UPDATE_BASE 改更新源），产物带 -e2e，不能发布。
// 只在隔离的测试系统中运行。先把 TACIT_E2E_HOME 设为临时目录的绝对路径，更新服务使用回环地址。
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { sha256Hex, stageWindowsRuntime } from "./stage-runtime.ts";
import { checkVersions, installerName, parseReleaseArgs, tauriBuildArgs, tauriInstallerName, windowsCommandBuildArgs, windowsCommandResource } from "./windows-release.ts";

const root = join(import.meta.dir, "..");
const out = join(root, "dist", "windows");

function run(args: string[], cwd: string, env: Record<string, string> = {}) {
  const result = Bun.spawnSync(args, { cwd, stdout: "inherit", stderr: "inherit",
    env: { ...process.env, ...env, PATH: `${dirname(process.execPath)};${process.env.PATH ?? ""}` } });
  if (result.exitCode !== 0) throw new Error(`命令失败（${result.exitCode}）：${args[0]} ${args.slice(1, 4).join(" ")}`);
}

if (import.meta.main) {
  if (process.platform !== "win32") throw new Error("请在 Windows 机器上运行");
  const { version, key: keyArg, bunZip, e2e } = parseReleaseArgs(process.argv.slice(2));
  if (e2e && !isAbsolute(process.env.TACIT_E2E_HOME ?? "")) throw new Error("请把 TACIT_E2E_HOME 设为临时目录的绝对路径");
  const key = keyArg && resolve(keyArg);
  if (key && !existsSync(key)) throw new Error(`找不到更新私钥：${key}`);
  if (process.env.TACIT_ALLOW_MISSING_SHERPA !== undefined) throw new Error("请先清除 TACIT_ALLOW_MISSING_SHERPA，发布包必须包含录音组件");
  if (!key && (process.env.TAURI_SIGNING_PRIVATE_KEY || process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD)) {
    throw new Error("选择在 Mac 签名时，请先清除 Windows 打包环境里的签名密钥和密码");
  }

  const problems = checkVersions(version, {
    tauriConf: readFileSync(join(root, "windows/src-tauri/tauri.conf.json"), "utf8"),
    packageJson: readFileSync(join(root, "windows/package.json"), "utf8"),
    cargoLock: readFileSync(join(root, "windows/src-tauri/Cargo.lock"), "utf8"),
    cargoToml: readFileSync(join(root, "windows/src-tauri/Cargo.toml"), "utf8"),
  });
  if (problems.length) throw new Error(problems.join("\n"));

  if (!e2e) {
    const status = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: root });
    if (status.exitCode || status.stdout.length) throw new Error("请在干净的发版工作区构建 Windows 安装包");
    const tags = Bun.spawnSync(["git", "tag", "--points-at", "HEAD"], { cwd: root });
    if (tags.exitCode || !tags.stdout.toString().split(/\r?\n/).includes(`windows-v${version}`)) {
      throw new Error(`当前提交没有 windows-v${version} 这个 tag`);
    }
  }

  // 1. 前端：后台状态网页（随运行时）和窗口界面（`tauri build` 的 beforeBuildCommand 会再构建一次）。
  run([process.execPath, "install", "--frozen-lockfile"], root);
  run([process.execPath, "install", "--frozen-lockfile"], join(root, "windows"));
  run([process.execPath, "x", "vite", "build", "--config", "web/vite.config.ts", "--logLevel", "warn"], root);

  // 2. 录音用的 sherpa-onnx DLL（固定版本、校验 sha256，已就位则跳过）；release 构建缺了会直接失败。
  run([join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(root, "windows", "scripts", "fetch-sherpa.ps1")], root);
  run([process.execPath, join(root, "scripts", "build-whisper.ts")], root);
  run([process.execPath, join(root, "scripts", "build-qwen.ts")], root);

  // 3. 运行时：后台快照加固定版本的 bun.exe。
  const stage = join(out, "stage", "runtime");
  rmSync(join(out, "stage"), { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  await stageWindowsRuntime(root, stage, { cacheDir: join(out, "cache"), bunZip });

  const commandTarget = join(out, "command-target");
  const commandStage = join(out, "stage", windowsCommandResource);
  run(["cargo", ...windowsCommandBuildArgs(commandTarget, e2e)], root);
  mkdirSync(dirname(commandStage), { recursive: true });
  cpSync(join(commandTarget, "release", "tacit.exe"), commandStage);

  // 4. 安装包和更新签名。私钥只以路径交给 Tauri，不读进环境变量或输出。
  const bundle = join(root, "windows/src-tauri/target/release/bundle/nsis");
  rmSync(join(bundle, tauriInstallerName(version, e2e)), { force: true });
  rmSync(join(bundle, `${tauriInstallerName(version, e2e)}.sig`), { force: true });
  run([process.execPath, ...tauriBuildArgs({ e2e, signOnMac: !key })], join(root, "windows"), key ? {
    TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
  } : {});

  // 5. 收集产物，清掉暂存目录。
  const name = installerName(version, e2e);
  // Never leave a detached signature from an earlier attempt beside new bytes.
  rmSync(join(out, `${name}.sig`), { force: true });
  cpSync(join(bundle, tauriInstallerName(version, e2e)), join(out, name));
  if (key) cpSync(join(bundle, `${tauriInstallerName(version, e2e)}.sig`), join(out, `${name}.sig`));
  rmSync(join(out, "stage"), { recursive: true, force: true });
  const bytes = readFileSync(join(out, name));
  console.log(`${name}  ${statSync(join(out, name)).size} 字节  sha256 ${sha256Hex(bytes)}`);
  if (key) console.log(`${name}.sig  ${statSync(join(out, `${name}.sig`)).size} 字节`);
  else console.log("安装包还没有更新签名。请在 Mac 核对 SHA-256 并完成签名后再发布。");
  if (e2e) console.log("这是端到端测试构建，不要上传 Release。");
}
