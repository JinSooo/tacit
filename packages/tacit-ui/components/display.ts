import { colorScheme, computed, signal } from "nsh";
import { colorsFor } from "../theme/colors";

// Hosts hydrate these values at mount and persist changes with their own
// storage. Reading sizes leave the toolbar and window controls unscaled.
export const settings = signal<Record<string, string>>({});
export const preference = (key: string) => settings()[key] ?? null;
export const palette = computed(() => colorsFor(colorScheme() === "dark", preference("tacit.accent")));

export const sizes = [15, 17, 19, 21];
export const readingSize = computed(() => sizes.find((size) => size === Number(preference("tacit.textSize"))) ?? 15);
export const atMinimum = computed(() => readingSize() === sizes[0]);
export const atMaximum = computed(() => readingSize() === sizes.at(-1));
export const scaled = (size: number) => Math.round((size * readingSize()) / 15);
