export const MAC_SCREEN_SOURCE = "mac.screen";
export const MAC_BROWSER_SOURCE = "mac.browser";
export const WINDOWS_BROWSER_SOURCE = "windows.browser";
export const WINDOWS_SCREEN_SOURCE = "windows.screen";

export const screenTextRetentionMs = 48 * 60 * 60_000;
export function screenTextDeadline(record: { source: string; t_start: string; t_end?: string | null }) {
  if (record.source !== MAC_SCREEN_SOURCE && record.source !== WINDOWS_SCREEN_SOURCE) return;
  const end = Date.parse(record.t_end ?? record.t_start);
  if (Number.isFinite(end)) return end + screenTextRetentionMs;
}

export const MAC_AUDIO_SOURCE = "mac.audio";
export const WINDOWS_AUDIO_SOURCE = "windows.audio";
/** Recorded by a computer. Phones record under their own source and keep their own rules. */
export const DESKTOP_AUDIO_SOURCES: ReadonlySet<string> = new Set([MAC_AUDIO_SOURCE, WINDOWS_AUDIO_SOURCE]);
export const MAC_WECHAT_SOURCE = "mac.wechat";
export const WINDOWS_WECHAT_SOURCE = "windows.wechat";
export const ANDROID_WECHAT_SOURCE = "android.wechat";
export const WECHAT_SOURCES: ReadonlySet<string> = new Set([MAC_WECHAT_SOURCE, WINDOWS_WECHAT_SOURCE, ANDROID_WECHAT_SOURCE]);

export const isWeChatSource = (source: string): boolean => WECHAT_SOURCES.has(source);

export const WECHAT_DESKTOP_APP = "com.tencent.xinWeChat";
export const WECHAT_ANDROID_APP = "com.tencent.mm";

export function browserSource(platform = process.platform): typeof MAC_BROWSER_SOURCE | typeof WINDOWS_BROWSER_SOURCE {
  return platform === "win32" ? WINDOWS_BROWSER_SOURCE : MAC_BROWSER_SOURCE;
}
