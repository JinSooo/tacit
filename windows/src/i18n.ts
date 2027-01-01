export type Lang = "zh" | "en";

export function formatBytes(bytes: number, lang: Lang) {
  const units = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;
  const index = Math.min(Math.floor(Math.log10(Math.max(bytes, 1)) / 3), units.length - 1);
  return new Intl.NumberFormat(lang === "zh" ? "zh-CN" : "en", {
    style: "unit", unit: units[index], maximumFractionDigits: 1,
  }).format(bytes / 1_000 ** index);
}

export function detectLang(hint?: string): Lang {
  const value = (hint || Intl.DateTimeFormat().resolvedOptions().locale || "en").toLowerCase();
  return value.startsWith("zh") ? "zh" : "en";
}

export interface Strings {
  backgroundService: string;
  running: string;
  starting: string;
  paused: string;
  resume: string;
  sources: string;
  aiSessions: string;
  browser: string;
  screen: string;
  screenText: string;
  audio: string;
  wechat: string;
  sourceRunning: string;
  notRunYet: string;
  disabled: string;
  notRecording: string;
  recording: string;
  noNewRecords: string;
  addedRecords: (n: number) => string;
  pendingOutbox: (n: number) => string;
  screenUploaded: (time: string, total: number) => string;
  syncNow: string;
}

const zh: Strings = {
  backgroundService: "后台服务",
  running: "运行中",
  starting: "正在启动…",
  paused: "已暂停记录",
  resume: "继续",
  sources: "数据源",
  aiSessions: "AI 会话",
  browser: "浏览器",
  screen: "屏幕文字",
  screenText: "截图识字",
  audio: "录音",
  wechat: "微信对话",
  sourceRunning: "正在运行…",
  notRunYet: "还没运行过",
  disabled: "已关闭",
  notRecording: "未在记录",
  recording: "正在记录",
  noNewRecords: "暂无新增",
  addedRecords: (n) => `新增 ${n.toLocaleString("zh-CN")} 条`,
  pendingOutbox: (n) => `${n.toLocaleString("zh-CN")} 条待发送`,
  screenUploaded: (time, total) =>
    `${time}，累计 ${total.toLocaleString("zh-CN")} 条`,
  syncNow: "同步 AI 会话和浏览器",
};

const en: Strings = {
  backgroundService: "Background service",
  running: "Running",
  starting: "Starting…",
  paused: "Recording paused",
  resume: "Resume",
  sources: "Sources",
  aiSessions: "AI sessions",
  browser: "Browser",
  screen: "Screen activity",
  screenText: "Screen text",
  audio: "Recording",
  wechat: "WeChat conversations",
  sourceRunning: "Running…",
  notRunYet: "Never run",
  disabled: "Off",
  notRecording: "Not recording",
  recording: "Recording",
  noNewRecords: "No new records",
  addedRecords: (n) =>
    `${n.toLocaleString("en-US")} ${n === 1 ? "record" : "records"} added`,
  pendingOutbox: (n) =>
    `${n.toLocaleString("en-US")} ${n === 1 ? "batch" : "batches"} queued`,
  screenUploaded: (time, total) =>
    `${time}, ${total.toLocaleString("en-US")} ${total === 1 ? "record" : "records"} sent`,
  syncNow: "Sync AI sessions and browser",
};

export function stringsFor(lang: Lang): Strings {
  return lang === "zh" ? zh : en;
}

export function regionalLocale(lang: Lang) {
  const region = Intl.DateTimeFormat().resolvedOptions().locale.split("-").find(item => /^[A-Z]{2}$|^\d{3}$/.test(item));
  return region ? `${lang}-${region}` : lang;
}

// A formatter captures the system time zone. Reuse it across the rows drawn together,
// but let the next turn pick up changes even when the new zone has the same current offset.
const clocks = new Map<string, Intl.DateTimeFormat>();

export function formatTime(iso: string | null | undefined, lang: Lang, precision: "minutes" | "seconds" = "minutes"): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const key = lang + ":" + regionalLocale(lang) + ":" + precision;
  let clock = clocks.get(key);
  if (!clock) {
    clock = new Intl.DateTimeFormat(regionalLocale(lang), {
      hour: "2-digit",
      minute: "2-digit",
      second: precision === "seconds" ? "2-digit" : undefined,
      hourCycle: lang === "zh" ? "h23" : undefined,
    });
    if (!clocks.size) queueMicrotask(() => clocks.clear());
    clocks.set(key, clock);
  }
  return clock.format(date);
}
