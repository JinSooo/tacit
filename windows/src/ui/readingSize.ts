import { computed } from "nsh";
import { preference, remember } from "../appearance";
const sizes = [15, 17, 19, 21];
export const readingSize = computed(() => sizes.find((size) => size === Number(preference("tacit.textSize"))) ?? 15);
export const atMinimum = computed(() => readingSize() === sizes[0]);
export const atMaximum = computed(() => readingSize() === sizes.at(-1));
export const scaled = (size: number) => Math.round((size * readingSize()) / 15);
export function changeReadingSize(step: -1 | 0 | 1) {
  const index = step ? Math.max(0, Math.min(sizes.length - 1, sizes.indexOf(readingSize()) + step)) : 0;
  remember("tacit.textSize", index ? String(sizes[index]) : null);
}
