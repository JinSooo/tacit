import { computed } from "nsh";
import { api } from "./api";
import { deviceDirectory } from "./deviceLabels";
import { lang, offline, ready, revision } from "./session";
import { read } from "./useResource";

export function deviceNames(ids: () => string[]) {
  const directory = read(api.deviceSettings, { enabled: () => ready() && !offline() && new Set(ids()).size > 1, interval: 60000, revision });
  return computed(() => deviceDirectory(ids(), directory.value()?.devices ?? [], lang()));
}
