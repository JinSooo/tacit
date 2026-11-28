// site/src/latest.json 的读写：Mac、Android、Windows 各发各的版本，谁发版只改谁的条目，其余原样保留。
export interface LatestEntry { version: string; url: string }
export type Latest = Record<string, LatestEntry>;

const ORDER = ["mac", "android", "windows"];

/** 每个平台一行，和手写时的格式一致，改一个条目只让 git diff 里出现一行。 */
export function formatLatest(latest: Latest): string {
  const keys = [...ORDER.filter(key => key in latest), ...Object.keys(latest).filter(key => !ORDER.includes(key))];
  const lines = keys.map(key => `  ${JSON.stringify(key)}: { "version": ${JSON.stringify(latest[key]!.version)}, "url": ${JSON.stringify(latest[key]!.url)} }`);
  return `{\n${lines.join(",\n")}\n}\n`;
}
