import { computed, setColorScheme, signal, Storage } from "nsh";
import { initialPreferences, invoke, listen, onMac } from "./bridge";

import { initialAppearance, type Appearance } from "../../packages/tacit-ui/theme/colors";
export { accents, appearances, initialAppearance, type Accent, type Appearance } from "../../packages/tacit-ui/theme/colors";

import { preference, settings } from "../../packages/tacit-ui/components/display";
export { palette, preference } from "../../packages/tacit-ui/components/display";

const existing = signal(true);
export function remember(key: string, value: string | null) {
  if (preference(key) === value) return;
  update(key, value);
  if (onMac()) {
    void invoke("save_preference", { key, value }).catch(() => {});
    return;
  }
  void (value === null ? Storage.removeItem(key) : Storage.setItem(key, value)).catch(() => {});
}
function update(key: string, value?: string | null) {
  settings.update((previous) => {
    if ((previous[key] ?? null) === (value ?? null)) return previous;
    const next = { ...previous };
    if (value == null) delete next[key];
    else next[key] = value;
    return next;
  });
}
export async function loadPreferences() {
  if (onMac()) { settings.set(initialPreferences() ?? {}); return; }
  const keys = await Storage.keys();
  const values = await Promise.all(keys.map(async (key) => [key, await Storage.getItem(key)] as const));
  settings.set(Object.fromEntries(values.filter((entry) => entry[1] != null)) as Record<string, string>);
}
export function watchPreferences() {
  if (onMac()) return listen<Record<string, string>>("preferences", next => settings.set(next));
  return Storage.on("change", (change) => {
    if (change.key) update(change.key, change.value);
    else settings.set({});
  });
}

export const appearance = computed(() => initialAppearance(preference("tacit.appearance"), existing()));
export const setInstallationAppearance = existing.set;
export function applyAppearance() {
  const theme = appearance();
  setColorScheme(theme);
  void invoke("set_theme", { theme }).catch(() => {});
}
export function saveAppearance(value: Appearance) {
  remember("tacit.appearance", value);
}
