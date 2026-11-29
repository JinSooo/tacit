export const MAC_SCREEN_SOURCE = "mac.screen";
export const MAC_BROWSER_SOURCE = "mac.browser";
export const WINDOWS_BROWSER_SOURCE = "windows.browser";
export const WINDOWS_SCREEN_SOURCE = "windows.screen";
export const WINDOWS_AUDIO_SOURCE = "windows.audio";
export const WINDOWS_WECHAT_SOURCE = "windows.wechat";

export function browserSource(platform = process.platform): typeof MAC_BROWSER_SOURCE | typeof WINDOWS_BROWSER_SOURCE {
  return platform === "win32" ? WINDOWS_BROWSER_SOURCE : MAC_BROWSER_SOURCE;
}
