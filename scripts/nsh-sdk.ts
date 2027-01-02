// NSH bytecode is coupled to the engine in every host.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export const version = "0.12.0";
const sdk: Record<string, string> = {
  "linux-arm64": "f944b07238214d1e625d49dde7a15652d838f759e44524fbe62a3a9ba0d3cbf3",
  "linux-x86_64": "51bfac1ad4a0cda659142aa786fb90de2f141ef26c8c93571348c13a9a693cb0",
  "macos-arm64": "630bf19f5a5c056029a3d6d87053ba3432773b0d5abc936663c8932dd75ed5b2",
  "macos-x86_64": "c916ac8ee3759f7e00db51b7b743e4acc367d6373632f37e61d9b019d578a10f",
  "windows-arm64": "d1f85ef423a95f34018ac3995e8ffd6a31f163f0d7d5bff82ad8c7e27293a606",
  "windows-x86_64": "d2301b25c0356f74ff3fdbcf738a527f0eaec168ede43b5263639e7460073430",
};

export function run(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { env: process.env, stdout: "inherit", stderr: "inherit", stdin: "inherit" });
  if (!result.success) throw new Error("Failed to run " + cmd[0] + " (exit " + result.exitCode + ")");
}

function matchesCompiler(binary: string) {
  const result = Bun.spawnSync([binary, "--version"]);
  return result.success && result.stdout.toString().trim().split(/\s+/)[1] === version;
}

export function compiler() {
  const local = Bun.which("nsh");
  if (local && matchesCompiler(local)) return local;
  const windows = process.platform === "win32";
  const platform = windows ? "windows" : process.platform === "darwin" ? "macos" : process.platform;
  const name = platform + "-" + (process.arch === "x64" ? "x86_64" : process.arch);
  if (!sdk[name]) throw new Error("No NSH SDK for " + name);
  const root = join(homedir(), ".cache", "tacit-nsh");
  const home = join(root, version + "-" + name);
  const binary = join(home, "bin", windows ? "nsh.exe" : "nsh");
  if (!existsSync(binary)) {
    mkdirSync(root, { recursive: true });
    const temp = mkdtempSync(join(root, "download-"));
    try {
      const file = "nsh-" + name + (windows ? ".zip" : ".tar.gz");
      const archive = join(temp, file);
      run(
        "curl",
        "-fLsS",
        "--retry",
        "3",
        "-o",
        archive,
        "https://github.com/longbridge/nsh/releases/download/v" + version + "/" + file,
      );
      if (createHash("sha256").update(readFileSync(archive)).digest("hex") !== sdk[name])
        throw new Error("NSH archive checksum mismatch");
      run("tar", "-xf", archive, "-C", temp);
      if (!existsSync(binary)) renameSync(join(temp, "nsh"), home);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (!matchesCompiler(binary)) throw new Error("The cached NSH compiler does not match " + version);
  process.env.NSH_HOME = home;
  return binary;
}
