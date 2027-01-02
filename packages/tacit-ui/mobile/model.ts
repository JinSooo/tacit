import { AGENT_SESSIONS } from "../../record/agent-tools";
import { serviceFile, serviceTint } from "../theme/service-icons";

// Hosts own sorting, localised strings, source permissions, and the action
// associated with each key. Offsets use UTF-16 in all three languages.
export type Range = [start: number, end: number];
export type Row = {
  key: string;
  kind: "date" | "note" | "match" | "entry" | "turn" | "passage";
  time?: string;
  until?: string;
  title?: string;
  text: string;
  detail?: string;
  marks?: Range[];
  detailMarks?: Range[];
  titleMarks?: Range[];
  bylineMarks?: Range[];
  top?: number;
  bottom?: number;
  detailLines?: number;
  sources?: string[];
  byline?: string;
  regular?: boolean;
  subdued?: boolean;
  lines?: number;
  draft?: boolean;
};
export type Page = {
  revision: number;
  dark: boolean;
  accent?: string;
  rows: Row[];
  inline?: boolean;
};

// Hosts key rows by their local offset. Publish the first complete geometry
// immediately, then coalesce reflows (font, rotation, images) once per frame.
export function inlineMeasurements(
  count: number, current: () => boolean, publish: (heights: number[]) => void,
  schedule: (flush: () => void) => void,
) {
  const heights: number[] = [];
  let remaining = count;
  let queued = false;
  return (key: string, height: number) => {
    if (!current()) return;
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= count ||
        !Number.isFinite(height) || height <= 0 || heights[index] === height) return;
    const initial = heights[index] === undefined;
    heights[index] = height;
    if (initial) {
      if (--remaining === 0) publish(heights.slice());
      return;
    }
    if (remaining > 0 || queued) return;
    queued = true;
    schedule(() => {
      queued = false;
      if (current()) publish(heights.slice());
    });
  };
}

const sessions = new Map(AGENT_SESSIONS.map(({ source, id }) => [source, id]));
sessions.set("claude.desktop", "claude-desktop");
sessions.set("claude-desktop.session", "claude-desktop");

export function sourceMark(source: string) {
  const service = sessions.get(source);
  if (service) return serviceFile(service);
  if (source.endsWith(".wechat")) return "wechat";
  if (source === "watch.audio") return "watch-wave";
  if (source === "android.audio" || source === "ios.audio") return "phone-wave";
  if (source === "recording" || source.endsWith(".audio")) return "wave";
  if (source === "manual.correction") return "fix";
  if (source === "manual.note" || source === "manual.agent" || source === "manual.media") return "pen";
  if (source === "android.notification") return "chat-circle-dots";
  if (source === "android.usage") return "device-mobile";
  if (source === "mac.shell") return "terminal-window";
  if (source.endsWith(".browser")) return "globe";
  if (source.endsWith(".screen") || source.endsWith(".app")) return "app-window";
  return "squares-four";
}

export function sourceTint(source: string, dark: boolean, colors: { ink: string; accent: string; body: string; muted: string }) {
  if (source === "recording") return colors.muted;
  const service = sessions.get(source);
  if (service) return serviceTint(service, dark, colors.ink);
  switch (sourceMark(source)) {
    case "wechat": return undefined;
    case "wave": case "watch-wave": case "phone-wave": return colors.accent;
    case "pen": case "fix": return dark ? "#D99F6C" : "#A46434";
    case "chat-circle-dots": return dark ? "#7DB8A9" : "#3B7468";
    case "globe": case "app-window": case "device-mobile": case "terminal-window":
      return dark ? "#8EB2D9" : "#42658B";
    default: return colors.body;
  }
}

export function fragments(text: string, ranges: Range[] = [], trim = false) {
  const result: { text: string; match: boolean }[] = [];
  let at = 0;
  for (const [start, end] of ranges) {
    if (start < at || end <= start || end > text.length) continue;
    if (at !== start) result.push({ text: trim && at === 0 ? "…" : text.slice(at, start), match: false });
    result.push({ text: text.slice(start, end), match: true });
    at = end;
  }
  if (at < text.length) result.push({ text: text.slice(at), match: false });
  return result;
}
