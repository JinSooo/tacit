import { api } from "./api";
import { deviceLabels } from "./deviceLabels";
import type { Lang } from "./i18n";
import { useReaderVersion } from "./ReaderState";
import type { DeviceInfo } from "./settingsTypes";
import { useResource } from "./useResource";

/** A legacy "mac" record has no paired ID. Never infer its owner from today's directory. */
export function deviceDirectory(ids: string[], registered: Pick<DeviceInfo, "id" | "name" | "platform">[], lang: Lang) {
  const devices = [...new Set(ids)].sort();
  return { devices, name: deviceLabels(registered, lang, devices) };
}

export function useDeviceNames(ids: string[], lang: Lang, enabled: boolean) {
  // A rename must be visible on return. Never carry labels into another backend.
  const key = "device-names:" + useReaderVersion();
  const { data } = useResource(key, api.deviceSettings, 60_000, enabled && ids.length > 1);
  return deviceDirectory(ids, data?.devices ?? [], lang);
}
