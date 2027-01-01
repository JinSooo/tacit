import { colorScheme, computed, setColorScheme, signal, Storage } from "nsh";
import { invoke } from "./bridge";

import { colorsFor, initialAppearance, type Appearance } from "./ui/colors";
export { accents, appearances, initialAppearance, type Accent, type Appearance } from "./ui/colors";

const settings = signal<Record<string, string>>({});
const existing = signal(true);
export const preference = (key: string) => settings()[key] ?? null;
export function remember(key: string, value: string | null) {
  if (preference(key) === value) return;
  update(key, value);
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
  const keys = await Storage.keys();
  const values = await Promise.all(keys.map(async (key) => [key, await Storage.getItem(key)] as const));
  settings.set(Object.fromEntries(values.filter((entry) => entry[1] != null)) as Record<string, string>);
}
export function watchPreferences() {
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
export const palette = computed(() => colorsFor(colorScheme() === "dark", preference("tacit.accent")));
