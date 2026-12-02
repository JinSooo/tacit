import { useEffect, useState } from "react";
import { AsteriskIcon, BrowserIcon, ChatCircleIcon, CodeIcon, DesktopIcon, DeviceMobileIcon, MicrophoneIcon, NoteIcon, OpenAiLogoIcon, TerminalWindowIcon } from "@phosphor-icons/react";
import { api, native } from "./api";
import type { SourceApp, TimelineItem } from "./backendTypes";
import type { Lang } from "./i18n";

const agentApps = new Map<string, [string, string[]]>(Object.entries({
  "claude_code.session": ["Claude Code", ["claude.exe"]],
  "claude.desktop": ["Claude", ["claude.exe"]],
  "claude-desktop.session": ["Claude", ["claude.exe"]],
  "codex.session": ["Codex", ["codex.exe", "chatgpt.exe"]],
  "antigravity.session": ["Antigravity", ["antigravity.exe"]],
  "opencode.session": ["OpenCode", ["opencode.exe"]],
  "codebuddy.session": ["CodeBuddy", ["codebuddy.exe"]],
  "workbuddy.session": ["WorkBuddy", ["workbuddy.exe"]],
  "copilot_cli.session": ["Copilot CLI", ["copilot.exe"]],
  "droid.session": ["Droid", ["droid.exe"]],
  "qwen_code.session": ["Qwen Code", ["qwen.exe"]],
  "gemini_cli.session": ["Gemini CLI", ["gemini.exe"]],
} as Record<string, [string, string[]]>));
// App names come from the recorded window titles, so they must never resolve through Object.prototype.
const knownApps = new Map(Object.entries({
  "brave.exe": "Brave",
  "chrome.exe": "Chrome",
  "firefox.exe": "Firefox",
  "msedge.exe": "Microsoft Edge",
  "code.exe": "Visual Studio Code",
  "explorer.exe": "File Explorer",
  "weixin.exe": "WeChat",
  "wechat.exe": "WeChat",
}));
const browserExecutables = new Map(Object.entries({
  safari: "safari.exe", chrome: "chrome.exe", brave: "brave.exe", edge: "msedge.exe", firefox: "firefox.exe",
}));
const skeleton = new Set(["mac.screen", "windows.screen", "mac.browser", "windows.browser", "mac.app", "android.usage"]);
export const isSkeleton = (source: string) => skeleton.has(source);

function sourceInfo(source: string, lang: Lang) {
  const zh = lang === "zh";
  if (agentApps.has(source) || source.endsWith(".session")) return {
    label: agentApps.get(source)?.[0] ?? (zh ? "AI 会话" : "AI session"),
    glyph: source === "codex.session" ? OpenAiLogoIcon : source.startsWith("claude") ? AsteriskIcon : TerminalWindowIcon,
  };
  if (source.endsWith(".browser")) return { label: zh ? "浏览器" : "Browser", glyph: BrowserIcon };
  if (isSkeleton(source)) return { label: zh ? "屏幕和应用" : "Screen and apps", glyph: DesktopIcon };
  if (source === "android.audio") return { label: zh ? "手机录音" : "Phone recording", glyph: DeviceMobileIcon };
  if (source.endsWith(".audio")) return { label: zh ? "对话" : "Conversation", glyph: MicrophoneIcon };
  if (source.includes("wechat")) return { label: zh ? "微信" : "WeChat", glyph: ChatCircleIcon };
  if (source === "manual.note") return { label: zh ? "补写" : "Note", glyph: NoteIcon };
  return { label: zh ? "原始记录" : "Record", glyph: CodeIcon };
}

function exeNames({ source, app }: SourceApp): string[] {
  const name = app?.toLowerCase();
  if (source.includes("wechat") || name === "com.tencent.xinwechat") return ["weixin.exe", "wechat.exe"];
  const agentExecutables = agentApps.get(source)?.[1] ?? [];
  if (name?.endsWith(".exe")) return [name, ...agentExecutables.filter(exe => exe !== name)];
  const browser = name ? browserExecutables.get(name) : undefined;
  return browser ? [browser] : agentExecutables;
}

export function sourceLabel(app: SourceApp, lang: Lang): string {
  const exe = exeNames(app)[0];
  const fallback = sourceInfo(app.source, lang).label;
  if (agentApps.has(app.source)) return fallback;
  if (exe) return knownApps.get(exe) ?? exe.replace(/\.exe$/, "");
  return app.app && !app.app.includes(".") ? app.app : fallback;
}

/** A filter identifies the recorded source even when several computers use the same source label in the reader. */
export function searchSourceName(source: string, lang: Lang) {
  const zh = lang === "zh";
  const agent = agentApps.get(source);
  if (agent) return agent[0];
  const [platform, kind] = source.split(".");
  const names: Record<string, string> = {
    audio: zh ? "录音" : "recording", screen: zh ? "屏幕" : "Screen", browser: zh ? "浏览器" : "Browser",
    wechat: zh ? "微信" : "WeChat", app: zh ? "应用" : "Apps", file: zh ? "文件" : "Files",
    shell: zh ? "终端" : "Terminal", git: "Git", clipboard: zh ? "剪贴板" : "Clipboard", calendar: zh ? "日历" : "Calendar",
  };
  if (["mac", "windows"].includes(platform) && Object.hasOwn(names, kind)) {
    return (platform === "mac" ? "Mac" : "Windows") + " · " + names[kind];
  }
  if (source === "android.audio" || source === "manual.note") return sourceInfo(source, lang).label;
  if (source === "manual.correction") return zh ? "修正" : "Correction";
  if (source === "manual.agent") return zh ? "AI 补写" : "AI note";
  return source;
}

const icons = new Map<string, Promise<string | null>>();
function nativeIcon(exe: string) {
  const existing = icons.get(exe);
  if (existing) return existing;
  if (icons.size >= 128) icons.clear();
  const lookup = api.icon(exe).catch(() => null);
  icons.set(exe, lookup);
  return lookup;
}

export function SourceIcon({ app, lang, size = 14 }: { app: SourceApp; lang: Lang; size?: number }) {
  const names = exeNames(app).join("|");
  const [image, setImage] = useState<{ names: string; png: string }>();
  useEffect(() => {
    if (!native || !names) return;
    let active = true;
    async function load() {
      for (const exe of names.split("|")) {
        const png = await nativeIcon(exe);
        if (!active) return;
        if (png) {
          setImage({ names, png });
          return;
        }
      }
    }
    void load();
    return () => { active = false; };
  }, [names]);
  const label = sourceLabel(app, lang);
  const Glyph = sourceInfo(app.source, lang).glyph;
  return <span className="source-icon" title={label} aria-label={label} role="img">
    {image?.names === names ? <img alt="" src={image.png} width={size} height={size} /> : <Glyph size={size} aria-hidden />}
  </span>;
}

export function SourceIcons({ item, lang }: { item: TimelineItem; lang: Lang }) {
  const apps = (item.apps ?? []).filter(app => app.app);
  const withApp = new Set(apps.map(app => app.source));
  const candidates = [...apps, ...item.sources.filter(source => !withApp.has(source)).map(source => ({ source }))];
  const seen = new Set<string>();
  const unique = candidates.flatMap(app => {
    const key = exeNames(app)[0] ?? app.source;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ key, app }];
  });
  return <span className="source-icons" title={unique.map(({ app }) => sourceLabel(app, lang)).join(lang === "zh" ? "、" : ", ")}>
    {unique.slice(0, 3).map(({ key, app }) => <SourceIcon key={key} app={app} lang={lang} />)}
  </span>;
}
