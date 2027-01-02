import { remember } from "../appearance";
import { sizes, readingSize } from "../../../packages/tacit-ui/components/display";
export { readingSize, atMinimum, atMaximum, scaled } from "../../../packages/tacit-ui/components/display";

export function changeReadingSize(step: -1 | 0 | 1) {
  const index = step ? Math.max(0, Math.min(sizes.length - 1, sizes.indexOf(readingSize()) + step)) : 0;
  remember("tacit.textSize", index ? String(sizes[index]) : null);
}
