import { AGENT_SESSION_SOURCES } from "../../packages/record/agent-tools.ts";
import { MAC_BROWSER_SOURCE, MAC_SCREEN_SOURCE, WINDOWS_AUDIO_SOURCE, WINDOWS_BROWSER_SOURCE, WINDOWS_SCREEN_SOURCE, WINDOWS_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import type { HubDB } from "./db.ts";

export { AGENT_SESSION_SOURCES };

export function requiresSourceRef(source: string): boolean {
  return BROWSER_SOURCES.has(source) || AGENT_SESSION_SOURCES.has(source);
}

const BROWSER_SOURCES = new Set<string>([MAC_BROWSER_SOURCE, WINDOWS_BROWSER_SOURCE]);
export const SCREEN_SOURCES = new Set<string>([MAC_SCREEN_SOURCE, WINDOWS_SCREEN_SOURCE]);

export function deviceAllowsSource(platform: string, source: string): boolean {
  if (platform === "android") return source.startsWith("android.");
  if (platform !== "mac" && platform !== "windows") return false;
  if (source.startsWith("plugin.ext_") || AGENT_SESSION_SOURCES.has(source)) return true;
  return platform === "mac" ? source.startsWith("mac.") : source === WINDOWS_SCREEN_SOURCE || source === WINDOWS_BROWSER_SOURCE || source === WINDOWS_AUDIO_SOURCE || source === WINDOWS_WECHAT_SOURCE;
}

export const AUDIO_SOURCES = new Set(["mac.audio", "android.audio", WINDOWS_AUDIO_SOURCE]);
/** 读微信窗口得到的消息；两端同一套形状（contracts 1.1），`context.app` 都是 com.tencent.xinWeChat。 */
export const WECHAT_SOURCES = new Set(["mac.wechat", WINDOWS_WECHAT_SOURCE]);
export const SKELETON_SOURCES = new Set([...SCREEN_SOURCES, ...BROWSER_SOURCES, "mac.app", "android.usage"]);

// 模块内固定来源集合共用同一份 SQL 和 TypeScript 口径。
export const sourceList = (sources: Iterable<string>) => [...sources].map(source => `'${source}'`).join(",");

// 只用于用户读筛选。设备鉴权、所有权和同步仍按完整 ID 匹配。
export function recordDeviceFamily(device: string | null) {
  const prefix = device === "mac" ? "mac-" : device === "windows" ? "win-" : null;
  if (prefix) return { start: prefix, end: prefix.slice(0, -1) + ".", glob: prefix + "[a-z2-7]".repeat(8) };
}

export function recordDeviceFilter(device: string): string {
  const family = recordDeviceFamily(device);
  return family ? `(r.device=? OR r.device GLOB '${family.glob}')` : "r.device=?";
}

/** 本机登记的 Mac 设备（platform='mac', local_only=1）与历史 "mac" 共享同一音频身份。 */
export function localMacDeviceIds(hub: HubDB): string[] {
  return (hub.db.prepare<[], { id: string }>(
    "SELECT id FROM devices WHERE platform='mac' AND local_only=1 ORDER BY id",
  ).all()).map(row => row.id);
}

/** 音频归属与分场用的归一化设备身份：本机 Mac 设备（local_only=1）映射为 "mac"，远端设备保持原 ID。 */
export function audioIdentity(hub: HubDB, device: string): string {
  if (device === "mac") return "mac";
  const local = hub.db.prepare<[string], { id: string }>(
    "SELECT id FROM devices WHERE id=? AND platform='mac' AND local_only=1",
  ).get(device);
  return local ? "mac" : device;
}

/** 与 device 共享同一音频身份的全部设备 ID（不改写已有记录，仅用于音频归属、清理与分场查询）。 */
export function audioEquivalentDevices(hub: HubDB, device: string): string[] {
  if (audioIdentity(hub, device) !== "mac") return [device];
  return ["mac", ...localMacDeviceIds(hub)];
}

/** 构造一次查询内复用的音频设备归一化函数，避免循环里重复查表。 */
export function audioDeviceGroup(hub: HubDB): (device: string | undefined) => string | undefined {
  const localMacs = new Set(localMacDeviceIds(hub));
  return device => (device && localMacs.has(device) ? "mac" : device);
}
