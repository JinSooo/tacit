// 在 Windows 机器上运行（用 Bun）：构建前端、准备运行时、打 NSIS 安装包并签更新签名。
//   bun scripts/release-windows.ts <版本> <更新私钥路径> [--bun-zip <bun-windows-x64-baseline.zip>] [--e2e]
// 产物在 dist/windows/：Tacit-<版本>-setup.exe 和同名 .sig。上传 Release 前不要改文件名。
// --e2e 只用来在测试机上演练安装和更新（构建里允许 TACIT_UPDATE_BASE 改更新源），产物带 -e2e，不能发布。
// 先设 TACIT_E2E_HOME 为一个临时目录：测试版的数据、用户目录都固定在里面，应用名是 TacitE2E，不碰装好的 Tacit。
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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
  if (e2e && !process.env.TACIT_E2E_HOME) throw new Error("端到端构建要先设 TACIT_E2E_HOME（一个临时目录）");
  const key = resolve(keyArg);
  if (!existsSync(key)) throw new Error(`找不到更新私钥：${key}`);

  const problems = checkVersions(version, {
    tauriConf: readFileSync(join(root, "windows/src-tauri/tauri.conf.json"), "utf8"),
    packageJson: readFileSync(join(root, "windows/package.json"), "utf8"),
    cargoToml: readFileSync(join(root, "windows/src-tauri/Cargo.toml"), "utf8"),
  });
  if (problems.length) throw new Error(problems.join("\n"));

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
  run([process.execPath, ...tauriBuildArgs({ e2e })], join(root, "windows"), {
    TAURI_SIGNING_PRIVATE_KEY: key, TAURI_SIGNING_PRIVATE_KEY_PASSWORD: process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "",
  });

  // 5. 收集产物，清掉暂存目录。
  const name = installerName(version, e2e);
  cpSync(join(bundle, tauriInstallerName(version, e2e)), join(out, name));
  cpSync(join(bundle, `${tauriInstallerName(version, e2e)}.sig`), join(out, `${name}.sig`));
  rmSync(join(out, "stage"), { recursive: true, force: true });
  const bytes = readFileSync(join(out, name));
  console.log(`${name}  ${statSync(join(out, name)).size} 字节  sha256 ${sha256Hex(bytes)}`);
  console.log(`${name}.sig  ${statSync(join(out, `${name}.sig`)).size} 字节`);
  if (e2e) console.log("这是端到端测试构建，不要上传 Release。");
}
