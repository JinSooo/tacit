import { receiptTransaction } from "./history-durability.ts";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_SESSION_SOURCES } from "../../packages/record/agent-tools.ts";
import { ANDROID_WECHAT_SOURCE, DESKTOP_AUDIO_SOURCES, MAC_BROWSER_SOURCE, MAC_SCREEN_SOURCE, WINDOWS_AUDIO_SOURCE, WINDOWS_BROWSER_SOURCE, WINDOWS_SCREEN_SOURCE, WINDOWS_WECHAT_SOURCE } from "../../packages/record/desktop-sources.ts";
import type { RecordContext } from "../../packages/record/index.ts";
import type { HubDB } from "./db.ts";

export { DESKTOP_AUDIO_SOURCES, WECHAT_SOURCES, isWeChatSource } from "../../packages/record/desktop-sources.ts";

const PLUGIN_SOURCE_PREFIX = "plugin.ext_";

export function isPluginAgentSessionRecord(source: string, context?: RecordContext | null): boolean {
  return source.startsWith(PLUGIN_SOURCE_PREFIX) && context?.extra?.ai_session === 1;
}

export function isAgentSessionRecord(source: string, context?: RecordContext | null): boolean {
  return AGENT_SESSION_SOURCES.has(source) || isPluginAgentSessionRecord(source, context);
}

export function agentSessionSql(row: string): string {
  const context = `${row}.context,'$.extra.ai_session'`;
  // SQLite returns 1 for JSON true as well. Only JSON numbers opt in.
  return `(${row}.source IN (${sourceList(AGENT_SESSION_SOURCES)}) OR (${row}.source GLOB '${PLUGIN_SOURCE_PREFIX}*'
    AND json_type(${context}) IN ('integer','real') AND json_extract(${context}) IS 1))`;
}

export function pluginSessionName(source: string, context?: RecordContext | null): string | undefined {
  if (!isPluginAgentSessionRecord(source, context)) return;
  const name = context?.extra?.plugin_name;
  if (typeof name === "string" && name.trim() && name.length <= 80 && !/[\x00-\x1f\x7f\u2028\u2029]/u.test(name)) return name.trim();
}

export function requiresSourceRef(source: string, context?: RecordContext | null): boolean {
  return BROWSER_SOURCES.has(source) || isAgentSessionRecord(source, context) || source === ANDROID_WECHAT_SOURCE;
}

const BROWSER_SOURCES = new Set<string>([MAC_BROWSER_SOURCE, WINDOWS_BROWSER_SOURCE]);
export const SCREEN_SOURCES = new Set<string>([MAC_SCREEN_SOURCE, WINDOWS_SCREEN_SOURCE]);

export function deviceAllowsSource(platform: string, source: string): boolean {
  if (platform === "watch") return source === "watch.audio";
  if (platform === "android") return source.startsWith("android.");
  if (platform !== "mac" && platform !== "windows") return false;
  if (source.startsWith(PLUGIN_SOURCE_PREFIX) || isAgentSessionRecord(source)) return true;
  return platform === "mac" ? source.startsWith("mac.") : source === WINDOWS_SCREEN_SOURCE || source === WINDOWS_BROWSER_SOURCE || source === WINDOWS_AUDIO_SOURCE || source === WINDOWS_WECHAT_SOURCE;
}

export const AUDIO_SOURCES = new Set([...DESKTOP_AUDIO_SOURCES, "android.audio", "watch.audio"]);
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

export const localAudioCaptureSchema = `
CREATE TABLE IF NOT EXISTS local_audio_capture(
  record_id TEXT PRIMARY KEY NOT NULL REFERENCES records(id) ON DELETE CASCADE,
  installation BLOB NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS local_audio_past_retention(
  record_id TEXT PRIMARY KEY NOT NULL REFERENCES local_audio_capture(record_id) ON DELETE CASCADE
) WITHOUT ROWID;
`;

// The local token is installation-specific and stays out of portable History backups.
// A copied History database cannot use the original installation's capture receipts.
export function localAudioInstallation(hub: HubDB): Buffer | null {
  if (hub.frozen || hub.db.name === ":memory:") return null;
  try {
    const token = readFileSync(join(dirname(hub.db.name), "token"), "utf8").trim();
    return token ? createHmac("sha256", token).update("tacit.local-audio-capture.v1").digest() : null;
  } catch {
    return null;
  }
}

/** Only call from a verified same-host ingest path. Existing rows and duplicates gain no provenance. */
export function ingestLocalAudio<T>(hub: HubDB, device: string, ingest: () => T): T {
  const installation = localAudioInstallation(hub);
  if (!installation) return ingest();
  return receiptTransaction(hub.db, () => {
    const before = hub.db.prepare<[], { seq: number }>("SELECT COALESCE(MAX(seq),0) AS seq FROM record_ingest_seq").get()!.seq;
    const result = ingest();
    // Start with this batch's sequence range. A device-first plan reads the
    // entire local history even when the batch contains no new audio.
    hub.db.prepare(`INSERT INTO local_audio_capture(record_id,installation)
      SELECT r.id,? FROM record_ingest_seq i CROSS JOIN records r ON r.id=i.record_id
      WHERE i.seq>? AND r.device=? AND r.source IN (${sourceList(DESKTOP_AUDIO_SOURCES)}) AND r.corrects IS NULL
        AND json_extract(r.capture,'$.method')='asr'`).run(installation, before, device);
    return result;
  });
}

/** True only when this installation recorded every root itself. */
export function isLocalAudio(hub: HubDB, roots: readonly string[]): boolean {
  const installation = roots.length && localAudioInstallation(hub);
  return !!installation && !hub.db.prepare(`SELECT 1 FROM json_each(?) root
    LEFT JOIN local_audio_capture capture ON capture.record_id=root.value AND capture.installation=?
    WHERE capture.record_id IS NULL LIMIT 1`).get(JSON.stringify(roots), installation);
}
