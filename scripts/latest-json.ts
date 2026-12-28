// site/src/latest.json 的读写：Mac、Android、Windows 各发各的版本，谁发版只改谁的条目，其余原样保留。
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface LatestEntry { version: string; url: string; apk?: string; sha256?: string; mirrors?: string[] }
export type Latest = Record<string, LatestEntry>;

const ORDER = ["mac", "android", "windows"];

/** 每个平台一行，和手写时的格式一致，改一个条目只让 git diff 里出现一行。 */
export function formatLatest(latest: Latest): string {
  const keys = [...ORDER.filter(key => key in latest), ...Object.keys(latest).filter(key => !ORDER.includes(key))];
  const lines = keys.map(key => {
    const entry = latest[key]!;
    // A newer publisher may have added fields for a different platform.
    const fields = Object.entries(entry)
      .filter(([name, value]) => value !== undefined && !(name === "mirrors" && Array.isArray(value) && !value.length))
      .map(([name, value]) => `${JSON.stringify(name)}: ${JSON.stringify(value)}`);
    return `  ${JSON.stringify(key)}: { ${fields.join(", ")} }`;
  });
  return `{\n${lines.join(",\n")}\n}\n`;
}

type Platform = "mac" | "android" | "windows";

/** Check every URL because the apps can use a different mirror from the website. */
export function checkedMirrors(platform: Platform, version: string, mirrors: unknown): string[] {
  if (mirrors === undefined) return [];
  if (!Array.isArray(mirrors)) throw new Error(`latest.json 的 ${platform} 镜像列表无效`);
  const suffix = { mac: ".dmg", android: ".apk", windows: "-setup.exe" }[platform];
  const file = `Tacit-${version}${suffix}`;
  return mirrors.map((value: unknown) => {
    const url = typeof value === "string" ? URL.parse(value) : null;
    if (!url || url.protocol !== "https:" || url.username || url.password || url.hash
        || !url.pathname.endsWith("/" + file)
        || (/(^|\.)modelscope\.cn$/i.test(url.hostname) && !url.pathname.endsWith(`/${platform}/${file}`))) {
      throw new Error(`latest.json 的 ${platform} 下载镜像没有指向 ${file}`);
    }
    return url.href;
  });
}

/** Serialize only the short local write, after both remote copies have been verified. */
export function writeRelease(root: string, platform: Platform, entry: LatestEntry, manifest?: object) {
  const src = join(root, "site/src");
  const lock = join(src, ".latest.lock");
  const latest = join(src, "latest.json");
  const companion = platform === "mac" ? "appcast.json" : "windows-update.json";
  checkedMirrors(platform, entry.version, entry.mirrors);
  if (!/^\d+\.\d+\.\d+$/.test(entry.version)) throw new Error("发布版本格式错误");
  if (platform === "android" ? manifest !== undefined :
      !manifest || !("version" in manifest) || manifest.version !== entry.version) {
    throw new Error(`${platform} 更新清单与下载版本不一致`);
  }
  try {
    mkdirSync(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error("另一项发布正在更新 latest.json，请等它完成后重试");
  }
  try {
    const entries = JSON.parse(readFileSync(latest, "utf8")) as Latest;
    const previous = entries[platform]?.version;
    if (previous && Bun.semver.order(previous, entry.version) > 0) {
      throw new Error(`latest.json 已发布 ${platform} ${previous}，不能回退到 ${entry.version}`);
    }
    entries[platform] = entry;
    writeFileSync(join(lock, "latest.json"), formatLatest(entries));
    if (manifest) {
      writeFileSync(join(lock, companion), JSON.stringify(manifest, null, 2) + "\n");
      renameSync(join(lock, companion), join(src, companion));
    }
    renameSync(join(lock, "latest.json"), latest);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}
