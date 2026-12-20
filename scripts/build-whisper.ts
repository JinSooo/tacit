// Build the small, bundled recovery runtime. The weights are provisioned separately on demand.
import { existsSync } from "node:fs";
import { join } from "node:path";

export function cmake(): string[] {
  const binary = Bun.which("cmake");
  if (binary) return [binary];
  if (process.platform === "win32") {
    const finder = join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
      "Microsoft Visual Studio", "Installer", "vswhere.exe");
    if (existsSync(finder)) {
      const found = Bun.spawnSync([finder, "-latest", "-products", "*", "-find",
        "Common7\\IDE\\CommonExtensions\\Microsoft\\CMake\\CMake\\bin\\cmake.exe"]);
      const path = found.stdout.toString().trim();
      if (path && existsSync(path)) return [path];
    }
  }
  const uvx = Bun.which("uvx");
  if (uvx) return [uvx, "--from", "cmake==3.31.6", "cmake"];
  throw new Error("Install CMake 3.24 or newer to build the native transcription libraries.");
}

if (import.meta.main) buildWhisper();

function buildWhisper() {
  const root = join(import.meta.dir, "..");
  const windows = process.platform === "win32";
  if (!windows && process.platform !== "darwin") throw new Error("Build on macOS or Windows.");
  const vendor = join(root, windows ? "windows" : "collector", "vendor", "whisper");
  const cache = join(root, "node_modules", ".cache", "tacit-whisper", process.platform);
  const tool = cmake();
  function run(args: string[]) {
    const result = Bun.spawnSync([...tool, ...args], { stdout: "inherit", stderr: "inherit" });
    if (result.exitCode !== 0) process.exit(result.exitCode || 1);
  }
  for (const avx2 of windows ? [false, true] : [false]) {
    const build = avx2 ? join(cache, "avx2") : cache;
    const config = windows
      ? ["-G", "Visual Studio 17 2022", "-A", "x64", `-DTACIT_WHISPER_AVX2=${avx2 ? "ON" : "OFF"}`]
      : ["-DCMAKE_OSX_ARCHITECTURES=arm64", "-DCMAKE_OSX_DEPLOYMENT_TARGET=14.0"];
    if (avx2) config.push(`-DFETCHCONTENT_SOURCE_DIR_WHISPER_CPP=${join(cache, "_deps", "whisper_cpp-src")}`);
    run(["-S", join(root, "native", "whisper"), "-B", build, "-DCMAKE_BUILD_TYPE=Release", ...config]);
    run(["--build", build, "--config", "Release", "--target", "tacit_whisper", "--parallel", "4"]);
    run(["--install", build, "--config", "Release", "--component", "recovery", "--prefix", vendor]);
  }
}
