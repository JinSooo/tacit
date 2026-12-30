import { useEffect, useState, type CSSProperties } from "react";
import {
  AsteriskIcon, ChatCircleDotsIcon, ChatsCircleIcon, CircleDashedIcon, CodeIcon, DeviceMobileIcon, FileTextIcon,
  MagnifyingGlassIcon, PlugsConnectedIcon,
  OpenAiLogoIcon, SparkleIcon, TerminalWindowIcon,
} from "@phosphor-icons/react";
import { isDrawnMark, SourceMark } from "./search/SourceMark";
import { AGENT_SESSIONS, AGENT_SESSION_NAMES } from "../../packages/record/agent-tools";
import { recordedAppName, usableAppName } from "../../packages/record/recorded-app-name";
import { ANDROID_WECHAT_SOURCE, isWeChatSource, WECHAT_ANDROID_APP, WECHAT_DESKTOP_APP } from "../../packages/record/desktop-sources";
import catalog from "../../packages/record/timeline-apps.json";
import { api, native } from "./api";
import type { ExtensionSource, RecordSummary, SourceApp, TimelineItem } from "./backendTypes";
import type { Lang } from "./i18n";

// Icon candidates include shared launchers that do not by themselves prove session activity.
const agentExecutables = new Map<string, readonly string[]>(AGENT_SESSIONS.map(tool => [tool.source, tool.windowsExecutables ?? []]));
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
})) agentExecutables.set(source, [...(agentExecutables.get(source) ?? []), ...additional]);
const browserAliases = new Map(Object.entries({
  safari: "com.apple.safari", chrome: "chrome.exe", brave: "brave.exe", edge: "msedge.exe", firefox: "firefox.exe",
}));
const meetingAliases = new Map(Object.entries({
  zoom: ["zoom.exe"], "us.zoom.xos": ["zoom.exe"],
  "腾讯会议": ["wemeetapp.exe"], "voov meeting": ["wemeetapp.exe"], "com.tencent.meeting": ["wemeetapp.exe"],
  "microsoft teams": ["ms-teams.exe", "teams.exe"], "com.microsoft.teams2": ["ms-teams.exe", "teams.exe"],
  "钉钉": ["dingtalk.exe"], "com.alibaba.dingtalkmac": ["dingtalk.exe"],
  slack: ["slack.exe"], "com.tinyspeck.slackmacgap": ["slack.exe"],
  discord: ["discord.exe"], "com.hnc.discord": ["discord.exe"],
}));
const appsByAlias = new Map(catalog.apps.flatMap(entry =>
  [...entry.mac, ...entry.windows].map(alias => [alias.toLowerCase(), entry] as const)));
const weChatApp = appsByAlias.get(WECHAT_DESKTOP_APP.toLowerCase())!;
appsByAlias.set("wechat", weChatApp);
appsByAlias.set("微信", weChatApp);
const skeleton = new Set(["mac.screen", "windows.screen", "mac.browser", "windows.browser", "mac.app", "android.usage"]);
export const isSkeleton = (source: string) => skeleton.has(source);
const appTitleSources = new Set(["mac.screen", "windows.screen", "mac.app"]);

const iconsByGlyph = {
  "magnifying-glass": MagnifyingGlassIcon, "plugs-connected": PlugsConnectedIcon, "circle-dashed": CircleDashedIcon,
  asterisk: AsteriskIcon, "chat-circle-dots": ChatCircleDotsIcon, "chats-circle": ChatsCircleIcon, code: CodeIcon,
  "device-mobile": DeviceMobileIcon, "file-text": FileTextIcon, "open-ai-logo": OpenAiLogoIcon,
  sparkle: SparkleIcon, "terminal-window": TerminalWindowIcon,
};
const glyphNames = {
  browser: "globe", editor: "code", terminal: "terminal-window", ai: "sparkle", chat: "chats-circle",
  app: "app-window", phoneAudio: "phone-wave", watchAudio: "watch-wave", audio: "wave", note: "pen", phoneUsage: "device-mobile",
  notification: "chat-circle-dots", correction: "fix", record: "squares-four",
};
type Kind = keyof typeof glyphNames;

const sessionGlyphs = new Map(AGENT_SESSIONS.map(({ source, symbol }) => [source, symbol ?? "terminal-window"] as const));
sessionGlyphs.set("claude.desktop", "asterisk");
sessionGlyphs.set("claude-desktop.session", "asterisk");

function markStyle(glyph: string) {
  if (glyph === "wave" || glyph === "phone-wave" || glyph === "watch-wave") return { glyph, family: "recording", tone: "accent" };
  if (glyph === "pen" || glyph === "fix") return { glyph, family: "written", tone: "ochre" };
  const tone = ["sparkle", "asterisk", "open-ai-logo"].includes(glyph) ? "plum"
    : ["app-window", "globe", "terminal-window", "device-mobile", "file-text"].includes(glyph) ? "blue"
    : ["chats-circle", "chat-circle-dots"].includes(glyph) ? "jade" : "neutral";
  return { glyph, family: "stand-in", tone };
}

function sourceInfo(source: string, lang: Lang): { label: string; kind: Kind } {
  const zh = lang === "zh";
  if (agentExecutables.has(source) || Object.hasOwn(AGENT_SESSION_NAMES, source)) return {
    label: Object.hasOwn(AGENT_SESSION_NAMES, source) ? AGENT_SESSION_NAMES[source] : "Claude",
    kind: "ai",
  };
  if (source === "mac.browser" || source === "windows.browser") return { label: zh ? "浏览器" : "Browser", kind: "browser" };
  if (source === "android.usage") return { label: zh ? "手机应用" : "Phone apps", kind: "phoneUsage" };
  if (source === "android.notification") return { label: zh ? "手机聊天" : "Phone chats", kind: "notification" };
  if (source === "mac.screen" || source === "windows.screen") return { label: zh ? "屏幕" : "Screen", kind: "app" };
  if (source === "mac.app") return { label: zh ? "应用" : "App", kind: "app" };
  if (source === "watch.audio") return { label: zh ? "手表录音" : "Apple Watch recording", kind: "watchAudio" };
  if (source === "android.audio") return { label: zh ? "手机录音" : "Phone recording", kind: "phoneAudio" };
  if (source === "mac.audio" || source === "windows.audio") return { label: zh ? "对话" : "Conversation", kind: "audio" };
  if (isWeChatSource(source)) return { label: zh ? "微信" : "WeChat", kind: "chat" };
  if (source === "mac.shell") return { label: zh ? "终端" : "Terminal", kind: "terminal" };
  if (source === "manual.note") return { label: zh ? "补写" : "Note", kind: "note" };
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
  const alias = source === ANDROID_WECHAT_SOURCE && (!recordedAlias || recordedAlias === WECHAT_ANDROID_APP)
    ? weChatAlias : recordedAlias;
  const fallback = sourceInfo(source, lang);
  if (fallback.kind === "audio" || fallback.kind === "phoneAudio" || fallback.kind === "watchAudio") {
    const label = fallback.kind === "audio" ? lang === "zh" ? "录音" : "Recording" : fallback.label;
    return { ...fallback, label, key: source, executables: [] };
  }
  const browser = alias && source.endsWith(".browser") ? browserAliases.get(alias) : undefined;
  const entry = appsByAlias.get(browser ?? alias ?? (fallback.kind === "chat" ? weChatAlias : ""));
  const recordedExe = alias?.endsWith(".exe") ? alias : undefined;
  const recordedName = usableAppName(name);
  const displayName = recordedName?.toLowerCase() === alias ? undefined : recordedName;
  const executables = [...new Set([
    ...(recordedExe ? [recordedExe] : []),
    ...(entry?.windows ?? meetingAliases.get(alias ?? recordedName?.toLowerCase() ?? "") ?? (fallback.kind === "chat" ? ["weixin.exe", "wechat.exe"] : [])),
    ...(agentExecutables.get(source) ?? []),
  ].map(exe => exe.toLowerCase()))];
  const rawLabel = recordedExe ? raw?.slice(0, -4) : raw && !/^[\w-]+(?:\.[\w-]+)+$/.test(raw) ? raw : undefined;
  const label = displayName ?? (fallback.kind === "ai" || fallback.kind === "chat" ? fallback.label : entry?.label ?? rawLabel ?? (appTitleSources.has(source) ? lang === "zh" ? "应用活动" : "App activity" : fallback.label));
  const kind = fallback.kind === "ai" ? "ai" : (entry?.kind ?? fallback.kind) as Kind;
  return { label, kind, executables, key: browser ?? alias ?? displayName?.toLowerCase() ?? source };
}

export function sourceLabel(app: SourceApp, lang: Lang): string {
  return sourcePresentation(app, lang).label;
}

/** A filter identifies the recorded source even when several computers use the same source label in the reader. */
export function searchSourceName(source: string, lang: Lang, all?: ReadonlySet<string>, extensions?: ExtensionSource[]) {
  if (Object.hasOwn(AGENT_SESSION_NAMES, source) || agentExecutables.has(source)) return sourceInfo(source, lang).label;
  const zh = lang === "zh";
  const dot = source.indexOf(".");
  const platform = source.slice(0, dot);
  const other = platform === "mac" ? "windows" : platform === "windows" ? "mac" : undefined;
  const name = source === "mac.audio" || source === "windows.audio" ? zh ? "录音" : "Recording" : sourceInfo(source, lang).label;
  const formerSources: Record<string, string> = {
    "mac.file": zh ? "文件" : "File", "mac.git": "Git", "mac.clipboard": zh ? "剪贴板" : "Clipboard", "mac.calendar": zh ? "日历" : "Calendar",
  };
  if (source.startsWith("plugin.ext_")) {
    const id = source.slice("plugin.".length).replaceAll("_", "-");
    const title = extensions?.find(item => item.id === id)?.name.trim();
    return title && title !== source ? title : id;
  }
  const label = Object.hasOwn(formerSources, source) ? formerSources[source]
    : sourceInfo(source, lang).kind === "record" ? zh ? "其他来源" : "Other sources" : name;
  return other && all?.has(other + source.slice(dot))
    ? label + (zh ? "，" : ", ") + (platform === "mac" ? "Mac" : "Windows") : label;
}

const icons = new Map<string, Promise<string | null>>();
function nativeIcon(exe: string) {
  const existing = icons.get(exe);
  if (existing) return existing;
  if (icons.size >= 128) icons.clear();
  const lookup = api.icon(exe).catch(() => null).then(png => {
    if (!png && icons.get(exe) === lookup) icons.delete(exe);
    return png;
  });
  icons.set(exe, lookup);
  return lookup;
}

/** The icon of the app on this computer, or a drawn mark. It grows with the text of the page it stands in. */
export function SourceIcon({ app, lang, size = 16 }: { app: SourceApp; lang: Lang; size?: number }) {
  const { executables, label, kind } = sourcePresentation(app, lang);
  const names = executables.join("|");
  const [image, setImage] = useState<{ names: string; png: string }>();
  useEffect(() => {
    if (!native || !names) return;
    let active = true;
    let loading = false;
    let loaded = false;
    async function load() {
      if (loading || loaded) return;
      loading = true;
      try {
        for (const exe of names.split("|")) {
          const png = await nativeIcon(exe);
          if (!active) return;
          if (png) {
            loaded = true;
            setImage({ names, png });
            return;
          }
        }
      } finally {
        loading = false;
      }
    }
    void load();
    window.addEventListener("focus", load);
    return () => {
      active = false;
      window.removeEventListener("focus", load);
    };
  }, [names]);
  const glyph = sessionGlyphs.get(app.source) ?? glyphNames[kind];
  return <span className="source-icon" title={label} aria-label={label} role="img" style={{ "--icon": `${size}px` } as CSSProperties}>
    {image?.names === names ? <img alt="" src={image.png} /> : <MarkPlate glyph={glyph} kind={kind} />}
  </span>;
}

/** Categories with no single application still use the same artwork and colors as the reader. */
export function SourceBadge({ glyph, size = 28 }: { glyph: string; size?: number }) {
  return <span className="source-icon" aria-hidden style={{ "--icon": `${size}px` } as CSSProperties}>
    <MarkPlate glyph={glyph} />
  </span>;
}

function MarkPlate({ glyph, kind }: { glyph: string; kind?: Kind }) {
  const { family, tone } = markStyle(glyph);
  const Glyph = iconsByGlyph[glyph as keyof typeof iconsByGlyph] ?? SparkleIcon;
  return <span className="source-icon-plate" data-kind={kind} data-glyph={glyph} data-family={family} data-tone={tone}>
    {isDrawnMark(glyph) ? <SourceMark glyph={glyph} size="88%" /> : <Glyph size="90%" weight={glyph === "open-ai-logo" ? "regular" : "fill"} aria-hidden />}
  </span>;
}

export function timelineSourceApps(item: Pick<TimelineItem, "apps" | "sources">, lang: Lang) {
  const apps = item.apps ?? [];
  const represented = new Set(apps.map(app => app.source));
  const candidates: SourceApp[] = [...apps, ...item.sources.filter(source => !represented.has(source)).map(source => ({ source }))];
  const unique = new Map<string, SourceApp>();
  for (const app of candidates) {
    const { key } = sourcePresentation(app, lang);
    const previous = unique.get(key);
    if (!previous || (!usableAppName(previous.name) && usableAppName(app.name))) unique.set(key, app);
  }
  return [...unique].map(([key, app]) => ({ key, app }));
}

export function SourceIcons({ item, lang, decorative }: { item: TimelineItem; lang: Lang; decorative?: boolean }) {
  const unique = timelineSourceApps(item, lang);
  return <span className="source-icons" aria-hidden={decorative} title={unique.map(({ app }) => sourceLabel(app, lang)).join(lang === "zh" ? "、" : ", ")}>
    {unique.slice(0, 3).map(({ key, app }) => <SourceIcon key={key} app={app} lang={lang} />)}
  </span>;
}
