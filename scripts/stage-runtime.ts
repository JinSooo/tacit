import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const SQLITE_PKG = "better-sqlite3-multiple-ciphers";
const SQLITE_SKIP = new Set(["deps", "src", "binding.gyp"]);

/**
 * Windows 安装包里随附的 Bun：版本和校验值写死，下载后不符就拒绝使用。
 * 用 baseline 版：标准版要求 AVX2，没有它的老 CPU 一启动后台就崩；baseline 只慢一点。
 */
export const BUN_WINDOWS = {
  version: "1.4.5",
  asset: "bun-windows-x64-baseline.zip",
  folder: "bun-windows-x64-baseline",
  url: "https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-windows-x64-baseline.zip",
  sha256: "3c081c73865e7a3453a9d514cc2ba3d699880621bcf67bb17241ff5194cb1d4b",
} as const;
export const WINDOWS_PREBUILD = "win32-x64.node";
const WINDOWS_ONLY_PACKAGES = new Set(["quickjs-emscripten-core", "@jitl/quickjs-wasmfile-release-sync"]);

export const sha256Hex = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** 安装快照仅含运行所需代码、契约、网页和生产依赖，不保留指向工作区的链接。
 * `prebuild` 指定要保留的 SQLite 原生模块，默认是当前平台；为别的平台暂存时显式传入。 */
export function stageRuntime(source: string, destination: string, options: { prebuild?: string } = {}) {
  source = resolve(source); destination = resolve(destination);
  if (existsSync(destination)) throw new Error("运行目录必须是新的暂存目录");
  mkdirSync(destination, { recursive: true });
  for (const part of ["hub/src", "packages", "schema", "plugins", "web/dist", "package.json", "bun.lock"]) {
    cpSync(join(source, part), join(destination, part), { recursive: true, dereference: true,
      filter: p => p !== join(source, "schema", "fixtures") && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(p) });
  }
  const prebuild = options.prebuild ?? `${process.platform}-${process.arch}.node`;
  const copied = new Set<string>();
  const copyDependency = (name: string, from: string, into: string) => {
    let root = from, found: string | null = null;
    while (true) {
      const candidate = join(root, "node_modules", name);
      if (existsSync(join(candidate, "package.json"))) { found = realpathSync(candidate); break; }
      const parent = dirname(root); if (parent === root) break; root = parent;
    }
    if (!found) throw new Error(`缺少生产依赖：${name}`);
    // Match the source install's hoisting. Share the same package across callers, but
    // preserve a dependency's private version when it resolves to a different directory.
    const shared = join(source, "node_modules", name);
    const target = existsSync(shared) && realpathSync(shared) === found
      ? join(destination, "node_modules", name) : join(into, "node_modules", name);
    if (copied.has(target)) return;
    copied.add(target);
    let keepPrebuild: string | null = null;
    if (name === SQLITE_PKG) {
      keepPrebuild = prebuild;
      const prebuildPath = join(found, "prebuilds", keepPrebuild);
      if (!existsSync(prebuildPath) || !statSync(prebuildPath).isFile()) {
        throw new Error(`缺少当前平台的 SQLite 原生模块：${SQLITE_PKG}/prebuilds/${keepPrebuild}`);
      }
    }
    cpSync(found, target, {
      recursive: true, dereference: true,
      filter: p => {
        const parts = p === found ? [] : p.slice(found!.length + 1).split(/[\\/]/);
        if (parts.includes("node_modules")) return false;
        if (/\.(?:d\.[cm]?ts|[cm]?js\.map|tsbuildinfo)$/.test(p)) return false;
        if ((name === "ajv" || name === "ajv-formats") && parts[0] === "lib") return false;
        if (keepPrebuild) {
          if (SQLITE_SKIP.has(parts[0]!)) return false;
          if (parts[0] === "prebuilds" && parts.length > 1 && parts[1] !== keepPrebuild) return false;
        }
        return true;
      },
    });
    const manifest = JSON.parse(readFileSync(join(found, "package.json"), "utf8"));
    for (const dep of Object.keys(manifest.dependencies ?? {})) copyDependency(dep, found, target);
  };
  const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
  for (const name of Object.keys(manifest.dependencies)) {
    if (prebuild.startsWith("win32-") || !WINDOWS_ONLY_PACKAGES.has(name)) copyDependency(name, source, destination);
  }
}
/** 取 Bun 的 Windows 压缩包：先看 `zip` 或缓存里有没有符合校验值的，没有才下载；任何来源都必须校验通过。 */
export async function fetchBunWindows(cacheDir: string, zip?: string): Promise<Uint8Array> {
  const cached = join(cacheDir, `bun-${BUN_WINDOWS.version}-${BUN_WINDOWS.asset}`);
  for (const path of [zip, cached]) {
    if (path && existsSync(path)) {
      const bytes = readFileSync(path);
      if (sha256Hex(bytes) === BUN_WINDOWS.sha256) return bytes;
      if (path === zip) throw new Error(`${path} 的 sha256 与固定的 Bun ${BUN_WINDOWS.version} 不符`);
    }
  }
  const response = await fetch(BUN_WINDOWS.url, { redirect: "follow" });
  if (!response.ok) throw new Error(`下载 Bun ${BUN_WINDOWS.version} 失败（HTTP ${response.status}）`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256Hex(bytes) !== BUN_WINDOWS.sha256) throw new Error(`下载的 Bun 与固定的 sha256 不符，已丢弃`);
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cached, bytes);
  return bytes;
}

/** Windows 运行目录：后台快照加 `bun.exe`（Tacit.exe 按 <exe 目录>\runtime\ 找它们）。 */
export async function stageWindowsRuntime(source: string, destination: string, options: { cacheDir: string; bunZip?: string }) {
  const zip = await fetchBunWindows(options.cacheDir, options.bunZip);
  stageRuntime(source, destination, { prebuild: WINDOWS_PREBUILD });
  const work = mkdtempSync(join(tmpdir(), "tacit-bun-"));
  try {
    writeFileSync(join(work, "bun.zip"), zip);
    // Windows 10 起自带的 tar（bsdtar）能解 zip。
    const extracted = Bun.spawnSync(["tar", "-xf", "bun.zip", "-C", "."], { cwd: work });
    if (extracted.exitCode !== 0) throw new Error(`解压 Bun 失败：${extracted.stderr.toString()}`);
    cpSync(join(work, BUN_WINDOWS.folder, "bun.exe"), join(resolve(destination), "bun.exe"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
if (import.meta.main) {
  if (process.argv.length !== 4) throw new Error("用法：stage-runtime <源码目录> <新运行目录>");
  stageRuntime(process.argv[2]!, process.argv[3]!);
}
