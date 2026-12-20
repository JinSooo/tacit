// Build the Windows x64 inference library. The app downloads the model separately.
import { join } from "node:path";
import { cmake } from "./build-whisper.ts";

if (process.platform !== "win32") throw new Error("Build with Visual Studio 2022 and the C++ Clang tools for Windows.");

const root = join(import.meta.dir, "..");
const build = join(root, "dist", "windows", "cache", "qwen-x64");
const vendor = join(root, "windows", "vendor", "qwen");
const tool = cmake();

function run(args: string[]) {
  const result = Bun.spawnSync([...tool, ...args], { stdout: "inherit", stderr: "inherit" });
  if (result.exitCode !== 0) process.exit(result.exitCode || 1);
}

run(["-S", join(root, "native", "qwen"), "-B", build, "-G", "Visual Studio 17 2022", "-A", "x64", "-T", "ClangCL"]);
run(["--build", build, "--config", "Release", "--target", "tacit_qwen", "--parallel", "4"]);
// ClangCL's Release link omits debug information. Strip any separate debug sections on toolchains with a strip tool.
run(["--install", build, "--config", "Release", "--strip", "--component", "transcription", "--prefix", vendor]);
