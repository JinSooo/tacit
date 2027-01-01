import { computed, windowSize } from "nsh";
import { lang } from "../session";
import { scaled } from "./readingSize";

// All measurements are in logical pixels. Keep the titlebar and caption strip
// in sync with window_caption.rs, including when a display changes scale.
export const titleHeight = 44;
export const captionWidth = 3 * 46;
export const sidebarWidth = computed(() => {
  const en = lang() === "en";
  return Math.min(228, Math.max(en ? 200 : 184, Math.round(windowSize().width * (en ? 0.2 : 0.178))));
});

export const columnWidth = 720;
export const pageInset = computed(() => Math.max(20, Math.min(44, Math.round(windowSize().width * 0.035))));
export const compactHeight = computed(() => windowSize().height <= 700);
export const pageTop = () => (compactHeight() ? 12 : 24);
export const pageEnd = () => (compactHeight() ? 32 : 48);
export const rowEdge = 8;
export const timeWidth = () => scaled(lang() === "zh" ? 48 : 76);
export const timeGutter = () => scaled(32);
export const textInset = () => timeWidth() + timeGutter();
export const axisX = () => rowEdge + timeWidth() + Math.round(timeGutter() / 2);
export const nodeY = () => 12 + Math.round(scaled(25) / 2);
