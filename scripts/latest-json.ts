// site/src/latest.json 的读写：Mac、Android、Windows 各发各的版本，谁发版只改谁的条目，其余原样保留。
export interface LatestEntry { version: string; url: string; apk?: string; sha256?: string; mirrors?: string[] }
export type Latest = Record<string, LatestEntry>;

const ORDER = ["mac", "android", "windows"];

/** 每个平台一行，和手写时的格式一致，改一个条目只让 git diff 里出现一行。 */
export function formatLatest(latest: Latest): string {
  const keys = [...ORDER.filter(key => key in latest), ...Object.keys(latest).filter(key => !ORDER.includes(key))];
  const lines = keys.map(key => {
    const entry = latest[key]!;
    const fields = [`"version": ${JSON.stringify(entry.version)}`, `"url": ${JSON.stringify(entry.url)}`];
    if (entry.apk) fields.push(`"apk": ${JSON.stringify(entry.apk)}`);
    if (entry.sha256) fields.push(`"sha256": ${JSON.stringify(entry.sha256)}`);
    if (entry.mirrors?.length) fields.push(`"mirrors": ${JSON.stringify(entry.mirrors)}`);
    return `  ${JSON.stringify(key)}: { ${fields.join(", ")} }`;
  });
  return `{\n${lines.join(",\n")}\n}\n`;
}
