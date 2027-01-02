// NSH's distributable hosts include a terminal, shader engine, editor and
// other features the phone reader does not import. Build its two bindings
// from the same locked crates as their native engine.
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { homedir } from "node:os";
import { run, version } from "./nsh-sdk";

const root = resolve("native/nsh-mobile");
const manifest = join(root, "Cargo.toml");

function output(...cmd: string[]) {
  const result = Bun.spawnSync(cmd, { env: process.env, stderr: "inherit" });
  if (!result.success) throw new Error("Failed to run " + cmd[0]);
  return result.stdout.toString().trim();
}

function build(target: string, platform: "ios" | "android") {
  // Separate build locks let Xcode and Gradle run side by side.
  const cache = join(root, ".build", target);
  const opts = ["--manifest-path", manifest, "--locked"];
  const metadata = JSON.parse(output("cargo", "metadata", ...opts, "--filter-platform", target, "--format-version", "1"));
  const pkg = metadata.packages.find((p: { name: string }) => p.name === "nsh-platform-" + platform);
  if (pkg?.version !== version) throw new Error("NSH host and bytecode compiler versions must match");
  const android = platform === "android";
  run("cargo", "rustc", ...opts, "--target-dir", cache, "--target", target, "--release",
    "--crate-type", android ? "cdylib" : "staticlib",
    ...(android ? ["--", "-Cstrip=symbols", "-Clink-arg=-Wl,-z,max-page-size=16384",
      "-Clink-arg=-Wl,-z,common-page-size=16384", "-Clink-arg=-Wl,--pack-dyn-relocs=android+relr",
      "-Clink-arg=-Wl,--icf=safe"] : []));
  return { source: resolve(pkg.manifest_path, ".."), lib: join(cache, target, "release", android ? "libnsh.so" : "libnsh.a") };
}

export function prepareAndroid(out: string) {
  const ndk = process.env.ANDROID_NDK_HOME;
  if (!ndk) throw new Error("Gradle must provide ANDROID_NDK_HOME");
  const windows = process.platform === "win32";
  const host = windows ? "windows" : process.platform;
  const bin = join(ndk, "toolchains", "llvm", "prebuilt", host + "-x86_64", "bin");
  const cc = join(bin, "aarch64-linux-android28-clang");
  process.env.CC_aarch64_linux_android = process.env.CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER = cc + (windows ? ".cmd" : "");
  process.env.CXX_aarch64_linux_android = cc + "++" + (windows ? ".cmd" : "");
  process.env.AR_aarch64_linux_android = join(bin, windows ? "llvm-ar.exe" : "llvm-ar");
  process.env.PATH = [bin, join(homedir(), ".cargo", "bin"), process.env.PATH].join(delimiter);
  const { source, lib } = build("aarch64-linux-android", "android");
  // Keep only the Java bindings. Do not merge the general-purpose AAR's
  // manifest (e.g. its additional intent queries) into the recording app.
  const java = join(out, "java", "com", "longbridge", "nsh");
  rmSync(java, { recursive: true, force: true });
  cpSync(join(source, "java", "com", "longbridge", "nsh"), java, { recursive: true });
  cpSync(lib, join(out, "jni", "arm64-v8a", "libnsh.so"));
}

export function prepareIOS(out: string, sdk: "iphonesimulator" | "iphoneos") {
  const sim = sdk === "iphonesimulator";
  const intel = sim && process.arch === "x64";
  const target = sim ? (intel ? "x86_64-apple-ios" : "aarch64-apple-ios-sim") : "aarch64-apple-ios";
  const triple = (intel ? "x86_64" : "arm64") + "-apple-ios";
  const suffix = sim ? "-simulator" : "";
  process.env.IPHONEOS_DEPLOYMENT_TARGET = "18.0";
  const { source, lib } = build(target, "ios");
  const dir = join(out, sdk);
  const modules = join(dir, "NativeShell.swiftmodule");
  mkdirSync(modules, { recursive: true });
  const temp = mkdtempSync(join(dir, "swift-"));
  try {
    const object = join(temp, "NativeShell.o");
    const api = join(temp, triple + suffix + ".swiftinterface");
    run("xcrun", "swiftc", "-target", triple + "18.0" + suffix,
      "-sdk", output("xcrun", "--sdk", sdk, "--show-sdk-path"), "-swift-version", "5",
      "-parse-as-library", "-module-name", "NativeShell", "-enable-library-evolution",
      "-whole-module-optimization", "-O", "-emit-object", "-o", object, "-I", join(source, "include"),
      "-emit-module", "-emit-module-path", join(temp, "NativeShell.swiftmodule"),
      "-emit-module-interface-path", api, join(source, "swift", "NativeShell.swift"));
    const library = "libNativeShell.a";
    run("xcrun", "libtool", "-static", "-no_warning_for_no_symbols", "-o", join(temp, library), object, lib);
    renameSync(join(temp, library), join(dir, library));
    renameSync(api, join(modules, triple + suffix + ".swiftinterface"));
  } finally {
    rmSync(temp, { force: true, recursive: true });
  }
}
