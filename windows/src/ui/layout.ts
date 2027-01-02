import { computed, windowSize } from "nsh";
import { onMac } from "../bridge";
import { lang } from "../session";
import { scaled } from "./readingSize";

// All measurements are in logical pixels. Keep the titlebar and caption strip
// in sync with window_caption.rs, including when a display changes scale.
export const titleHeight = () => (onMac() ? 52 : 44);
export const captionWidth = 3 * 46;
export const sidebarWidth = computed(() => {
  // Mac split view uses a 228pt ideal column. Preserve the reading
  // measure at compact widths before taking space from the sidebar.
  return Math.min(228, Math.max(200, windowSize().width - 824));
});

// The 720pt measure includes the 8pt row hit area on either side.
export const rowEdge = 8;
export const columnWidth = 720 - 2 * rowEdge;
export const pageInset = computed(() => Math.max(20, Math.min(44, Math.round(windowSize().width * 0.035))));
export const compactHeight = computed(() => windowSize().height <= 700);
export const pageTop = () => (compactHeight() ? 12 : 20);
export const pageEnd = () => (compactHeight() ? 32 : 48);
export const timeWidth = () => scaled(lang() === "zh" ? 44 : 72);
export const timeGutter = () => 16 + scaled(20);
export const textInset = () => timeWidth() + timeGutter();
export const axisX = () => rowEdge + timeWidth() + Math.round(timeGutter() / 2);
export const nodeY = () => 12 + Math.round(scaled(25) / 2);
