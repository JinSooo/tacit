import { useEffect, useState } from "react";
import {
  AppWindowIcon, AsteriskIcon, ChatCircleDotsIcon, ChatsCircleIcon, CircleDashedIcon, CodeIcon,
  DeviceMobileIcon, DeviceMobileSpeakerIcon, GlobeIcon, MicrophoneIcon, NotePencilIcon, OpenAiLogoIcon,
  PencilSimpleLineIcon, SparkleIcon, TerminalWindowIcon,
} from "@phosphor-icons/react";
import { AGENT_SESSIONS, AGENT_SESSION_NAMES } from "../../packages/record/agent-tools";
import { recordedAppName } from "../../packages/record/recorded-app-name";
import { ANDROID_WECHAT_SOURCE, WECHAT_ANDROID_APP, WECHAT_DESKTOP_APP } from "../../packages/record/desktop-sources";
import catalog from "../../packages/record/timeline-apps.json";
import { api, native } from "./api";
import type { RecordSummary, SourceApp, TimelineItem } from "./backendTypes";
import type { Lang } from "./i18n";

const agentExecutables = new Map<string, string[]>(Object.entries({
  "claude_code.session": ["claude.exe"],
  "claude.desktop": ["claude.exe"],
  "claude-desktop.session": ["claude.exe"],
  "codex.session": ["codex.exe", "chatgpt.exe"],
  "antigravity.session": ["antigravity.exe"],
  "opencode.session": ["opencode.exe"],
  "codebuddy.session": ["codebuddy.exe"],
  "workbuddy.session": ["workbuddy.exe"],
  "copilot_cli.session": ["copilot.exe"],
  "droid.session": ["droid.exe"],
  "qwen_code.session": ["qwen.exe"],
  "gemini_cli.session": ["gemini.exe"],
}));
const browserAliases = new Map(Object.entries({
  safari: "com.apple.safari", chrome: "chrome.exe", brave: "brave.exe", edge: "msedge.exe", firefox: "firefox.exe",
}));
const appsByAlias = new Map(catalog.apps.flatMap(entry =>
  [...entry.mac, ...entry.windows].map(alias => [alias.toLowerCase(), entry] as const)));
const skeleton = new Set(["mac.screen", "windows.screen", "mac.browser", "windows.browser", "mac.app", "android.usage"]);
export const isSkeleton = (source: string) => skeleton.has(source);
const appTitleSources = new Set(["mac.screen", "windows.screen", "mac.app"]);

const glyphs = {
  browser: GlobeIcon, editor: CodeIcon, terminal: TerminalWindowIcon, ai: SparkleIcon, chat: ChatsCircleIcon,
  app: AppWindowIcon, phoneAudio: DeviceMobileSpeakerIcon, audio: MicrophoneIcon, note: PencilSimpleLineIcon,
  phoneUsage: DeviceMobileIcon, notification: ChatCircleDotsIcon, correction: NotePencilIcon, record: CircleDashedIcon,
};
type Kind = keyof typeof glyphs;

const toolSymbols = new Map([["asterisk", AsteriskIcon], ["open-ai-logo", OpenAiLogoIcon]]);
const sessionGlyphs = new Map(AGENT_SESSIONS.map(({ source, symbol }) =>
  [source, toolSymbols.get(symbol ?? "") ?? TerminalWindowIcon] as const));
sessionGlyphs.set("claude.desktop", AsteriskIcon);
sessionGlyphs.set("claude-desktop.session", AsteriskIcon);

function sourceInfo(source: string, lang: Lang): { label: string; kind: Kind } {
  const zh = lang === "zh";
  if (agentExecutables.has(source) || source.endsWith(".session")) return {
    label: Object.hasOwn(AGENT_SESSION_NAMES, source) ? AGENT_SESSION_NAMES[source]
      : agentExecutables.has(source) ? "Claude" : zh ? "AI 会话" : "AI session",
    kind: "ai",
  };
  if (source.endsWith(".browser")) return { label: zh ? "浏览器" : "Browser", kind: "browser" };
  if (source === "android.usage") return { label: zh ? "手机应用" : "Phone apps", kind: "phoneUsage" };
  if (source === "android.notification") return { label: zh ? "手机聊天" : "Phone chats", kind: "notification" };
  if (isSkeleton(source)) return { label: zh ? "应用活动" : "App activity", kind: "app" };
  if (source === "android.audio") return { label: zh ? "手机录音" : "Phone recording", kind: "phoneAudio" };
  if (source.endsWith(".audio")) return { label: zh ? "录音" : "Recording", kind: "audio" };
  if (source.includes("wechat")) return { label: zh ? "微信" : "WeChat", kind: "chat" };
  if (source.endsWith(".shell")) return { label: zh ? "终端" : "Terminal", kind: "terminal" };
  if (source === "manual.note") return { label: zh ? "补写" : "Note", kind: "note" };
  if (source === "manual.agent") return { label: zh ? "AI 补写" : "AI note", kind: "note" };
  if (source === "manual.correction") return { label: zh ? "修正" : "Correction", kind: "correction" };
  return { label: zh ? "原始记录" : "Record", kind: "record" };
}

function readableName(value?: string | null) {
  const name = value?.trim();
  return name && !/^unknown$/i.test(name) ? name : undefined;
}

export function recordSourceApp(record?: Pick<RecordSummary, "source" | "context" | "title"> | null): SourceApp {
  if (!record) return { source: "" };
  const { source, context, title } = record;
  return { source, app: context?.app, name: recordedAppName(source, context?.app, title) };
}

export function recordDisplayTitle(record: Pick<RecordSummary, "source" | "context" | "title">, lang: Lang) {
  const title = record.title.trim();
  if (appTitleSources.has(record.source) && /^unknown(?: · |$)/i.test(title)) {
    return title.replace(/^unknown/i, sourceLabel(recordSourceApp(record), lang));
  }
  return title;
}

export function sourcePresentation({ source, app, name }: SourceApp, lang: Lang) {
  const raw = readableName(app);
  const recordedAlias = raw?.toLowerCase();
  const weChatAlias = WECHAT_DESKTOP_APP.toLowerCase();
  const alias = source === ANDROID_WECHAT_SOURCE && (!recordedAlias || recordedAlias === WECHAT_ANDROID_APP)
    ? weChatAlias : recordedAlias;
  const fallback = sourceInfo(source, lang);
  if (fallback.kind === "audio" || fallback.kind === "phoneAudio") {
    return { ...fallback, key: source, executables: [] };
  }
  const browser = alias && source.endsWith(".browser") ? browserAliases.get(alias) : undefined;
  const entry = appsByAlias.get(browser ?? alias ?? (fallback.kind === "chat" ? weChatAlias : ""));
  const recordedExe = alias?.endsWith(".exe") ? alias : undefined;
  const recordedName = readableName(name);
  const displayName = recordedName?.toLowerCase() === alias ? undefined : recordedName;
  const executables = [...new Set([
    ...(recordedExe ? [recordedExe] : []),
    ...(entry?.windows ?? (fallback.kind === "chat" ? ["weixin.exe", "wechat.exe"] : [])),
    ...(agentExecutables.get(source) ?? []),
  ].map(exe => exe.toLowerCase()))];
  const rawLabel = recordedExe ? raw?.slice(0, -4) : raw && !/^[\w-]+(?:\.[\w-]+)+$/.test(raw) ? raw : undefined;
  const label = displayName ?? (fallback.kind === "ai" || fallback.kind === "chat" ? fallback.label : entry?.label ?? rawLabel ?? fallback.label);
  const kind = fallback.kind === "ai" ? "ai" : (entry?.kind ?? fallback.kind) as Kind;
  return { label, kind, executables, key: browser ?? alias ?? displayName?.toLowerCase() ?? source };
}

export function sourceLabel(app: SourceApp, lang: Lang): string {
  return sourcePresentation(app, lang).label;
}

/** A filter identifies the recorded source even when several computers use the same source label in the reader. */
export function searchSourceName(source: string, lang: Lang) {
  const zh = lang === "zh";
  if (agentExecutables.has(source)) return sourceInfo(source, lang).label;
  const [platform, kind] = source.split(".");
  const names: Record<string, string> = {
    audio: zh ? "录音" : "recording", screen: zh ? "屏幕" : "Screen", browser: zh ? "浏览器" : "Browser",
    wechat: zh ? "微信" : "WeChat", app: zh ? "应用" : "Apps", file: zh ? "文件" : "Files",
    shell: zh ? "终端" : "Terminal", git: "Git", clipboard: zh ? "剪贴板" : "Clipboard", calendar: zh ? "日历" : "Calendar",
  };
  if (["mac", "windows"].includes(platform) && Object.hasOwn(names, kind)) {
    return (platform === "mac" ? "Mac" : "Windows") + " · " + names[kind];
  }
  if ([ANDROID_WECHAT_SOURCE, "android.audio", "android.usage", "android.notification", "manual.note", "manual.agent", "manual.correction"].includes(source)) return sourceInfo(source, lang).label;
  return source;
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

export function SourceIcon({ app, lang, size = 14 }: { app: SourceApp; lang: Lang; size?: number }) {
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
  const Glyph = sessionGlyphs.get(app.source) ?? glyphs[kind];
  return <span className="source-icon" title={label} aria-label={label} role="img">
    {image?.names === names ? <img alt="" src={image.png} width={size} height={size} />
      : <span className="source-icon-plate" data-kind={kind} style={{ width: size, height: size }}><Glyph size={size * .78} aria-hidden /></span>}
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
    if (!previous || (!readableName(previous.name) && readableName(app.name))) unique.set(key, app);
  }
  return [...unique].map(([key, app]) => ({ key, app }));
}

export function SourceIcons({ item, lang }: { item: TimelineItem; lang: Lang }) {
  const unique = timelineSourceApps(item, lang);
  return <span className="source-icons" title={unique.map(({ app }) => sourceLabel(app, lang)).join(lang === "zh" ? "、" : ", ")}>
    {unique.map(({ key, app }) => <SourceIcon key={key} app={app} lang={lang} />)}
  </span>;
}
