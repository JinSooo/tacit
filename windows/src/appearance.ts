import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

export const appearances = ["system", "light", "dark"] as const;
export const accents = ["jade", "blue", "plum"] as const;

const appearanceKey = "tacit.appearance";
const accentKey = "tacit.accent";
const darkQuery = "(prefers-color-scheme: dark)";

export type Appearance = typeof appearances[number];
export type Accent = typeof accents[number];

let existingInstallation = true;

export function initialAppearance(saved: string | null, existing: boolean): Appearance {
  if (saved !== null) return appearances.find(option => option === saved) ?? "system";
  return existing ? "system" : "light";
}

export function setInstallationAppearance(existing: boolean) {
  if (existingInstallation === existing) return;
  existingInstallation = existing;
  applyAppearance();
  updateWindowTheme(readAppearance().appearance);
}

export function readAppearance(): { appearance: Appearance; accent?: Accent } {
  const savedAppearance = localStorage.getItem(appearanceKey);
  const savedAccent = localStorage.getItem(accentKey);
  const appearance = initialAppearance(savedAppearance, existingInstallation);
  // No saved preference follows the palette. An explicitly chosen jade stays jade.
  const accent = accents.find(option => option === savedAccent);
  return { appearance, accent };
}

export function applyAppearance() {
  const { appearance, accent } = readAppearance();
  const root = document.documentElement;
  root.dataset.theme = appearance === "system" ? (matchMedia(darkQuery).matches ? "dark" : "light") : appearance;
  if (accent) root.dataset.accent = accent;
  else delete root.dataset.accent;
}

function updateWindowTheme(appearance: Appearance) {
  if (isTauri()) void getCurrentWindow().setTheme(appearance === "system" ? null : appearance).catch(() => {});
}

export function saveAppearance(appearance: Appearance, accent?: Accent) {
  const saved = readAppearance();
  if (appearance !== saved.appearance) updateWindowTheme(appearance);
  localStorage.setItem(appearanceKey, appearance);
  if (accent && accent !== saved.accent) localStorage.setItem(accentKey, accent);
  applyAppearance();
}

export function initializeAppearance() {
  applyAppearance();
  updateWindowTheme(readAppearance().appearance);
  matchMedia(darkQuery).addEventListener("change", applyAppearance);
}
