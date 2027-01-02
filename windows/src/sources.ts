import { AGENT_SESSIONS, AGENT_SESSION_NAMES } from "../../packages/record/agent-tools";
import { recordedAppName, usableAppName } from "../../packages/record/recorded-app-name";
import {
  ANDROID_WECHAT_SOURCE,
  isWeChatSource,
  WECHAT_ANDROID_APP,
  WECHAT_DESKTOP_APP,
} from "../../packages/record/desktop-sources";
import catalog from "../../packages/record/timeline-apps.json";
import type { ExtensionSource, RecordSummary, SourceApp, TimelineItem } from "./backendTypes";
import type { Lang } from "./i18n";

// Icon candidates include shared launchers that do not by themselves prove session activity.
const agentExecutables = new Map<string, readonly string[]>(
  AGENT_SESSIONS.map((tool) => [tool.source, tool.windowsExecutables ?? []]),
);
for (const [source, additional] of Object.entries({
  "claude.desktop": ["claude.exe"],
  "claude-desktop.session": ["claude.exe"],
  "codex.session": ["chatgpt.exe"],
  "codebuddy.session": ["codebuddy.exe"],
  "copilot_cli.session": ["copilot.exe"],
  "droid.session": ["droid.exe"],
  "qwen_code.session": ["qwen.exe"],
  "gemini_cli.session": ["gemini.exe"],
  "trae.session": ["trae.exe", "trae cn.exe"],
}))
  agentExecutables.set(source, [...(agentExecutables.get(source) ?? []), ...additional]);
const browserAliases = new Map(
  Object.entries({
    safari: "com.apple.safari",
    zen: "zen.exe",
    chrome: "chrome.exe",
    brave: "brave.exe",
    edge: "msedge.exe",
    firefox: "firefox.exe",
  }),
);
const meetingAliases = new Map(
  Object.entries({
    zoom: ["zoom.exe"],
    "us.zoom.xos": ["zoom.exe"],
    腾讯会议: ["wemeetapp.exe"],
    "voov meeting": ["wemeetapp.exe"],
    "com.tencent.meeting": ["wemeetapp.exe"],
    "microsoft teams": ["ms-teams.exe", "teams.exe"],
    "com.microsoft.teams2": ["ms-teams.exe", "teams.exe"],
    飞书: ["feishu.exe"],
    feishu: ["feishu.exe"],
    lark: ["lark.exe"],
    企业微信: ["wxwork.exe"],
    wecom: ["wxwork.exe"],
    qq: ["qq.exe"],
    telegram: ["telegram.exe"],
    webex: ["webex.exe"],
    dingtalk: ["dingtalk.exe"],
    钉钉: ["dingtalk.exe"],
    "com.alibaba.dingtalkmac": ["dingtalk.exe"],
    slack: ["slack.exe"],
    "com.tinyspeck.slackmacgap": ["slack.exe"],
    discord: ["discord.exe"],
    "com.hnc.discord": ["discord.exe"],
  }),
);
// The reader can be on another computer. Match registered app identities
// exactly so a similarly named process keeps its own source mark.
const sessionLogos = new Map(AGENT_SESSIONS.map(({ source, id }) => [source, id]));
sessionLogos.set("claude.desktop", "claude-desktop");
sessionLogos.set("claude-desktop.session", "claude-desktop");
const appLogos = new Map<string, string>();
for (const { id, windowsExecutables, macBundle } of AGENT_SESSIONS) {
  for (const name of windowsExecutables ?? []) appLogos.set(name.toLowerCase(), id);
  if (macBundle) appLogos.set(macBundle.toLowerCase(), id);
}
for (const [logo, names] of Object.entries({
  wechat: ["weixin.exe", "wechat.exe"],
  chrome: ["chrome.exe"],
  edge: ["msedge.exe"],
  firefox: ["firefox.exe"],
  brave: ["brave.exe"],
  safari: ["com.apple.safari"],
  zen: ["zen.exe"],
  zed: ["zed.exe"],
  "windows-terminal": ["windowsterminal.exe"],
  tacit: ["tacit.exe"],
  "claude-desktop": ["claude.exe", "com.anthropic.claudefordesktop"],
  teams: ["ms-teams.exe", "teams.exe"],
  zoom: ["zoom.exe"],
  "tencent-meeting": ["wemeetapp.exe"],
  dingtalk: ["dingtalk.exe"],
  feishu: ["feishu.exe", "lark.exe"],
  wecom: ["wxwork.exe"],
  qq: ["qq.exe"],
  telegram: ["telegram.exe"],
  webex: ["webex.exe", "ciscocollabhost.exe", "atmgr.exe"],
  slack: ["slack.exe"],
  discord: ["discord.exe"],
})) {
  for (const name of names) appLogos.set(name, logo);
}
const appsByAlias = new Map(
  catalog.apps.flatMap((entry) =>
    [...entry.mac, ...entry.windows].map((alias) => [alias.toLowerCase(), entry] as const),
  ),
);
const weChatApp = appsByAlias.get(WECHAT_DESKTOP_APP.toLowerCase())!;
appsByAlias.set(WECHAT_ANDROID_APP, weChatApp);
appsByAlias.set("weixin", weChatApp);
appsByAlias.set("wechat", weChatApp);
appsByAlias.set("微信", weChatApp);
const skeleton = new Set([
  "mac.screen",
  "windows.screen",
  "mac.browser",
  "windows.browser",
  "mac.app",
  "android.usage",
]);
export const isSkeleton = (source: string) => skeleton.has(source);
const appTitleSources = new Set(["mac.screen", "windows.screen", "mac.app"]);

export const glyphNames = {
  browser: "globe",
  editor: "code",
  terminal: "terminal-window",
  ai: "sparkle",
  chat: "chats-circle",
  app: "app-window",
  phoneAudio: "phone-wave",
  watchAudio: "watch-wave",
  audio: "wave",
  note: "pen",
  phoneUsage: "device-mobile",
  notification: "chat-circle-dots",
  correction: "fix",
  record: "squares-four",
};
type Kind = keyof typeof glyphNames;

export const sessionGlyphs = new Map(
  AGENT_SESSIONS.map(({ source, symbol }) => [source, symbol ?? "terminal-window"] as const),
);
sessionGlyphs.set("claude.desktop", "asterisk");
sessionGlyphs.set("claude-desktop.session", "asterisk");

export function sourceGlyph(source: string, kind: Kind) {
  return sessionGlyphs.get(source) ?? glyphNames[kind];
}
export function markStyle(glyph: string) {
  if (glyph === "wave" || glyph === "phone-wave" || glyph === "watch-wave")
    return { glyph, family: "recording", tone: "accent" };
  if (glyph === "pen" || glyph === "fix") return { glyph, family: "written", tone: "ochre" };
  const tone = ["sparkle", "asterisk", "open-ai-logo"].includes(glyph)
    ? "plum"
    : ["app-window", "globe", "terminal-window", "device-mobile", "file-text"].includes(glyph)
      ? "blue"
      : ["chats-circle", "chat-circle-dots"].includes(glyph)
        ? "jade"
        : "neutral";
  return { glyph, family: "stand-in", tone };
}

function sourceInfo(source: string, lang: Lang): { label: string; kind: Kind } {
  const zh = lang === "zh";
  if (agentExecutables.has(source) || Object.hasOwn(AGENT_SESSION_NAMES, source))
    return {
      label: Object.hasOwn(AGENT_SESSION_NAMES, source) ? AGENT_SESSION_NAMES[source] : "Claude",
      kind: "ai",
    };
  if (source === "mac.browser" || source === "windows.browser")
    return { label: zh ? "浏览器" : "Browser", kind: "browser" };
  if (source === "android.usage") return { label: zh ? "手机应用" : "Phone apps", kind: "phoneUsage" };
  if (source === "android.notification") return { label: zh ? "手机聊天" : "Phone chats", kind: "notification" };
  if (source === "mac.screen" || source === "windows.screen") return { label: zh ? "屏幕" : "Screen", kind: "app" };
  if (source === "mac.app") return { label: zh ? "应用" : "App", kind: "app" };
  if (source === "watch.audio") return { label: zh ? "手表录音" : "Apple Watch recording", kind: "watchAudio" };
  if (source === "android.audio") return { label: zh ? "手机录音" : "Phone recording", kind: "phoneAudio" };
  if (source === "mac.audio" || source === "windows.audio")
    return { label: zh ? "对话" : "Conversation", kind: "audio" };
  if (isWeChatSource(source)) return { label: zh ? "微信" : "WeChat", kind: "chat" };
  if (source === "mac.shell") return { label: zh ? "终端" : "Terminal", kind: "terminal" };
  if (source === "manual.note") return { label: zh ? "补写" : "Note", kind: "note" };
  if (source === "manual.media") return { label: zh ? "导入资料" : "Imported media", kind: "note" };
  if (source === "manual.agent") return { label: zh ? "AI 补写" : "AI note", kind: "note" };
  if (source === "manual.correction") return { label: zh ? "修正" : "Correction", kind: "correction" };
  return { label: zh ? "原始记录" : "Record", kind: "record" };
}

export function recordSourceApp(record?: Pick<RecordSummary, "source" | "context" | "title"> | null): SourceApp {
  if (!record) return { source: "" };
  const { source, context, title } = record;
  return { source, app: context?.app, name: recordedAppName(source, context?.app, title) };
}

export function recordDisplayTitle(record: Pick<RecordSummary, "source" | "context" | "title">, lang: Lang) {
  const title = record.title.trim();
  const [app, ...window] = title.split(" · ");
  if (appTitleSources.has(record.source) && app && !usableAppName(app)) {
    return [sourceLabel(recordSourceApp(record), lang), ...window].join(" · ");
  }
  return title;
}

export function sourcePresentation({ source, app, name }: SourceApp, lang: Lang) {
  const raw = usableAppName(app);
  const recordedAlias = raw?.toLowerCase();
  const weChatAlias = WECHAT_DESKTOP_APP.toLowerCase();
  const alias =
    source === ANDROID_WECHAT_SOURCE && (!recordedAlias || recordedAlias === WECHAT_ANDROID_APP)
      ? weChatAlias
      : recordedAlias;
  const fallback = sourceInfo(source, lang);
  if (fallback.kind === "audio" || fallback.kind === "phoneAudio" || fallback.kind === "watchAudio") {
    const label = fallback.kind === "audio" ? (lang === "zh" ? "录音" : "Recording") : fallback.label;
    return { ...fallback, label, key: source, executables: [], logo: undefined };
  }
  const recordedName = usableAppName(name);
  const identity = alias ?? (fallback.kind === "chat" ? weChatAlias : (recordedName?.toLowerCase() ?? ""));
  const browser = source.endsWith(".browser") ? browserAliases.get(identity) : undefined;
  const entry = appsByAlias.get(browser ?? identity);
  const recordedExe = alias?.endsWith(".exe") ? alias : undefined;
  const displayName = recordedName?.toLowerCase() === alias ? undefined : recordedName;
  const executables = [
    ...new Set(
      [
        ...(recordedExe ? [recordedExe] : []),
        ...(entry?.windows ??
          meetingAliases.get(identity) ??
          (fallback.kind === "chat" ? ["weixin.exe", "wechat.exe"] : [])),
        ...(agentExecutables.get(source) ?? []),
      ].map((exe) => exe.toLowerCase()),
    ),
  ];
  const rawLabel = recordedExe ? raw?.slice(0, -4) : raw && !/^[\w-]+(?:\.[\w-]+)+$/.test(raw) ? raw : undefined;
  const label =
    displayName ??
    (fallback.kind === "ai" || fallback.kind === "chat"
      ? fallback.label
      : (entry?.label ??
        rawLabel ??
        (appTitleSources.has(source) ? (lang === "zh" ? "应用活动" : "App activity") : fallback.label)));
  const kind = fallback.kind === "ai" ? "ai" : ((entry?.kind ?? fallback.kind) as Kind);
  const logo =
    sessionLogos.get(source) ??
    (isWeChatSource(source) ? "wechat" : (appLogos.get(browser ?? identity) ?? appLogos.get(executables[0] ?? "")));
  return { label, kind, executables, logo, key: browser ?? alias ?? displayName?.toLowerCase() ?? source };
}

export function sourceLabel(app: SourceApp, lang: Lang): string {
  return sourcePresentation(app, lang).label;
}

/** A filter identifies the recorded source even when several computers use the same source label in the reader. */
export function searchSourceName(
  source: string,
  lang: Lang,
  all?: ReadonlySet<string>,
  extensions?: ExtensionSource[],
) {
  if (Object.hasOwn(AGENT_SESSION_NAMES, source) || agentExecutables.has(source)) return sourceInfo(source, lang).label;
  const zh = lang === "zh";
  const dot = source.indexOf(".");
  const platform = source.slice(0, dot);
  const other = platform === "mac" ? "windows" : platform === "windows" ? "mac" : undefined;
  const name =
    source === "mac.audio" || source === "windows.audio" ? (zh ? "录音" : "Recording") : sourceInfo(source, lang).label;
  const formerSources: Record<string, string> = {
    "mac.file": zh ? "文件" : "File",
    "mac.git": "Git",
    "mac.clipboard": zh ? "剪贴板" : "Clipboard",
    "mac.calendar": zh ? "日历" : "Calendar",
  };
  if (source.startsWith("plugin.ext_")) {
    const id = source.slice("plugin.".length).replaceAll("_", "-");
    const title = extensions?.find((item) => item.id === id)?.name.trim();
    return title && title !== source ? title : id;
  }
  const label = Object.hasOwn(formerSources, source)
    ? formerSources[source]
    : sourceInfo(source, lang).kind === "record"
      ? zh
        ? "其他来源"
        : "Other sources"
      : name;
  return other && all?.has(other + source.slice(dot))
    ? label + (zh ? "，" : ", ") + (platform === "mac" ? "Mac" : "Windows")
    : label;
}

export function timelineSourceApps(item: Pick<TimelineItem, "apps" | "sources">, lang: Lang) {
  const apps = item.apps ?? [];
  const represented = new Set(apps.map((app) => app.source));
  const candidates: SourceApp[] = [
    ...apps,
    ...item.sources.filter((source) => !represented.has(source)).map((source) => ({ source })),
  ];
  const unique = new Map<string, SourceApp>();
  for (const app of candidates) {
    const info = sourcePresentation(app, lang);
    // The same chat may be identified by its Windows executable, bundle ID or Android package.
    const key = info.logo === "wechat" ? WECHAT_DESKTOP_APP.toLowerCase() : info.key;
    const previous = unique.get(key);
    if (!previous || (!usableAppName(previous.name) && usableAppName(app.name))) unique.set(key, app);
  }
  return [...unique].map(([key, app]) => ({ key, app }));
}
