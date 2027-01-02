// 官网构建：生成根路径语言分流页、中英文首页、独立下载页与 Markdown 文档站，并校验路由与链接一致性。
// 用法：bun site/build.ts          构建到 site/dist
//       bun site/build.ts --serve  构建并在 http://localhost:4300 预览（PORT 可覆盖），每次请求 HTML 时重新构建
import { checkedMirrors } from "../scripts/latest-json.ts";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { installerUrl, isVersion, PLATFORM_KEY, releasePage } from "../scripts/windows-release.ts";

export type Locale = "en" | "zh";
export type DocGroupId = "start" | "guides" | "reference" | "help" | "advanced";
export type DocSlug =
  | "trial-guide"
  | "windows"
  | "timeline-and-projects"
  | "sources-and-recording"
  | "importing-media"
  | "ai-tools-and-models"
  | "android-and-sync"
  | "privacy-and-data"
  | "faq"
  | "troubleshooting"
  | "changelog"
  | "server-deployment"
  | "installation"
  | "plugins";

export interface DocGroupMeta {
  id: DocGroupId;
  title: Record<Locale, string>;
  description: Record<Locale, string>;
}

export interface DocMeta {
  slug: DocSlug;
  group: DocGroupId;
  navTitle: Record<Locale, string>;
  summary: Record<Locale, string>;
}

export interface SearchIndexEntry {
  slug: DocSlug;
  docTitle: string;
  groupTitle: string;
  heading: string;
  anchor: string;
  text: string;
}

export interface TocItem {
  level: 2 | 3 | 4;
  id: string;
  text: string;
}

export interface RenderedDoc {
  title: string;
  html: string;
  toc: TocItem[];
}

export interface ReleaseVersions {
  mac: {
    version: string;
    tag: string;
    url: string;
    /** 安装包文件本身：官网按钮点了直接下载，不再先跳到 GitHub 的发布页。 */
    download: string;
    mirror?: string;
  };
  android: {
    version: string;
    tag: string;
    url: string;
    download: string;
    mirror?: string;
  };
  windows: { version: string; download: string; mirror?: string };
  hub: {
    version: string;
  };
  summary: string;
}

/** Mac 应用内更新（Sparkle）读的最新版本，由 scripts/publish-mac-update.ts 在安装包上传后写入。 */
export interface AppcastEntry {
  version: string;
  length: number;
  edSignature: string;
}

export function readAppcast(baseRepoRoot: string, versions: ReleaseVersions): AppcastEntry {
  const entry = JSON.parse(readFileSync(join(baseRepoRoot, "site/src/appcast.json"), "utf8")) as Partial<AppcastEntry>;
  if (typeof entry.version !== "string" || !Number.isSafeInteger(entry.length) || (entry.length ?? 0) <= 0
      || typeof entry.edSignature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(entry.edSignature)) {
    throw new Error("site/src/appcast.json 格式不对：需要 version、length 和 Sparkle 的 edSignature");
  }
  // 两处不一致时，已装用户会看到“可以更新了”，点了却被告知已是最新。
  if (entry.version !== versions.mac.version) {
    throw new Error(`site/src/appcast.json 的版本 (${entry.version}) 与 latest.json 的 Mac 版本 (${versions.mac.version}) 不一致`);
  }
  return entry as AppcastEntry;
}

export function renderAppcast(entry: AppcastEntry, versions: ReleaseVersions): string {
  // Mac 0.8.0 changed bundle ID and signing identity. Older copies need the DMG.
  const manualUpgrade = Bun.semver.order(entry.version, "0.8.0") >= 0
    ? `\n      <link>${escapeHtml(versions.mac.url)}</link>
      <sparkle:informationalUpdate>
        <sparkle:belowVersion>0.8.0</sparkle:belowVersion>
      </sparkle:informationalUpdate>`
    : "";
  // Tacit 的 CFBundleVersion 是提交号，应用里用自己的比较器按这里的 sparkle:version（短版本号）比新旧。
  return `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Tacit</title>
    <item>
      <title>Tacit ${escapeHtml(entry.version)}</title>
      <sparkle:version>${escapeHtml(entry.version)}</sparkle:version>
      <sparkle:shortVersionString>${escapeHtml(entry.version)}</sparkle:shortVersionString>
      <sparkle:minimumSystemVersion>14.0</sparkle:minimumSystemVersion>${manualUpgrade}
      <enclosure url="${escapeHtml(versions.mac.download)}" length="${entry.length}" type="application/octet-stream" sparkle:edSignature="${escapeHtml(entry.edSignature)}"/>
    </item>
  </channel>
</rss>
`;
}

export interface BuildResult {
  pages: string[];
  homeSections: number;
  homeIds: number;
  downloadIds: number;
  downloadLinks: number;
  docCount: number;
  checkedLinks: number;
}

export const SITE_ORIGIN = "https://tacit.jinso.top";
export const REPO_BLOB_BASE = "https://github.com/JinSooo/tacit/blob/main";
const RELEASE_TAG_BASE = "https://github.com/JinSooo/tacit/releases/tag";
const RELEASE_DOWNLOAD_BASE = "https://github.com/JinSooo/tacit/releases/download";

export function readReleaseVersions(baseRepoRoot: string): ReleaseVersions {
  return parseReleaseVersions(readFileSync(join(baseRepoRoot, "site/src/latest.json"), "utf8"));
}

function parseReleaseVersions(source: string): ReleaseVersions {
  const latest = JSON.parse(source) as {
    mac?: { version?: string; url?: string; mirrors?: unknown };
    android?: { version?: string; url?: string; apk?: string; sha256?: string; mirrors?: unknown };
    windows?: { version?: string; url?: string; mirrors?: unknown };
  };
  // Source versions change before the assets exist. Only the release feed
  // advances a download. The hub image is published from the same mac-v tag.
  const macVersion = latest.mac?.version;
  const macTag = `mac-v${macVersion}`;
  const macUrl = `${RELEASE_TAG_BASE}/${macTag}`;
  if (!macVersion || !isVersion(macVersion) || latest.mac?.url !== macUrl) {
    throw new Error("site/src/latest.json 的 Mac 版本与发布地址不一致");
  }

  const androidVersion = latest.android?.version;
  if (!latest.android || !androidVersion || !isVersion(androidVersion)) throw new Error("site/src/latest.json 缺少有效的 Android 版本");
  const androidTag = `android-v${androidVersion}`;
  const androidUrl = `${RELEASE_TAG_BASE}/${androidTag}`;
  const androidDownload = `${RELEASE_DOWNLOAD_BASE}/${androidTag}/Tacit-${androidVersion}.apk`;
  if ((latest.android.url !== undefined && latest.android.url !== androidUrl)
      || latest.android.apk !== androidDownload || !/^[a-f0-9]{64}$/i.test(latest.android.sha256 ?? "")) {
    throw new Error("site/src/latest.json 的 Android 版本与下载地址不一致");
  }

  const windowsVersion = latest.windows?.version;
  if (!windowsVersion || !isVersion(windowsVersion)) throw new Error("site/src/latest.json 缺少有效的 Windows 版本");
  if (latest.windows?.url !== undefined && latest.windows.url !== releasePage(windowsVersion)) {
    throw new Error("site/src/latest.json 的 Windows 版本与发布地址不一致");
  }
  const summary = `Mac v${macVersion} · Windows v${windowsVersion} · Android v${androidVersion}`;

  return {
    mac: { version: macVersion, tag: macTag, url: macUrl, download: `${RELEASE_DOWNLOAD_BASE}/${macTag}/Tacit-${macVersion}.dmg`,
      mirror: checkedMirrors("mac", macVersion, latest.mac.mirrors)[0] },
    android: { version: androidVersion, tag: androidTag, url: androidUrl, download: androidDownload,
      mirror: checkedMirrors("android", androidVersion, latest.android.mirrors)[0] },
    windows: { version: windowsVersion, download: installerUrl(windowsVersion), mirror: checkedMirrors("windows", windowsVersion, latest.windows?.mirrors)[0] },
    hub: { version: macVersion },
    summary,
  };
}

export function applyDownloadTokens(html: string, versions: ReleaseVersions, locale: Locale): string {
  const label = locale === "zh" ? "国内下载" : "ModelScope mirror";
  const link = (platform: "Mac" | "Android" | "Windows", url?: string) => {
    if (!url) return "";
    const name = locale === "zh" ? `${label} · ${platform} 版（魔搭）` : `${label} for ${platform} (China)`;
    return `<a class="link" href="${escapeHtml(url)}" aria-label="${name}">${label}</a>`;
  };
  return applyReleaseTokens(html, versions)
    .replace("{{MAC_MIRROR_LINK}}", () => link("Mac", versions.mac.mirror))
    .replace("{{ANDROID_MIRROR_LINK}}", () => link("Android", versions.android.mirror))
    .replace("{{WINDOWS_MIRROR_LINK}}", () => link("Windows", versions.windows.mirror));
}

export function applyReleaseTokens(html: string, versions: ReleaseVersions): string {
  return html
    .replaceAll("{{WINDOWS_DOWNLOAD_URL}}", escapeHtml(versions.windows.download))
    .replaceAll("{{WINDOWS_VERSION}}", escapeHtml(versions.windows.version))
    .replaceAll("{{MAC_VERSION}}", escapeHtml(versions.mac.version))
    .replaceAll("{{MAC_RELEASE_TAG}}", escapeHtml(versions.mac.tag))
    .replaceAll("{{MAC_RELEASE_URL}}", escapeHtml(versions.mac.url))
    .replaceAll("{{MAC_DOWNLOAD_URL}}", escapeHtml(versions.mac.download))
    .replaceAll("{{ANDROID_VERSION}}", escapeHtml(versions.android.version))
    .replaceAll("{{ANDROID_RELEASE_TAG}}", escapeHtml(versions.android.tag))
    .replaceAll("{{ANDROID_RELEASE_URL}}", escapeHtml(versions.android.url))
    .replaceAll("{{ANDROID_DOWNLOAD_URL}}", escapeHtml(versions.android.download))
    .replaceAll("{{HUB_VERSION}}", escapeHtml(versions.hub.version))
    .replaceAll("{{RELEASE_SUMMARY}}", escapeHtml(versions.summary));
}

export const DOC_GROUPS: readonly DocGroupMeta[] = [
  {
    id: "start",
    title: { en: "Getting started", zh: "入门" },
    description: {
      en: "Get started on Mac, Windows or Android, then pair your devices.",
      zh: "在 Mac、Windows 或 Android 上查看第一条记录，或连接已有设备。",
    },
  },
  {
    id: "guides",
    title: { en: "Using Tacit", zh: "使用指南" },
    description: {
      en: "Connect AI tools, read your timeline, and choose what to record.",
      zh: "接上 AI 工具，回看时间线，选择记录哪些内容。",
    },
  },
  {
    id: "reference",
    title: { en: "Settings & reference", zh: "设置与参考" },
    description: { en: "Shortcuts, model settings and privacy.", zh: "快捷键、模型与隐私。" },
  },
  {
    id: "help",
    title: { en: "Troubleshooting", zh: "遇到问题" },
    description: {
      en: "Common questions, and what to check when something goes wrong.",
      zh: "常见疑问，以及出问题时怎么查。",
    },
  },
  {
    id: "advanced",
    title: { en: "Advanced topics", zh: "自建与开发" },
    description: {
      en: "Self-hosting with Docker, app bundles and source plugins.",
      zh: "用 Docker 自建后台，了解安装包结构和数据源插件。",
    },
  },
] as const;

export const DOCS: readonly DocMeta[] = [
  {
    slug: "trial-guide",
    group: "start",
    navTitle: { en: "Get started on Mac", zh: "Mac 快速上手" },
    summary: {
      en: "Install on a Mac, open your first record, then set up what you need next.",
      zh: "在 Mac 上安装并打开第一条记录，再按需设置。",
    },
  },
  {
    slug: "windows",
    group: "start",
    navTitle: { en: "Get started on Windows", zh: "Windows 快速上手" },
    summary: {
      en: "Install on Windows 10 (1809+) or Windows 11 (x64), choose sources, record WeChat, connect AI tools, and update.",
      zh: "在 x64 版 Windows 10（1809 起）或 Windows 11上安装、选择来源、记录微信、接入 AI 工具和更新。",
    },
  },
  {
    slug: "android-and-sync",
    group: "start",
    navTitle: { en: "Android & sync", zh: "Android 与多设备同步" },
    summary: {
      en: "Record and transcribe on the phone alone, or pair it with a Mac over Wi-Fi, Tailscale, or an encrypted mailbox.",
      zh: "手机单独录音转写，或与 Mac 配对，经局域网、Tailscale 或加密信箱同步。",
    },
  },
  {
    slug: "timeline-and-projects",
    group: "guides",
    navTitle: { en: "Timeline & projects", zh: "时间线与项目" },
    summary: {
      en: "Read each day and its original words, search for a line you remember, and follow projects.",
      zh: "按天回看活动和原话，搜一句记得的话，在项目页看进展和没定的事。",
    },
  },
  {
    slug: "sources-and-recording",
    group: "guides",
    navTitle: { en: "Sources & recording", zh: "数据源与录音" },
    summary: {
      en: "Check which AI sessions and chats Tacit can capture, when audio is transcribed and what screen capture saves.",
      zh: "了解支持的 AI 会话和聊天来源、什么时候会转写录音，以及屏幕记录保存哪些内容。",
    },
  },
  {
    slug: "importing-media",
    group: "guides",
    navTitle: { en: "Import media", zh: "导入图片、音频和视频" },
    summary: {
      en: "Save files with the app, CLI or MCP and return to a moment in the original.",
      zh: "用应用、命令或 MCP 保存指定文件，从识别文字回到原件里的对应位置。",
    },
  },
  {
    slug: "ai-tools-and-models",
    group: "reference",
    navTitle: { en: "AI tools & models", zh: "AI 工具与模型" },
    summary: {
      en: "Let AI tools look up your records over MCP, and choose the model that sorts your day.",
      zh: "让 AI 工具通过 MCP 查你的记录，选择整理每天用的模型。",
    },
  },
  {
    slug: "privacy-and-data",
    group: "reference",
    navTitle: { en: "Privacy & data", zh: "隐私与数据安全" },
    summary: {
      en: "What stays on your devices and what can leave, encryption, backups, private records, and deletion.",
      zh: "哪些留在设备上、哪些会发出去，加密、备份、私密记录和删除。",
    },
  },
  {
    slug: "faq",
    group: "help",
    navTitle: { en: "FAQ", zh: "常见问题" },
    summary: {
      en: "Cost, recording privacy, connecting AI tools, supported platforms, and more.",
      zh: "费用、录音隐私、接入 AI 工具、支持的平台等常见疑问。",
    },
  },
  {
    slug: "troubleshooting",
    group: "help",
    navTitle: { en: "Troubleshooting", zh: "出错了怎么办" },
    summary: {
      en: "What to check when Tacit won’t open, stops recording, doesn’t update summaries, or leaves a recording untranscribed.",
      zh: "打不开、没在记、整理没更新、录音没转写时怎么查，以及怎么导出诊断信息。",
    },
  },
  {
    slug: "changelog",
    group: "help",
    navTitle: { en: "Updates & changelog", zh: "升级与更新日志" },
    summary: {
      en: "What changed in each release of Tacit for Mac, Windows and Android.",
      zh: "Mac、Windows 和 Android 各版的更新内容及升级方法。",
    },
  },
  {
    slug: "server-deployment",
    group: "advanced",
    navTitle: { en: "Server deployment", zh: "服务端部署" },
    summary: {
      en: "Generate a Docker Compose file or a command to start Tacit, pair a computer and back up your server.",
      zh: "生成部署命令或 Docker Compose 文件，连接第一台电脑，备份密钥和记录。",
    },
  },
  {
    slug: "installation",
    group: "advanced",
    navTitle: { en: "Build & release", zh: "源码安装与发布" },
    summary: {
      en: "Inside the Mac app bundle, signing, automatic updates, uninstalling, and release builds.",
      zh: "安装包结构、自签名与首次放行、更新机制、卸载方式与发版构建流程。",
    },
  },
  {
    slug: "plugins",
    group: "advanced",
    navTitle: { en: "Source plugins", zh: "数据源插件说明" },
    summary: {
      en: "Manifest format, runtime contract, permissions preview, and packaging for custom sources.",
      zh: "扩展数据源的清单格式、运行协议、权限预览与更新卸载规格说明。",
    },
  },
] as const;

const DOC_SLUG_SET = new Set<string>(DOCS.map((doc) => doc.slug));

const root = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(root, "..");
const src = join(root, "src");
const dist = join(root, "dist");

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// 使用 Map 避免原型链属性命中（如 &constructor;），并保持 HTML5 命名实体大小写精确匹配。
const NAMED_HTML_ENTITIES = new Map<string, string>([
  ["amp", "&"],
  ["AMP", "&"],
  ["lt", "<"],
  ["LT", "<"],
  ["gt", ">"],
  ["GT", ">"],
  ["quot", '"'],
  ["QUOT", '"'],
  ["apos", "'"],
  ["nbsp", "\u00a0"],
  ["euro", "\u20ac"],
  ["pound", "\u00a3"],
  ["yen", "\u00a5"],
  ["cent", "\u00a2"],
  ["copy", "\u00a9"],
  ["COPY", "\u00a9"],
  ["reg", "\u00ae"],
  ["REG", "\u00ae"],
  ["trade", "\u2122"],
  ["mdash", "\u2014"],
  ["ndash", "\u2013"],
  ["hellip", "\u2026"],
  ["lsquo", "\u2018"],
  ["rsquo", "\u2019"],
  ["ldquo", "\u201c"],
  ["rdquo", "\u201d"],
  ["laquo", "\u00ab"],
  ["raquo", "\u00bb"],
  ["bull", "\u2022"],
  ["middot", "\u00b7"],
  ["times", "\u00d7"],
  ["divide", "\u00f7"],
  ["plusmn", "\u00b1"],
  ["deg", "\u00b0"],
  ["sect", "\u00a7"],
  ["para", "\u00b6"],
  ["aacute", "\u00e1"],
  ["agrave", "\u00e0"],
  ["acirc", "\u00e2"],
  ["auml", "\u00e4"],
  ["atilde", "\u00e3"],
  ["aring", "\u00e5"],
  ["ccedil", "\u00e7"],
  ["eacute", "\u00e9"],
  ["egrave", "\u00e8"],
  ["ecirc", "\u00ea"],
  ["euml", "\u00eb"],
  ["iacute", "\u00ed"],
  ["igrave", "\u00ec"],
  ["icirc", "\u00ee"],
  ["iuml", "\u00ef"],
  ["ntilde", "\u00f1"],
  ["oacute", "\u00f3"],
  ["ograve", "\u00f2"],
  ["ocirc", "\u00f4"],
  ["ouml", "\u00f6"],
  ["otilde", "\u00f5"],
  ["uacute", "\u00fa"],
  ["ugrave", "\u00f9"],
  ["ucirc", "\u00fb"],
  ["uuml", "\u00fc"],
  ["yacute", "\u00fd"],
  ["yuml", "\u00ff"],
  ["Eacute", "\u00c9"],
  ["Aacute", "\u00c1"],
  ["Ntilde", "\u00d1"],
  ["Ouml", "\u00d6"],
  ["Uuml", "\u00dc"],
]);

// WHATWG HTML5 数字字符引用 C1 控制区映射表（0x80–0x9F）
const HTML5_C1_MAP = new Map<number, number>([
  [0x80, 0x20ac], [0x82, 0x201a], [0x83, 0x0192], [0x84, 0x201e], [0x85, 0x2026],
  [0x86, 0x2020], [0x87, 0x2021], [0x88, 0x02c6], [0x89, 0x2030], [0x8a, 0x0160],
  [0x8b, 0x2039], [0x8c, 0x0152], [0x8e, 0x017d], [0x91, 0x2018], [0x92, 0x2019],
  [0x93, 0x201c], [0x94, 0x201d], [0x95, 0x2022], [0x96, 0x2013], [0x97, 0x2014],
  [0x98, 0x02dc], [0x99, 0x2122], [0x9a, 0x0161], [0x9b, 0x203a], [0x9c, 0x0153],
  [0x9e, 0x017e], [0x9f, 0x0178],
]);

function decodeNumericEntity(codePoint: number): string {
  if (!Number.isSafeInteger(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return "\ufffd";
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return "\ufffd";
  const mapped = HTML5_C1_MAP.get(codePoint);
  return String.fromCodePoint(mapped ?? codePoint);
}

/** 单遍解码 HTML 实体，避免 `&amp;lt;` 二次解码、原型属性污染与越界数字实体抛错。 */
export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z][a-z0-9]+));/gi, (match, dec?: string, hex?: string, named?: string) => {
    if (dec !== undefined) return decodeNumericEntity(Number.parseInt(dec, 10));
    if (hex !== undefined) return decodeNumericEntity(Number.parseInt(hex, 16));
    if (named !== undefined) {
      const resolved = NAMED_HTML_ENTITIES.get(named);
      if (resolved !== undefined) return resolved;
    }
    return match;
  });
}

function expand(file: string, seen: string[] = []): string {
  if (seen.includes(file)) throw new Error(`循环引用：${[...seen, file].join(" → ")}`);
  const text = readFileSync(file, "utf8");
  return text.replace(/<!--\s*include:\s*([^\s]+)\s*-->/g, (_, rel: string) =>
    expand(resolve(dirname(file), rel), [...seen, file]),
  );
}

// The header and footer use the same relative routes on the static site and in local builds.
function siteFrame(html: string, locale: Locale, route: string): string {
  const zh = locale === "zh";
  const alt = zh ? "en" : "zh";
  const root = "../".repeat(route.split("/").length - 1);
  const home = root || "#top";
  const docs = root + "docs/";
  const download = root + "download/";
  const brand = `<a class="brand" href="${home}" aria-label="${zh ? "Tacit 首页" : "Tacit home"}"><img class="brand-mark" src="assets/signal.svg" width="34" height="34" alt="">Tacit</a>`;
  const guide = zh ? "使用指南" : "Guides";
  const get = zh ? "下载" : "Download";
  const theme = zh ? "切换深浅色外观" : "Switch color theme";
  const header = `<a class="skip" href="#top">${zh ? "跳到正文" : "Skip to content"}</a>
  <header class="nav" id="nav">
    <div class="wrap nav-inner">
      ${brand}
      <nav class="nav-actions" aria-label="${zh ? "网站导航" : "Main navigation"}">
        <a href="${docs}"${route === "docs/" ? ' aria-current="page"' : ""}>${guide}</a>
        <a class="nav-download" href="${download}"${route === "download/" ? ' aria-current="page"' : ""}>${get}</a>
        <a class="nav-github" href="https://github.com/JinSooo/tacit" aria-label="GitHub">
          <svg aria-hidden="true"><use href="assets/sources.svg#github"/></svg>
          <span>GitHub</span><svg class="outbound" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 19 19 5M6 5h13v13"/></svg>
        </a>
        <a class="nav-lang" href="${root}../${alt}/${route}" hreflang="${zh ? "en" : "zh-CN"}" lang="${zh ? "en" : "zh-CN"}" data-lang-switch="${alt}" aria-label="${zh ? "EN · Switch to English" : "切换到中文"}">${zh ? "EN" : "中文"}</a>
        <button class="theme-toggle" type="button" id="theme-toggle" aria-label="${theme}" title="${theme}"
          data-light-label="${zh ? "切换到浅色外观" : "Switch to light theme"}" data-dark-label="${zh ? "切换到深色外观" : "Switch to dark theme"}" hidden>
          <svg class="icon-sun" aria-hidden="true"><use href="assets/sources.svg#sun"/></svg>
          <svg class="icon-moon" aria-hidden="true"><use href="assets/sources.svg#moon"/></svg>
        </button>
      </nav>
    </div>
  </header>`;
  const footer = `<footer class="footer">
    <div class="wrap footer-inner">
      ${brand}
      <nav class="footer-links" aria-label="${zh ? "页脚链接" : "Footer links"}">
        <a href="${download}">${get}</a>
        <a href="${docs}">${guide}</a>
        <a href="${docs}changelog/">${zh ? "更新日志" : "Changelog"}</a>
        <a href="${docs}privacy-and-data/">${zh ? "隐私" : "Privacy"}</a>
        <a href="${root}llms.txt">llms.txt</a>
        <a href="https://github.com/JinSooo/tacit">GitHub</a>
        <a href="https://github.com/JinSooo/tacit/blob/main/LICENSE">${zh ? "许可证" : "License"}</a>
      </nav>
    </div>
  </footer>`;
  return html.replace("<!-- site-header -->", header).replace("<!-- site-footer -->", footer);
}

// 内联公共样式、脚本和来源符号，资源路径按页面深度前缀调整。
// 来源符号的 id 加 src- 前缀，避免和页面区块 id（如 #ai）重名。
// 脚本改成普通脚本并各自包一层块作用域，避免各脚本顶层变量重名。
function inline(html: string, assetPrefix: string): string {
  const read = (rel: string) => readFileSync(join(src, rel), "utf8");
  const sprite = read("assets/sources.svg")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace("<svg ", '<svg aria-hidden="true" width="0" height="0" style="position:absolute" ')
    .replace(/<symbol id="/g, '<symbol id="src-');
  return html
    .replace(/<link rel="stylesheet" href="([^"]+)">/g, (_, rel: string) => {
      const css = read(rel).replaceAll('url("assets/', `url("${assetPrefix}assets/`);
      return `<style>\n${css}</style>`;
    })
    .replace(/<script type="module" src="([^"]+)"><\/script>/g, (_, rel: string) => `<script>{\n${read(rel)}}</script>`)
    .replaceAll("assets/sources.svg#", "#src-")
    .replace(/\b(href|src|srcset|poster)="assets\//g, `$1="${assetPrefix}assets/`)
    .replace(/<body([^>]*)>/, (m) => `${m}\n${sprite}`);
}

/**
 * 兼容新旧两种 docs/ 目录布局：
 * - 旧布局（中文在 docs/<slug>.md，英文在 docs/en/<slug>.md）
 * - 新布局（英文在 docs/<slug>.md，中文在 docs/zh/<slug>.md）
 */
export function resolveDocSource(baseRepoRoot: string, locale: Locale, slug: DocSlug): string {
  const enSub = `docs/en/${slug}.md`;
  const zhSub = `docs/zh/${slug}.md`;
  const rootDoc = `docs/${slug}.md`;

  if (locale === "en") {
    if (existsSync(join(baseRepoRoot, enSub))) return enSub;
    if (existsSync(join(baseRepoRoot, zhSub)) && existsSync(join(baseRepoRoot, rootDoc))) return rootDoc;
    throw new Error(`找不到英文文档源：${enSub}（且未检测到英文优先布局 ${zhSub} + ${rootDoc}）`);
  }

  if (existsSync(join(baseRepoRoot, zhSub))) return zhSub;
  if (existsSync(join(baseRepoRoot, rootDoc))) return rootDoc;
  throw new Error(`找不到中文文档源：${zhSub} 或 ${rootDoc}`);
}

/**
 * 清洗文档顶部的 `<!-- source: ... -->` 注释以及 GitHub 专用的语言切换首行。
 */
export function stripDocPreamble(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let index = 0;

  while (index < lines.length) {
    const trimmed = lines[index]!.trim();
    if (!trimmed) {
      index += 1;
      continue;
    }
    if (/^<!--\s*source:[\s\S]*?-->$/.test(trimmed)) {
      index += 1;
      continue;
    }
    // 匹配 GitHub 顶部语言切换行，例如：
    // [English](en/trial-guide.md)
    // English | [简体中文](../trial-guide.md)
    // [简体中文](zh/trial-guide.md) | English
    const strippedSegments = trimmed
      .split("|")
      .map((part) => part.trim())
      .filter(Boolean);
    const isLangLine =
      strippedSegments.length > 0 &&
      strippedSegments.every((seg) =>
        /^(?:English|简体中文|中文|\[(?:English|简体中文|中文)\]\([^)]+\))$/.test(seg),
      );
    if (isLangLine) {
      index += 1;
      continue;
    }
    break;
  }

  return lines.slice(index).join("\n");
}

/**
 * GitHub 风格标题锚点：保留 Unicode 字母数字、空格转连字符、去除标点。
 */
export function slugifyHeading(rawText: string): string {
  const plain = decodeHtmlEntities(rawText.replace(/<[^>]+>/g, ""))
    .trim()
    .toLowerCase();
  return plain
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

// GitHub 会保留 & 两侧的空格，官网会合并。因此仓库链接不能沿用官网标题的锚点。
function repositoryHeadingIds(markdown: string): Set<string> {
  const html = Bun.markdown.html(markdown, { tables: true });
  const ids = new Set<string>();
  const anchors = new Set<string>();
  let title = "";
  new HTMLRewriter()
    .on("h1, h2, h3, h4, h5, h6", {
      element(tag) {
        title = "";
        tag.onEndTag(() => {
          const base = decodeHtmlEntities(title).trim().toLowerCase()
            .replace(/[^\p{L}\p{N}\p{M}\p{Pc} -]/gu, "").replaceAll(" ", "-");
          let id = base;
          for (let suffix = 1; ids.has(id); suffix++) id = `${base}-${suffix}`;
          ids.add(id);
        });
      },
      text(chunk) { title += chunk.text; },
    })
    .on("[id]", { element(tag) { anchors.add(decodeHtmlEntities(tag.getAttribute("id")!)); } })
    .on("a[name]", { element(tag) { anchors.add(decodeHtmlEntities(tag.getAttribute("name")!)); } })
    .transform(html);
  for (const anchor of anchors) ids.add(anchor);
  return ids;
}

/** 每轮构建独立索引，预览时重建也能及时发现刚改名的标题。 */
export function repositorySectionChecker(base: string) {
  const root = realpathSync(base) + sep;
  const index = new Map<string, Set<string>>();
  return (path: string, fragment: string): boolean => {
    if (!existsSync(path)) return false;
    const file = realpathSync(path);
    if (!file.startsWith(root) || !file.endsWith(".md")) return false;
    let ids = index.get(file);
    if (!ids) {
      ids = repositoryHeadingIds(readFileSync(file, "utf8"));
      index.set(file, ids);
    }
    return ids.has(fragment);
  };
}

/**
 * 重写文档内链接：
 * - 同批用户文档的相对 .md 链接 -> 站内文档路由（如 ../troubleshooting/）
 * - 仓库内其他相对路径 -> GitHub blob/main 链接
 * - 外部 URL 与页内 #anchor 保持原样
 */
export function rewriteDocHref(href: string, sourceRepoRelPath: string, docSlugs: ReadonlySet<string> = DOC_SLUG_SET): string {
  if (!href || /^(?:https?:|mailto:|tel:|#)/i.test(href)) return href;

  const hashIndex = href.indexOf("#");
  const rawPath = hashIndex >= 0 ? href.slice(0, hashIndex) : href;
  const hash = hashIndex >= 0 ? href.slice(hashIndex) : "";
  if (!rawPath) return href;

  const baseDir = posix.dirname(sourceRepoRelPath.replaceAll("\\", "/"));
  const resolved = posix.normalize(posix.join(baseDir, rawPath)).replace(/^\.\//, "");

  const docMatch = /^docs\/(?:(?:en|zh)\/)?([a-z0-9-]+)\.md$/i.exec(resolved);
  if (docMatch && docSlugs.has(docMatch[1]!)) {
    // GitHub keeps a hyphen for each space around a removed symbol such as "&".
    // Our heading IDs collapse those runs. Keep repository links unchanged.
    return `../${docMatch[1]!}/${hash.replace(/-{2,}/g, "-")}`;
  }

  return `${REPO_BLOB_BASE}/${resolved}${hash}`;
}

// Repository Markdown can link site assets by their source path. Published guides use the same bundled file.
function publishedDocImage(src: string, sourceRepoRelPath: string): string | undefined {
  if (!src || /^(?:[a-z][a-z0-9+.-]*:|[/#])/i.test(src)) return;
  const resolved = posix.normalize(posix.join(posix.dirname(sourceRepoRelPath), src));
  if (resolved.startsWith("site/src/assets/")) return resolved.slice("site/src/".length);
}

const ALERT_LABELS: Record<Locale, Record<string, string>> = {
  en: {
    note: "Note",
    tip: "Tip",
    important: "Important",
    warning: "Warning",
    caution: "Caution",
  },
  zh: {
    note: "说明",
    tip: "提示",
    important: "重要",
    warning: "注意",
    caution: "警示",
  },
};

export function transformAlerts(html: string, locale: Locale): string {
  return html.replace(/<blockquote>\s*<p>\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:<br\s*\/?>|\s*\n|\s*<\/p>\s*)([\s\S]*?)<\/blockquote>/gi, (_, rawKind: string, rest: string) => {
    const kind = rawKind.toLowerCase();
    const label = ALERT_LABELS[locale][kind] ?? rawKind;
    const trimmed = rest.trim();
    const body = trimmed.startsWith("<p>") || trimmed.startsWith("<ul>") || trimmed.startsWith("<ol>")
      ? trimmed
      : `<p>${trimmed}`;
    return `<div class="doc-alert doc-alert-${kind}" role="note"><p class="doc-alert-title">${label}</p><div class="doc-alert-body">${body}</div></div>`;
  });
}

const DROP_DOC_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "noscript",
  "template",
  "svg",
  "math",
  "form",
  "button",
  "textarea",
  "select",
  "option",
  "link",
  "meta",
  "base",
  "title",
  "head",
  "html",
  "body",
]);

const ALLOWED_DOC_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "br",
  "hr",
  "blockquote",
  "pre",
  "code",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "strong",
  "b",
  "em",
  "i",
  "del",
  "s",
  "sub",
  "sup",
  "a",
  "img",
  "kbd",
  "input",
]);

const ALLOWED_DOC_ATTRS: Record<string, ReadonlySet<string>> = {
  a: new Set(["href", "title"]),
  img: new Set(["src", "alt", "title", "width", "height"]),
  code: new Set(["class"]),
  th: new Set(["align", "colspan", "rowspan"]),
  td: new Set(["align", "colspan", "rowspan"]),
  ol: new Set(["start"]),
  li: new Set(["class"]),
  input: new Set(["type", "disabled", "checked"]),
};

export function isSafeDocUrl(rawUrl: string, kind: "href" | "src"): boolean {
  const decoded = decodeHtmlEntities(rawUrl).replace(/[\u0000-\u001f\u007f]+/g, "").trim();
  if (!decoded) return false;
  if (decoded.startsWith("//")) return false;
  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(decoded);
  if (!schemeMatch) return true;
  const scheme = schemeMatch[1]!.toLowerCase();
  if (kind === "href") return scheme === "http" || scheme === "https" || scheme === "mailto" || scheme === "tel";
  return scheme === "http" || scheme === "https";
}

function encodeAttrValueForRewriter(value: string): string {
  // HTMLRewriter.setAttribute 会转义双引号，但不会把 & 转为 &amp;，先处理 &/< />，避免实体缺失或二次转义。
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * 清洗 Markdown 渲染出的原始 HTML：仅放行文档正文需要的安全标签、属性与 URL 协议。
 */
export function sanitizeDocHtml(rawHtml: string): string {
  return new HTMLRewriter()
    .on("*", {
      element(element) {
        const tag = element.tagName.toLowerCase();
        if (DROP_DOC_TAGS.has(tag)) {
          element.remove();
          return;
        }
        if (!ALLOWED_DOC_TAGS.has(tag)) {
          element.removeAndKeepContent();
          return;
        }
        if (tag === "input") {
          const type = decodeHtmlEntities(element.getAttribute("type") ?? "").trim().toLowerCase();
          if (type !== "checkbox") {
            element.remove();
            return;
          }
        }

        const allowed = ALLOWED_DOC_ATTRS[tag];
        for (const [rawName, rawValue] of [...element.attributes]) {
          const name = rawName.toLowerCase();
          if (name.startsWith("on") || !allowed?.has(name)) {
            element.removeAttribute(rawName);
            continue;
          }
          if (tag === "code" && name === "class") {
            const cls = decodeHtmlEntities(rawValue).trim();
            if (!/^language-[a-z0-9_+-]+$/i.test(cls)) element.removeAttribute(rawName);
            continue;
          }
          if (tag === "li" && name === "class") {
            const cls = decodeHtmlEntities(rawValue).trim();
            if (cls !== "task-list-item") element.removeAttribute(rawName);
            continue;
          }
          if (name === "href" && !isSafeDocUrl(rawValue, "href")) {
            element.removeAttribute(rawName);
            continue;
          }
          if (name === "src" && !isSafeDocUrl(rawValue, "src")) {
            element.removeAttribute(rawName);
            continue;
          }
        }
        if (tag === "input") {
          element.setAttribute("disabled", "");
        }
      },
    })
    .transform(rawHtml);
}

export function renderDocMarkdown(markdown: string, sourceRepoRelPath: string, locale: Locale): RenderedDoc {
  const cleaned = stripDocPreamble(markdown);

  // 提取第一行 H1 作为文档主标题，避免正文与页头重复
  let title = "";
  const bodyMarkdown = cleaned.replace(/^#\s+(.+?)\s*(?:\n+|$)/, (_, heading: string) => {
    title = heading.trim();
    return "";
  });

  let html = sanitizeDocHtml(
    Bun.markdown.html(bodyMarkdown, {
      tables: true,
      strikethrough: true,
      tasklists: true,
      autolinks: true,
    }),
  );

  // 先把 <pre>...</pre> 抽成占位符，避免后续正则误改代码示例里的内容
  const codeBlocks: string[] = [];
  const copyLabel = locale === "zh" ? "复制" : "Copy";
  const copiedLabel = locale === "zh" ? "已复制" : "Copied";
  const copiedStatus = locale === "zh" ? "已复制代码块" : "Code copied.";
  const copyFailed = locale === "zh" ? "无法自动复制，请选中代码手动复制。" : "Select the code and copy it manually.";
  const copyAria = locale === "zh" ? "复制代码" : "Copy code";

  html = html.replace(/<pre><code(?: class="language-([^"]+)")?>([\s\S]*?)<\/code><\/pre>/g, (match, lang: string | undefined) => {
    const idx = codeBlocks.length;
    const langTag = lang ? `<span class="doc-code-lang">${escapeHtml(lang)}</span>` : `<span class="doc-code-lang">${locale === "zh" ? "文本" : "text"}</span>`;
    const wrapped = [
      `<div class="doc-code-block">`,
      `<div class="doc-code-bar">${langTag}<button class="code-copy" type="button" data-copy-code aria-label="${copyAria}" data-copied="${copiedStatus}" data-copied-button="${copiedLabel}" data-copy-failed="${copyFailed}" hidden>${copyLabel}</button></div>`,
      match,
      `<span class="visually-hidden" role="status" data-copy-status></span>`,
      `</div>`,
    ].join("");
    codeBlocks.push(wrapped);
    return `<!--CODE_BLOCK_${idx}-->`;
  });

  // GitHub 风格 Alert
  html = transformAlerts(html, locale);

  // 标题锚点与右侧目录提取（避开页面固定布局 id）
  const usedSlugs = new Map<string, number>([
    ["nav", 1],
    ["theme-toggle", 1],
    ["top", 1],
    ["doc-page-title", 1],
    ["doc-search-input", 1],
    ["doc-search-results", 1],
    ["docs-index-heading", 1],
  ]);
  const toc: TocItem[] = [];
  const anchorAria = locale === "zh" ? "此节链接" : "Link to this section";

  html = html.replace(/<h([234])(?:\s+[^>]*)?>([\s\S]*?)<\/h\1>/g, (_, levelStr: string, inner: string) => {
    const level = Number(levelStr) as TocItem["level"];
    const plainText = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    const baseSlug = slugifyHeading(inner) || `section-${toc.length + 1}`;
    const count = usedSlugs.get(baseSlug) ?? 0;
    usedSlugs.set(baseSlug, count + 1);
    const id = count === 0 ? baseSlug : `${baseSlug}-${count}`;

    toc.push({ level, id, text: plainText });
    return `<h${level} id="${escapeHtml(id)}">${inner}<a class="doc-heading-anchor" href="#${escapeHtml(id)}" aria-label="${anchorAria}">#</a></h${level}>`;
  });

  // 使用 HTMLRewriter 解析属性并先解码实体，避免 &amp; 二次转义，同时只放行安全链接
  html = new HTMLRewriter()
    .on("img[src]", {
      element(element) {
        const src = element.getAttribute("src");
        const published = src && publishedDocImage(decodeHtmlEntities(src), sourceRepoRelPath);
        if (!published) return;
        element.setAttribute("src", encodeAttrValueForRewriter(`../../../${published}`));
        element.setAttribute("loading", "lazy");
        const dark = published.replace(/-light\.png$/, "-dark.png");
        if (dark !== published && existsSync(join(root, "src", dark))) {
          element.before(`<picture><source media="not all" data-dark-screenshot srcset="../../../${escapeHtml(dark)}">`, { html: true });
          element.after("</picture>", { html: true });
        }
      },
    })
    .on("a[href]", {
      element(element) {
        const rawHref = element.getAttribute("href");
        if (!rawHref) return;
        const decoded = decodeHtmlEntities(rawHref);
        if (!isSafeDocUrl(decoded, "href")) {
          element.removeAttribute("href");
          return;
        }
        const rewritten = rewriteDocHref(decoded, sourceRepoRelPath);
        element.setAttribute("href", encodeAttrValueForRewriter(rewritten));
      },
    })
    .transform(html);

  // 表格响应式包裹
  html = html.replace(/<table>([\s\S]*?)<\/table>/g, (_, body: string) => {
    // 让手机优先在路径分隔符处换行，复制时不混入空格或换行。
    const cells = body.replace(/<code>([^<]*)<\/code>/g, (_, text: string) =>
      "<code>" + text.replaceAll("/", "/<wbr>") + "</code>");
    return '<div class="doc-table-wrap"><table>' + cells + "</table></div>";
  });

  // 还原代码块
  html = html.replace(/<!--CODE_BLOCK_(\d+)-->/g, (_, idx: string) => codeBlocks[Number(idx)] ?? "");

  return { title: title || "Tacit", html, toc };
}

function stripHtmlToPlainText(html: string): string {
  const withoutChrome = html
    .replace(/<div class="doc-code-bar">[\s\S]*?<\/div>/g, " ")
    .replace(/<span class="visually-hidden"[^>]*>[\s\S]*?<\/span>/g, " ")
    .replace(/<a class="doc-heading-anchor"[^>]*>[\s\S]*?<\/a>/g, " ")
    .replace(/<[^>]+>/g, " ");
  return decodeHtmlEntities(withoutChrome).replace(/\s+/g, " ").trim();
}

export function extractSearchEntries(rendered: RenderedDoc, meta: DocMeta, locale: Locale): SearchIndexEntry[] {
  const group = DOC_GROUPS.find((g) => g.id === meta.group)!;
  const groupTitle = group.title[locale];
  const docTitle = meta.navTitle[locale];
  const entries: SearchIndexEntry[] = [];

  const headingRe = /<h([234])\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/h\1>/g;
  const matches = [...rendered.html.matchAll(headingRe)];

  const introHtml = matches.length > 0 ? rendered.html.slice(0, matches[0]!.index) : rendered.html;
  const introText = stripHtmlToPlainText(introHtml);
  const summaryText = meta.summary[locale];
  const combinedIntro = introText
    ? (introText.includes(summaryText) ? introText : `${summaryText} ${introText}`).slice(0, 600)
    : summaryText;

  entries.push({
    slug: meta.slug,
    docTitle,
    groupTitle,
    heading: rendered.title,
    anchor: "",
    text: combinedIntro,
  });

  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i]!;
    const id = decodeHtmlEntities(match[2]!);
    const headingText = stripHtmlToPlainText(match[3]!);
    const bodyStart = (match.index ?? 0) + match[0].length;
    const bodyEnd = i + 1 < matches.length ? (matches[i + 1]!.index ?? rendered.html.length) : rendered.html.length;
    const bodyText = stripHtmlToPlainText(rendered.html.slice(bodyStart, bodyEnd)).slice(0, 800);

    if (!headingText && !bodyText) continue;
    entries.push({
      slug: meta.slug,
      docTitle,
      groupTitle,
      heading: headingText || docTitle,
      anchor: id,
      text: bodyText,
    });
  }

  return entries;
}

function rewriteMarkdownLinksInLine(line: string, sourceRepoRelPath: string, locale: Locale): string {
  return line.replace(
    /(`+)[\s\S]*?\1|(!?\[(?:`[^`]*`|[^\]])*\]\()([^)\s]+)([^)]*\))/g,
    (
      full,
      codeTicks: string | undefined,
      prefix: string | undefined,
      rawHref: string | undefined,
      suffix: string | undefined,
    ) => {
      if (codeTicks || !prefix || !rawHref || suffix === undefined) return full;
      const trimmed = rawHref.startsWith("<") && rawHref.endsWith(">") ? rawHref.slice(1, -1) : rawHref;
      if (prefix.startsWith("!")) {
        const published = publishedDocImage(trimmed, sourceRepoRelPath);
        return published ? `${prefix}${SITE_ORIGIN}/${published}${suffix}` : full;
      }
      if (!trimmed || /^(?:https?:|mailto:|tel:|#)/i.test(trimmed)) return full;
      const rewritten = rewriteDocHref(trimmed, sourceRepoRelPath);
      const docRelMatch = /^\.\.\/([a-z0-9-]+)\/(#.*)?$/i.exec(rewritten);
      const absoluteHref = docRelMatch
        ? `${SITE_ORIGIN}/${locale}/docs/${docRelMatch[1]!}.md${docRelMatch[2] ?? ""}`
        : rewritten;
      return `${prefix}${absoluteHref}${suffix}`;
    },
  );
}

/**
 * 为 LLM 和纯 Markdown 端点清洗文档：移除 GitHub 头部注释与语言切换行，并将代码块外的相对链接重写为绝对 URL。
 */
export function prepareDocMarkdownForLlm(markdown: string, sourceRepoRelPath: string, locale: Locale): string {
  const cleaned = stripDocPreamble(markdown).trimEnd();
  const lines = cleaned.split("\n");
  const out: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (fenceChar) {
      out.push(line);
      const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === fenceChar && closeMatch[1]!.length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
      continue;
    }

    const openMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (openMatch) {
      fenceChar = openMatch[1]![0]!;
      fenceLen = openMatch[1]!.length;
      out.push(line);
      continue;
    }

    out.push(rewriteMarkdownLinksInLine(line, sourceRepoRelPath, locale));
  }

  return `${out.join("\n")}\n`;
}

export function renderLlmsTxt(locale: Locale, versions: ReleaseVersions): string {
  const isZh = locale === "zh";
  const lines: string[] = isZh
    ? [
        "# Tacit",
        "",
        "> Tacit 把聊天、录音转写和 AI 对话放在同一条时间线上。无需配置整理模型，就能搜索和核对原话。接入的 Agent 可以通过 MCP 按需查询，读不到私密记录的内容。",
        "",
        `支持平台：Apple 芯片 Mac（macOS 14 及以上）、x64 版 Windows 10（1809 起）或 Windows 11、arm64 Android（Android 9 及以上），以及 Docker 独立部署后台服务（linux/amd64、linux/arm64）。Intel Mac 暂不支持，iPhone 版仍在开发，尚未提供正式下载。`,
        `当前版本：Mac v${versions.mac.version}、Windows v${versions.windows.version}、Android v${versions.android.version}、Docker 后台服务 v${versions.hub.version}。免费开源，采用 AGPL-3.0 许可证，不收集遥测。`,
        "MCP 工具：`project`、`now`、`search`、`timeline`、`get`、`history_append`。",
        `完整单文件中文文档：${SITE_ORIGIN}/zh/llms-full.txt · 英文版索引：${SITE_ORIGIN}/llms.txt`,
      ]
    : [
        "# Tacit",
        "",
        "> Tacit brings chats, transcripts and AI conversations together on one timeline. You can search and check the original words without a summary model. Connected agents can look up records over MCP but cannot read private content.",
        "",
        "Platforms: Apple silicon Mac (macOS 14+), Windows 10 (1809+) or Windows 11 (x64), Android arm64 (Android 9+), and a self-hosted Docker background service (linux/amd64, linux/arm64). Intel Macs are unsupported; The iPhone app is in development and has no public release yet.",
        `Current releases: Mac v${versions.mac.version}, Windows v${versions.windows.version}, Android v${versions.android.version}, Docker service v${versions.hub.version}. Free and open source under the AGPL-3.0 license, with no telemetry.`,
        "MCP tools: `project`, `now`, `search`, `timeline`, `get`, `history_append`.",
        `Full single-file documentation: ${SITE_ORIGIN}/llms-full.txt · Chinese index: ${SITE_ORIGIN}/zh/llms.txt`,
      ];

  for (const group of DOC_GROUPS) {
    lines.push("", `## ${group.title[locale]}`, "");
    for (const doc of DOCS.filter((item) => item.group === group.id)) {
      lines.push(`- [${doc.navTitle[locale]}](${SITE_ORIGIN}/${locale}/docs/${doc.slug}.md): ${doc.summary[locale]}`);
    }
  }

  lines.push("", "## Optional", "");
  if (isZh) {
    lines.push(
      `- [完整中文文档（单文件）](${SITE_ORIGIN}/zh/llms-full.txt): 将全部 ${DOCS.length} 篇中文指南合并为单个 Markdown 文件，适合一次拉取完整上下文。`,
      `- [英文 llms.txt](${SITE_ORIGIN}/llms.txt): 英文主文档索引。`,
      `- [完整英文文档（单文件）](${SITE_ORIGIN}/llms-full.txt): 全部 ${DOCS.length} 篇英文指南合并版。`,
      `- [中文官网首页](${SITE_ORIGIN}/zh/): 产品介绍与交互示例。`,
      `- [下载页](${SITE_ORIGIN}/zh/download/): Mac DMG、Windows 安装包、Android APK 与 Docker 安装说明。`,
      `- [网页版文档中心](${SITE_ORIGIN}/zh/docs/): 带站内搜索的 HTML 文档站。`,
      `- [GitHub 仓库](https://github.com/JinSooo/tacit): 源代码、Issue 与许可证。`,
      `- [发布记录](https://github.com/JinSooo/tacit/releases): 历史版本与安装包。`,
    );
  } else {
    lines.push(
      `- [Full English documentation (single file)](${SITE_ORIGIN}/llms-full.txt): All ${DOCS.length} guides concatenated in clean Markdown for single-fetch LLM context.`,
      `- [Chinese llms.txt](${SITE_ORIGIN}/zh/llms.txt): Chinese documentation index for LLMs.`,
      `- [Full Chinese documentation (single file)](${SITE_ORIGIN}/zh/llms-full.txt): All ${DOCS.length} Chinese guides concatenated in clean Markdown.`,
      `- [Homepage](${SITE_ORIGIN}/en/): Product overview and interactive examples.`,
      `- [Download page](${SITE_ORIGIN}/en/download/): Direct Mac DMG, Windows installer, Android APK, and Docker setup instructions.`,
      `- [Web documentation](${SITE_ORIGIN}/en/docs/): HTML documentation site with client-side search.`,
      `- [GitHub repository](https://github.com/JinSooo/tacit): Source code, issue tracker, and license.`,
      `- [Releases](https://github.com/JinSooo/tacit/releases): Version history and release artifacts.`,
    );
  }

  return `${lines.join("\n")}\n`;
}

export function renderLlmsFullTxt(
  locale: Locale,
  versions: ReleaseVersions,
  docs: ReadonlyArray<{ meta: DocMeta; markdown: string }>,
): string {
  const isZh = locale === "zh";
  const llmsIndexUrl = isZh ? `${SITE_ORIGIN}/zh/llms.txt` : `${SITE_ORIGIN}/llms.txt`;
  const header = isZh
    ? [
        "# Tacit 完整产品文档",
        "",
        "> 本文件合并了 Tacit 官网全部中文产品文档，供 AI 助手一次性读取完整上下文。",
        "",
        `- 官网：${SITE_ORIGIN}/zh/`,
        `- 文档索引：${llmsIndexUrl}`,
        `- 英文完整文档：${SITE_ORIGIN}/llms-full.txt`,
        `- 当前版本：Mac v${versions.mac.version} · Windows v${versions.windows.version} · Android v${versions.android.version} · Docker 后台服务 v${versions.hub.version}`,
        `- 仓库：https://github.com/JinSooo/tacit`,
      ]
    : [
        "# Tacit Full Documentation",
        "",
        "> This file concatenates all English Tacit product guides for single-fetch LLM consumption.",
        "",
        `- Website: ${SITE_ORIGIN}/en/`,
        `- Index: ${llmsIndexUrl}`,
        `- Chinese full documentation: ${SITE_ORIGIN}/zh/llms-full.txt`,
        `- Current releases: Mac v${versions.mac.version} · Windows v${versions.windows.version} · Android v${versions.android.version} · Docker service v${versions.hub.version}`,
        `- Repository: https://github.com/JinSooo/tacit`,
      ];

  const sections = docs.map(({ meta, markdown }) => {
    const htmlUrl = `${SITE_ORIGIN}/${locale}/docs/${meta.slug}/`;
    const mdUrl = `${SITE_ORIGIN}/${locale}/docs/${meta.slug}.md`;
    return [
      `Source: ${htmlUrl}`,
      `Markdown: ${mdUrl}`,
      "",
      markdown.trim(),
    ].join("\n");
  });

  return `${header.join("\n")}\n\n---\n\n${sections.join("\n\n---\n\n")}\n`;
}

export function renderRobotsTxt(): string {
  return [
    "User-agent: *",
    "Allow: /",
    "",
    "# LLM-friendly documentation",
    `# ${SITE_ORIGIN}/llms.txt`,
    `# ${SITE_ORIGIN}/zh/llms.txt`,
    "",
  ].join("\n");
}

function renderRootRedirectPage(): string {
  const title = "Tacit | 从聊天、录音和 AI 对话里找回原话 | Find what was said in chats, recordings and AI conversations";
  const description = "把散落在不同设备上的记录汇成一条时间线，随时搜索、回看原话，也能让接入的 Agent 查阅。 | Search one timeline across your devices, check the original words and let connected agents look them up.";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="theme-color" content="#fafafa" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#0b0b0d" media="(prefers-color-scheme: dark)">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${SITE_ORIGIN}/">
  <meta property="og:locale" content="zh_CN">
  <meta property="og:locale:alternate" content="en_US">
  <meta property="og:image" content="${SITE_ORIGIN}/assets/og-cover.png">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:image" content="${SITE_ORIGIN}/assets/og-cover.png">
  <meta http-equiv="refresh" content="0; url=en/">
  <link rel="canonical" href="${SITE_ORIGIN}/en/">
  <link rel="alternate" hreflang="zh-CN" href="${SITE_ORIGIN}/zh/">
  <link rel="alternate" hreflang="en" href="${SITE_ORIGIN}/en/">
  <link rel="alternate" hreflang="x-default" href="${SITE_ORIGIN}/en/">
  <link rel="alternate" type="text/plain" title="llms.txt" href="${SITE_ORIGIN}/llms.txt">
  <link rel="icon" href="assets/favicon.ico" sizes="any">
  <link rel="icon" href="assets/favicon-32.png" type="image/png" sizes="32x32">
  <link rel="apple-touch-icon" href="assets/apple-touch-icon.png">
  <script>
    (() => {
      try {
        if (localStorage.getItem("tacit-theme") === "dark") document.documentElement.dataset.theme = "dark";
      } catch {}
      let lang = null;
      try {
        const saved = localStorage.getItem("tacit-lang");
        if (saved === "zh" || saved === "en") lang = saved;
      } catch {}
      if (!lang) {
        const langs = (navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language]).filter(Boolean);
        const primary = String(langs[0] || "").toLowerCase();
        lang = primary.startsWith("zh") ? "zh" : "en";
      }
      const suffix = location.protocol === "file:" ? "index.html" : "";
      const target = (lang === "zh" ? "zh/" : "en/") + suffix;
      location.replace(target + location.search + location.hash);
    })();
  </script>
  <style>
    :root { color-scheme: light; }
    body {
      margin: 0;
      min-height: 100svh;
      display: grid;
      place-items: center;
      padding: 24px;
      background: #fafafa;
      color: #121215;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif;
    }
    :root[data-theme="dark"] body { background: #0b0b0d; color: #f5f5f6; color-scheme: dark; }
    main { text-align: center; display: grid; gap: 16px; }
    h1 { margin: 0; font-family: Georgia, serif; font-size: 24px; font-weight: 400; }
    nav { display: flex; justify-content: center; gap: 20px; }
    a { color: #b8350b; text-decoration: underline; text-underline-offset: 4px; }
    :root[data-theme="dark"] a { color: #ff8c5d; }
  </style>
</head>
<body>
  <main>
    <h1>Tacit</h1>
    <nav aria-label="Language">
      <a href="zh/" hreflang="zh-CN" lang="zh-CN">简体中文</a>
      <a href="en/" hreflang="en" lang="en">English</a>
    </nav>
  </main>
</body>
</html>
`;
}

/**
 * 任何不存在的地址都由托管方返回这一页（Cloudflare Pages 找到根目录的 404.html 后返回 404 状态，
 * 而不是把根页面当成单页应用回退）。页面可能出现在任意深度，所以只用以 / 开头的绝对路径。
 * 语言按地址前缀判断，其次看保存的选择和浏览器语言。
 */
export function renderNotFoundPage(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>找不到这一页 | Page not found | Tacit</title>
  <meta name="theme-color" content="#fafafa" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#0b0b0d" media="(prefers-color-scheme: dark)">
  <link rel="icon" href="/assets/favicon.ico" sizes="any">
  <link rel="icon" href="/assets/favicon-32.png" type="image/png" sizes="32x32">
  <script>
    (() => {
      try {
        if (localStorage.getItem("tacit-theme") === "dark") document.documentElement.dataset.theme = "dark";
      } catch {}
      let lang = null;
      const path = location.pathname;
      if (path.startsWith("/zh/")) lang = "zh";
      else if (path.startsWith("/en/")) lang = "en";
      if (!lang) {
        try {
          const saved = localStorage.getItem("tacit-lang");
          if (saved === "zh" || saved === "en") lang = saved;
        } catch {}
      }
      if (!lang) lang = String(navigator.language || "").toLowerCase().startsWith("zh") ? "zh" : "en";
      document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
      document.documentElement.dataset.lang = lang;
      document.title = lang === "zh" ? "找不到这一页 | Tacit" : "Page not found | Tacit";
    })();
  </script>
  <style>
    :root {
      color-scheme: light;
      --paper: #fafafa; --ink: #121215; --reading: #38383e; --muted: #616169; --line: #e1e1e5; --accent: #b8350b; --on-accent: #ffffff;
    }
    :root[data-theme="dark"] { color-scheme: dark; --paper: #0b0b0d; --ink: #f5f5f6; --reading: #d4d4da; --muted: #acacb5; --line: #323237; --accent: #ff8c5d; --on-accent: #0b0b0d; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100svh; display: grid; place-items: center; padding: 40px 28px;
      background: var(--paper); color: var(--ink);
      font: 16px/1.6 -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    main { width: min(100%, 710px); display: grid; justify-items: center; gap: clamp(16px, 3svh, 36px); }
    main > div { display: grid; justify-items: center; text-align: center; gap: 12px; }
    .error-brand { display: flex; align-items: center; gap: 7px; font-size: 25px; letter-spacing: -.055em; font-weight: 660; }
    .mark { width: 29px; height: 29px; }
    .missing {
      display: flex; align-items: center; justify-content: center; gap: .01em;
      font: 660 clamp(94px, 23svh, min(27vw, 224px))/.97 -apple-system,BlinkMacSystemFont,"Helvetica Neue",sans-serif;
      letter-spacing: -.06em;
    }
    .missing img { display: block; width: 1.08em; height: auto; transform: translate(.015em,.025em); }
    .missing img + img, :root[data-theme="dark"] .missing img:first-of-type { display: none; }
    :root[data-theme="dark"] .missing img + img { display: block; }
    h1 { margin: 0; font: 660 clamp(30px, 3vw, 46px)/1.24 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif; letter-spacing: -.03em; }
    p { margin: 0; color: var(--muted); text-wrap: balance; }
    nav { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 12px 24px; margin-top: 12px; }
    a { color: var(--ink); text-decoration: underline; text-decoration-color: var(--muted); text-decoration-thickness: 1px; text-underline-offset: 4px; }
    a:hover { text-decoration-color: currentColor; }
    a:focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
    a.primary:hover { background: color-mix(in srgb, var(--accent) 88%, var(--ink)); }
    a.primary { display: inline-flex; align-items: center; height: 44px; padding: 0 20px; border-radius: 999px; background: var(--accent); color: var(--on-accent); font-weight: 600; text-decoration: none; }
    :focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; border-radius: 4px; }
    [data-lang="zh"] [lang="en"], [data-lang="en"] [lang="zh-CN"] { display: none; }
    html:not([data-lang]) [lang="en"] { display: none; }
  </style>
</head>
<body>
  <main>
    <div class="error-brand"><img class="mark" src="/assets/signal.svg" alt="">Tacit</div>
    <div class="missing" aria-hidden="true">4<img src="/assets/reel-day.webp" width="320" height="320" alt=""><img src="/assets/reel-night.webp" width="320" height="320" alt="">4</div>
    <div lang="zh-CN">
      <h1>找不到这一页</h1>
      <p>这个地址可能有误或已经失效。可以到使用指南里搜一搜。</p>
      <nav aria-label="接下来去哪儿">
        <a class="primary" href="/zh/">回到首页</a>
        <a href="/zh/docs/">使用指南</a>
        <a href="/zh/download/">下载</a>
      </nav>
    </div>
    <div lang="en">
      <h1>Page not found</h1>
      <p>The link may be out of date. Try searching the guides.</p>
      <nav aria-label="Where to next">
        <a class="primary" href="/en/">Back to home</a>
        <a href="/en/docs/">Guides</a>
        <a href="/en/download/">Download</a>
      </nav>
    </div>
  </main>
</body>
</html>
`;
}

function renderDocsShell(options: {
  locale: Locale;
  pageTitle: string;
  description: string;
  routePath: string; // e.g. "docs/" or "docs/trial-guide/"
  activeSlug: DocSlug | "index";
  contentHtml: string;
  toc?: TocItem[];
  mobileCurrentLabel: string;
}): string {
  const { locale, pageTitle, description, routePath, activeSlug, contentHtml, toc = [], mobileCurrentLabel } = options;
  const isArticle = activeSlug !== "index";
  const isZh = locale === "zh";
  const htmlLang = isZh ? "zh-CN" : "en";
  const ogLocale = isZh ? "zh_CN" : "en_US";
  const ogAltLocale = isZh ? "en_US" : "zh_CN";
  const ogImage = isZh ? `${SITE_ORIGIN}/assets/og-cover.png` : `${SITE_ORIGIN}/assets/og-cover-en.png`;

  // 相对当前页的文档目录和搜索资源
  const docsIndexHref = isArticle ? "../" : "./";
  const searchIndexHref = isArticle ? "../search-index.json" : "search-index.json";
  const docBaseHref = isArticle ? "../" : "";

  const docHref = (slug: DocSlug) => (isArticle ? `../${slug}/` : `${slug}/`);

  const navLabels = isZh
    ? {
        sidebarTitle: "文档目录",
        overview: "文档概览",
        tocTitle: "本页目录",
        searchLabel: "搜索文档",
        searchPlaceholder: "搜索文档…",
        searchEmpty: "没找到相关内容。试试更短的词，比如「录音」。",
        searchLoading: "正在加载索引…",
        searchError: "无法加载搜索索引",
        searchHint: "按 / 聚焦搜索",
      }
    : {
        sidebarTitle: "Documentation",
        overview: "Overview",
        tocTitle: "On this page",
        searchLabel: "Search documentation",
        searchPlaceholder: "Search docs…",
        searchEmpty: "No matches. Try a shorter search, like “recording”.",
        searchLoading: "Loading index…",
        searchError: "Unable to load search index",
        searchHint: "Press / to search",
      };

  const renderGroupedNav = () => {
    const overviewLink = `<div class="doc-nav-overview"><a class="doc-nav-link" href="${docsIndexHref}"${activeSlug === "index" ? ' aria-current="page"' : ""}>${navLabels.overview}</a></div>`;
    const groups = DOC_GROUPS.map((group) => {
      const items = DOCS.filter((doc) => doc.group === group.id)
        .map(
          (doc) =>
            `<li><a class="doc-nav-link" href="${docHref(doc.slug)}"${activeSlug === doc.slug ? ' aria-current="page"' : ""}>${escapeHtml(doc.navTitle[locale])}</a></li>`,
        )
        .join("\n                ");
      return `<div class="doc-nav-group">
              <p class="doc-nav-group-title">${escapeHtml(group.title[locale])}</p>
              <ul class="doc-nav-list">
                ${items}
              </ul>
            </div>`;
    }).join("\n            ");
    return `${overviewLink}\n            ${groups}`;
  };

  const groupedNavHtml = renderGroupedNav();
  const tocItems = toc.map(item =>
    `<li data-level="${item.level}"><a href="#${escapeHtml(item.id)}">${escapeHtml(item.text)}</a></li>`).join("\n");
  const mobileToc = toc.length ? `<details class="doc-tablet-toc">
    <summary>${navLabels.tocTitle}</summary>
    <ul class="doc-toc-list">${tocItems}</ul>
  </details>` : "";

  const tocHtml =
    isArticle && toc.length > 0
      ? `<aside class="doc-toc" aria-label="${navLabels.tocTitle}">
          <p class="doc-toc-title">${navLabels.tocTitle}</p>
          <ul class="doc-toc-list">
            ${tocItems}
          </ul>
        </aside>`
      : "";

  const search = `<div class="doc-search" data-doc-search data-index-url="${searchIndexHref}" data-doc-base="${docBaseHref}"
            data-empty-label="${escapeHtml(navLabels.searchEmpty)}"
            data-loading-label="${escapeHtml(navLabels.searchLoading)}"
            data-error-label="${escapeHtml(navLabels.searchError)}" hidden>
            <label class="visually-hidden" for="doc-search-input">${escapeHtml(navLabels.searchLabel)}</label>
            <div class="doc-search-field">
              <svg class="doc-search-icon" aria-hidden="true"><use href="assets/sources.svg#search"/></svg>
              <input id="doc-search-input" class="doc-search-input" type="search" role="combobox" aria-autocomplete="list"
                placeholder="${escapeHtml(navLabels.searchPlaceholder)}"
                aria-label="${escapeHtml(navLabels.searchLabel)}"
                aria-controls="doc-search-results"
                aria-expanded="false"
                autocomplete="off" spellcheck="false" title="${escapeHtml(navLabels.searchHint)}">
              <kbd class="doc-search-kbd" aria-hidden="true">/</kbd>
            </div>
            <div class="doc-search-results" id="doc-search-results" role="listbox" aria-label="${escapeHtml(navLabels.searchLabel)}" hidden></div>
            <div class="doc-search-results" role="status" hidden><p class="doc-search-status"></p></div>
          </div>`;

  const canonicalUrl = `${SITE_ORIGIN}/${locale}/${routePath}`;
  const enUrl = `${SITE_ORIGIN}/en/${routePath}`;
  const zhUrl = `${SITE_ORIGIN}/zh/${routePath}`;
  const llmsAlternateUrl = isZh ? `${SITE_ORIGIN}/zh/llms.txt` : `${SITE_ORIGIN}/llms.txt`;
  const markdownAlternateLink = isArticle
    ? `\n  <link rel="alternate" type="text/markdown" href="${SITE_ORIGIN}/${locale}/docs/${activeSlug}.md">`
    : "";

  return `<!doctype html>
<html lang="${htmlLang}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(pageTitle)} | Tacit</title>
  <meta name="description" content="${escapeHtml(description)}">
  <meta name="theme-color" content="#fafafa" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#0b0b0d" media="(prefers-color-scheme: dark)">
  <meta property="og:title" content="${escapeHtml(pageTitle)} | Tacit">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${canonicalUrl}">
  <meta property="og:locale" content="${ogLocale}">
  <meta property="og:locale:alternate" content="${ogAltLocale}">
  <link rel="canonical" href="${canonicalUrl}">
  <link rel="alternate" hreflang="en" href="${enUrl}">
  <link rel="alternate" hreflang="zh-CN" href="${zhUrl}">
  <link rel="alternate" hreflang="x-default" href="${enUrl}">
  <link rel="alternate" type="text/plain" title="llms.txt" href="${llmsAlternateUrl}">${markdownAlternateLink}
  <meta property="og:image" content="${ogImage}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:image" content="${ogImage}">
  <link rel="icon" href="assets/favicon.ico" sizes="any">
  <link rel="icon" href="assets/favicon-32.png" type="image/png" sizes="32x32">
  <link rel="apple-touch-icon" href="assets/apple-touch-icon.png">
  <script type="module" src="scripts/platform.js"></script>
  <link rel="stylesheet" href="styles/base.css">
  <link rel="stylesheet" href="styles/docs.css">
  ${activeSlug === "server-deployment" ? '<link rel="stylesheet" href="styles/server-setup.css">' : ""}
</head>
<body class="guides">
  <!-- site-header -->

  <main id="top" class="docs-page">
    <div class="wrap">
      <div class="docs-shell${isArticle ? " docs-shell-article" : ""}">
        ${isArticle ? `<aside class="doc-rail" aria-label="${navLabels.sidebarTitle}">
          ${search}
          <details class="doc-mobile-nav">
            <summary>${escapeHtml(navLabels.sidebarTitle)} · ${escapeHtml(mobileCurrentLabel)}</summary>
            <div class="doc-mobile-nav-body">
              ${tocItems ? `<p class="doc-nav-group-title">${navLabels.tocTitle}</p><ul class="doc-toc-list">${tocItems}</ul>` : ""}
              ${groupedNavHtml}
            </div>
          </details>

          ${mobileToc}
          <nav class="doc-sidebar" aria-label="${navLabels.sidebarTitle}">
            ${groupedNavHtml}
          </nav>
        </aside>` : ""}

        ${isArticle ? contentHtml : contentHtml.replace("<!-- doc-search -->", () => search)}
        ${tocHtml}
      </div>
    </div>
  </main>

  <!-- site-footer -->

  <script type="module" src="scripts/main.js"></script>
  ${activeSlug === "server-deployment" ? '<script type="module" src="scripts/server-setup.js"></script>' : ""}
</body>
</html>
`;
}

function renderDocsIndexPage(locale: Locale): string {
  const isZh = locale === "zh";
  const pageTitle = isZh ? "第一次使用 Tacit" : "Get started with Tacit";
  const description = isZh
    ? "在 Mac、Windows 或 Android 上开始使用 Tacit。了解录音和转写、时间线、AI 工具、隐私与备份，查找排障和自建指南。"
    : "Set up Tacit on Mac, Windows or Android. Explore recording, transcription, the timeline, AI tools, privacy, backups, troubleshooting and self-hosting.";
  const routes = isZh ? [
    ["desktop", "trial-guide/", "Mac 快速上手", "换电脑先恢复备份。全新使用时，用 ⌘N 补写一句，再搜索原话。"],
    ["windows", "windows/", "Windows 快速上手", "核对安装包，选择记录来源。用 Ctrl+N 写下第一条记录。"],
    ["mobile", "android-and-sync/#手机单独使用", "Android 录音", "下载语音模型，确认自己的声音。手机单独使用也能转写。"],
    ["pair", "android-and-sync/#配对手机", "连接手机和电脑", "先了解会共享哪些记录和设置，再扫码配对。"],
  ] : [
    ["desktop", "trial-guide/", "Start on Mac", "Moving to a new Mac? Restore first. Otherwise press ⌘N to save a note and find it."],
    ["windows", "windows/", "Start on Windows", "Verify the installer, choose what to record and press Ctrl+N to add a note."],
    ["mobile", "android-and-sync/#use-android-on-its-own", "Record on Android", "Download the speech models and confirm your voice. No computer needed."],
    ["pair", "android-and-sync/#pair-your-phone", "Pair your devices", "Check which records and settings you’ll share before scanning the code."],
  ];
  const groupsHtml = DOC_GROUPS.filter(group => group.id !== "start").map(group => {
    const links = DOCS.filter(doc => doc.group === group.id)
      .map(doc => `<li><a href="${doc.slug}/">${escapeHtml(doc.navTitle[locale])}</a></li>`);
    if (group.id === "reference") links.unshift(isZh
      ? '<li><a href="timeline-and-projects/#mac-快捷键">Mac 快捷键</a></li>'
      : '<li><a href="timeline-and-projects/#mac-keyboard-shortcuts">Mac keyboard shortcuts</a></li>');
    return `<section class="doc-index-group" aria-labelledby="doc-group-${group.id}">
      <h2 id="doc-group-${group.id}">${escapeHtml(group.title[locale])}</h2>
      <ul>${links.join("")}</ul>
    </section>`;
  }).join("\n");

  const contentHtml = `${readFileSync(join(src, "assets/guides.svg"), "utf8")}\n<section class="doc-index" aria-labelledby="docs-index-heading">
    <header class="doc-index-head">
      <h1 class="heading" id="docs-index-heading">${pageTitle}</h1>
      <!-- doc-search -->
      <p>${isZh ? "先记下一段对话，再搜一个词找回原话。" : "Record a conversation, then find a line by keyword."}
        <a class="link" href="../download/">${isZh ? "下载 Tacit" : "Download Tacit"}</a></p>
    </header>
    <section id="doc-group-start" class="doc-start" aria-label="${escapeHtml(DOC_GROUPS[0]!.title[locale])}">
      ${routes.map(([device, url, title, tip]) => `<a href="${url}"><svg aria-hidden="true"><use href="#guide-${device}"/></svg><h2>${title}</h2><p>${tip}</p></a>`).join("")}
    </section>
    <div class="doc-index-groups">${groupsHtml}</div>
    <p class="doc-index-foot caption"><a class="link" href="https://github.com/JinSooo/tacit/issues">${isZh ? "在 GitHub 提交反馈" : "Report an issue on GitHub"}</a></p>
  </section>`;

  return renderDocsShell({
    locale,
    pageTitle,
    description,
    routePath: "docs/",
    activeSlug: "index",
    contentHtml,
    mobileCurrentLabel: isZh ? "文档概览" : "Overview",
  });
}

function renderArticleBody(rendered: RenderedDoc, locale: Locale, serverVersion?: string): string {
  const prose = (html: string) => `<div class="doc-prose">${html}</div>`;
  if (!serverVersion) return prose(rendered.html);

  // Keep the interactive controls outside the sanitized Markdown. The guide and
  // its command-line instructions also work without JavaScript and on GitHub.
  const firstSection = rendered.html.indexOf("<h2 ");
  if (firstSection < 0) throw new Error("Missing server guide introduction");
  // Keep the shell command below the Linux terminal's 4096-byte line limit.
  // Retain the backup reminder at the top, omit internal template comments.
  const template = readFileSync(join(repoRoot, "hub/compose.yaml"), "utf8")
    .replace(/^[ \t]+(?:#|\/\/).*\n/gm, "");
  const form = readFileSync(join(src, locale, "server-setup.html"), "utf8")
    .replaceAll("{{HUB_VERSION}}", serverVersion)
    .replace("{{COMPOSE}}", () => escapeHtml(template));
  const instructions = rendered.html.slice(firstSection)
    .replaceAll(`href="${SITE_ORIGIN}/${locale}/docs/server-deployment/#deploy"`, 'href="#deploy"');
  return prose(rendered.html.slice(0, firstSection)) + form + prose(instructions);
}

function renderDocArticlePage(
  locale: Locale,
  docIndex: number,
  versions: ReleaseVersions,
): { html: string; searchEntries: SearchIndexEntry[]; llmMarkdown: string } {
  const meta = DOCS[docIndex]!;
  const isZh = locale === "zh";
  const sourceRel = resolveDocSource(repoRoot, locale, meta.slug);
  const rawMarkdown = readFileSync(join(repoRoot, sourceRel), "utf8");
  const rendered = renderDocMarkdown(rawMarkdown, sourceRel, locale);
  const searchEntries = extractSearchEntries(rendered, meta, locale);
  if (meta.slug === "server-deployment") {
    const heading = isZh ? "快速部署" : "Quick setup";
    rendered.toc.unshift({ level: 2, id: "deploy", text: heading });
    searchEntries.splice(1, 0, { ...searchEntries[0]!, heading, anchor: "deploy", text: meta.summary[locale] });
  }
  const llmMarkdown = prepareDocMarkdownForLlm(rawMarkdown, sourceRel, locale);

  const prev = docIndex > 0 ? DOCS[docIndex - 1]! : null;
  const next = docIndex < DOCS.length - 1 ? DOCS[docIndex + 1]! : null;

  const pagerHtml =
    prev || next
      ? `<nav class="doc-pager" aria-label="${isZh ? "上一篇与下一篇" : "Previous and next guide"}">
            ${
              prev
                ? `<a href="../${prev.slug}/"><span class="doc-pager-label">${isZh ? "上一篇" : "Previous"}</span><span class="doc-pager-title">${escapeHtml(prev.navTitle[locale])}</span></a>`
                : ""
            }
            ${
              next
                ? `<a class="doc-pager-next" href="../${next.slug}/"><span class="doc-pager-label">${isZh ? "下一篇" : "Next"}</span><span class="doc-pager-title">${escapeHtml(next.navTitle[locale])}</span></a>`
                : ""
            }
          </nav>`
      : "";

  const contentHtml = `<article class="doc-article" aria-labelledby="doc-page-title">
          <header class="doc-article-header">
            <h1 id="doc-page-title">${escapeHtml(rendered.title)}</h1>
          </header>
          ${renderArticleBody(rendered, locale, meta.slug === "server-deployment" ? versions.hub.version : undefined)}
          <p class="doc-article-meta">
            <a class="doc-meta-link" href="../${meta.slug}.md">${isZh ? "这一页的 Markdown 版" : "This page as Markdown"}</a>
            <a class="doc-meta-link" href="../../llms.txt">llms.txt</a>
          </p>
          ${pagerHtml}
        </article>`;

  return {
    html: renderDocsShell({
      locale,
      pageTitle: rendered.title,
      description: meta.summary[locale],
      routePath: `docs/${meta.slug}/`,
      activeSlug: meta.slug,
      contentHtml,
      toc: rendered.toc,
      mobileCurrentLabel: meta.navTitle[locale],
    }),
    searchEntries,
    llmMarkdown,
  };
}

interface PageAudit {
  ids: Set<string>;
  sections: string[];
  downloads: string[];
  internalRefs: Array<{ attr: string; value: string }>;
}

export function auditHtmlPage(pagePath: string, html: string): PageAudit {
  const ids = new Set<string>();
  const sections: string[] = [];
  const downloads: string[] = [];
  const internalRefs: Array<{ attr: string; value: string }> = [];

  new HTMLRewriter()
    .on("[id]", {
      element(element) {
        const id = element.getAttribute("id")!;
        if (ids.has(id)) throw new Error(`${pagePath} 存在重复的 id：${id}`);
        ids.add(id);
      },
    })
    .on("main > section", {
      element(element) {
        const id = element.getAttribute("id");
        if (id) sections.push(id);
      },
    })
    .on("a[data-platform-target]", {
      element(element) {
        downloads.push(`${element.getAttribute("data-platform-target")} ${decodeHtmlEntities(element.getAttribute("href") ?? "")}`);
      },
    })
    .on("a[href]", {
      element(element) {
        const rawHref = element.getAttribute("href");
        if (!rawHref) return;
        const href = decodeHtmlEntities(rawHref);
        if (!isSafeDocUrl(href, "href")) {
          throw new Error(`${pagePath} 存在不安全的链接协议：${href}`);
        }
        internalRefs.push({ attr: "href", value: href });
      },
    })
    .on("link[href]", {
      element(element) {
        const rel = element.getAttribute("rel");
        if (rel === "canonical" || rel === "alternate") return;
        const rawHref = element.getAttribute("href");
        if (!rawHref) return;
        const href = decodeHtmlEntities(rawHref);
        if (!isSafeDocUrl(href, "href")) {
          throw new Error(`${pagePath} 存在不安全的资源链接协议：${href}`);
        }
        internalRefs.push({ attr: "href", value: href });
      },
    })
    .on("img[src], video", {
      element(element) {
        for (const attr of ["src", "poster"]) {
          const raw = element.getAttribute(attr);
          if (!raw) continue;
          const value = decodeHtmlEntities(raw);
          if (!isSafeDocUrl(value, "src")) {
            throw new Error(`${pagePath} 存在不安全的媒体地址协议：${value}`);
          }
          internalRefs.push({ attr, value });
        }
      },
    })
    .on("source[srcset]", {
      element(element) {
        const srcset = element.getAttribute("srcset");
        if (srcset) internalRefs.push({ attr: "srcset", value: decodeHtmlEntities(srcset.split(",")[0]!.trim().split(/\s+/)[0]!) });
      },
    })
    .on(".doc-prose *", {
      element(element) {
        const tag = element.tagName.toLowerCase();
        const isTrustedCopyButton =
          tag === "button" &&
          element.getAttribute("data-copy-code") !== null &&
          element.getAttribute("type") === "button";
        if (DROP_DOC_TAGS.has(tag) && !isTrustedCopyButton) {
          throw new Error(`${pagePath} 文档正文包含禁止的标签：<${tag}>`);
        }
        for (const [rawName] of element.attributes) {
          const name = rawName.toLowerCase();
          if (name.startsWith("on") || name === "style") {
            throw new Error(`${pagePath} 文档正文包含禁止的属性：${rawName}`);
          }
        }
      },
    })
    .transform(html);

  return { ids, sections, downloads, internalRefs };
}

function assertParity(label: string, zh: string[], en: string[]) {
  if (JSON.stringify(zh) !== JSON.stringify(en)) {
    throw new Error(`中英文${label}不一致\nzh: ${zh.join(", ")}\nen: ${en.join(", ")}`);
  }
}

export function validateWindowsUpdate(source: string, versions: ReleaseVersions) {
  const update = JSON.parse(source);
  const entry = update?.platforms?.[PLATFORM_KEY];
  if (update?.version !== versions.windows.version || entry?.url !== versions.windows.download
      || typeof entry?.signature !== "string" || !entry.signature.trim()) {
    throw new Error("site/src/windows-update.json 缺少签名，或版本、下载地址与 latest.json 不一致");
  }
}

export function build(): BuildResult {
  // Ship the exact manifests checked before rendering, even if a release is staged during the build.
  const latest = readFileSync(join(src, "latest.json"), "utf8");
  const versions = parseReleaseVersions(latest);
  const appcast = readAppcast(repoRoot, versions);
  const windowsUpdate = readFileSync(join(src, "windows-update.json"), "utf8");
  validateWindowsUpdate(windowsUpdate, versions);

  const zhSectionFiles = readdirSync(join(src, "zh/sections")).filter((name) => name.endsWith(".html")).sort();
  const enSectionFiles = readdirSync(join(src, "en/sections")).filter((name) => name.endsWith(".html")).sort();
  assertParity("首页区块文件", zhSectionFiles, enSectionFiles);

  const builtPages = new Map<string, string>();
  const generatedFiles = new Map<string, string>();
  const searchIndexes: Record<Locale, SearchIndexEntry[]> = { en: [], zh: [] };
  const llmDocs: Record<Locale, Array<{ meta: DocMeta; markdown: string }>> = { en: [], zh: [] };
  builtPages.set("index.html", renderRootRedirectPage());
  builtPages.set("404.html", renderNotFoundPage());

  const homeAudits: Record<Locale, PageAudit> = {} as Record<Locale, PageAudit>;
  const downloadAudits: Record<Locale, PageAudit> = {} as Record<Locale, PageAudit>;

  for (const locale of ["en", "zh"] as const) {
    // 1. Home page: /en/ & /zh/
    const homeRaw = applyReleaseTokens(expand(join(src, locale, "index.html")), versions);
    const homeHtml = inline(siteFrame(homeRaw, locale, ""), "../");
    builtPages.set(`${locale}/index.html`, homeHtml);
    homeAudits[locale] = auditHtmlPage(`${locale}/index.html`, homeHtml);

    // 2. Download page: /en/download/ & /zh/download/
    const downloadRaw = applyDownloadTokens(expand(join(src, locale, "download.html")), versions, locale);
    const downloadHtml = inline(siteFrame(downloadRaw, locale, "download/"), "../../");
    builtPages.set(`${locale}/download/index.html`, downloadHtml);
    downloadAudits[locale] = auditHtmlPage(`${locale}/download/index.html`, downloadHtml);

    // 3. Docs index page: /en/docs/ & /zh/docs/
    const docsIndexHtml = inline(siteFrame(renderDocsIndexPage(locale), locale, "docs/"), "../../");
    builtPages.set(`${locale}/docs/index.html`, docsIndexHtml);

    // 4. Docs article pages: /en/docs/<slug>/ & /zh/docs/<slug>/ + clean .md endpoints
    for (let i = 0; i < DOCS.length; i += 1) {
      const meta = DOCS[i]!;
      const article = renderDocArticlePage(locale, i, versions);
      const articleHtml = inline(siteFrame(article.html, locale, `docs/${meta.slug}/`), "../../../");
      builtPages.set(`${locale}/docs/${meta.slug}/index.html`, articleHtml);
      generatedFiles.set(`${locale}/docs/${meta.slug}.md`, article.llmMarkdown);
      searchIndexes[locale].push(...article.searchEntries);
      llmDocs[locale].push({ meta, markdown: article.llmMarkdown });
    }

    generatedFiles.set(`${locale}/docs/search-index.json`, JSON.stringify(searchIndexes[locale]));
    generatedFiles.set(`${locale}/llms.txt`, renderLlmsTxt(locale, versions));
    generatedFiles.set(`${locale}/llms-full.txt`, renderLlmsFullTxt(locale, versions, llmDocs[locale]));
  }

  // Pair translated sections by the shared outline. Keep each language’s public
  // IDs (and old deep links), including when a browser redirects a shared URL.
  for (const { slug } of DOCS) {
    const page = (lang: Locale) => `${lang}/docs/${slug}/index.html`;
    const outline = (lang: Locale) => [...builtPages.get(page(lang))!.matchAll(/<h([234]) id="([^"]+)"/g)];
    const zh = outline("zh"), en = outline("en");
    assertParity(slug, zh.map(m => m[1]!), en.map(m => m[1]!));
    for (const language of ["zh", "en"] as const) {
      const [from, to] = language === "zh" ? [zh, en] : [en, zh];
      const ids = Object.fromEntries(from.map((m, i) => [m[2]!, to[i]![2]!]));
      const url = page(language);
      builtPages.set(url, builtPages.get(url)!.replace("<html ", () =>
        `<html data-translated-ids="${escapeHtml(JSON.stringify(ids))}" `));
    }
  }

  // 根路径 llms.txt / llms-full.txt 默认提供英文版（与 / -> /en/ 一致），robots.txt 放行抓取并标注 llms 入口
  generatedFiles.set("llms.txt", generatedFiles.get("en/llms.txt")!);
  generatedFiles.set("llms-full.txt", generatedFiles.get("en/llms-full.txt")!);
  generatedFiles.set("robots.txt", renderRobotsTxt());
  generatedFiles.set("latest.json", latest);
  generatedFiles.set("appcast.xml", renderAppcast(appcast, versions));
  generatedFiles.set("windows-update.json", windowsUpdate);

  // 校验中英文路由集合完全一致
  const enRoutes = [...builtPages.keys()].filter((p) => p.startsWith("en/")).map((p) => p.slice(3)).sort();
  const zhRoutes = [...builtPages.keys()].filter((p) => p.startsWith("zh/")).map((p) => p.slice(3)).sort();
  assertParity("路由集合", zhRoutes, enRoutes);

  // 校验首页和下载页结构与下载链接一致
  assertParity("首页区块顺序", homeAudits.zh.sections, homeAudits.en.sections);
  assertParity("首页元素 id", [...homeAudits.zh.ids].sort(), [...homeAudits.en.ids].sort());
  assertParity("首页版本下载链接", homeAudits.zh.downloads, homeAudits.en.downloads);
  assertParity("下载页元素 id", [...downloadAudits.zh.ids].sort(), [...downloadAudits.en.ids].sort());
  assertParity("下载页版本下载链接", downloadAudits.zh.downloads, downloadAudits.en.downloads);

  // 校验所有页面无重复 ID、无未展开标记，且 Mac / Android 下载链接与版本源一致
  const allAudits = new Map<string, PageAudit>();
  let totalDownloadLinks = 0;
  for (const [pagePath, html] of builtPages) {
    const missing = html.match(/<!--\s*include:[^>]*-->|type="module"|sources\.svg#|<!--CODE_BLOCK_\d+-->|\{\{[A-Z0-9_]+\}\}/);
    if (missing) throw new Error(`${pagePath} 存在未处理的引用：${missing[0]}`);

    const audit = auditHtmlPage(pagePath, html);
    allAudits.set(pagePath, audit);

    for (const entry of audit.downloads) {
      totalDownloadLinks += 1;
      const [target, href] = entry.split(" ");
      if (target === "mac" && href !== versions.mac.download) {
        throw new Error(`${pagePath} 的 Mac 下载链接 (${href}) 与 latest.json (${versions.mac.download}) 不一致`);
      }
      if (target === "windows" && href !== versions.windows.download) {
        throw new Error(`${pagePath} 的 Windows 下载链接与发布版本不一致`);
      }
      if (target === "android" && href !== versions.android.download) {
        throw new Error(`${pagePath} 的 Android 下载链接 (${href}) 与 latest.json (${versions.android.download}) 不一致`);
      }
    }
  }

  // 校验所有站内相对链接目标及锚点均存在
  const assetFiles = new Set<string>();
  const collectAssets = (dir: string, prefix = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) collectAssets(join(dir, entry.name), rel);
      else assetFiles.add(`assets/${rel}`);
    }
  };
  collectAssets(join(src, "assets"));

  const hasSection = repositorySectionChecker(repoRoot);
  const blobPrefix = new URL(REPO_BLOB_BASE + "/").pathname;
  let checkedLinks = 0;
  for (const [pagePath, audit] of allAudits) {
    const pageDir = posix.dirname(pagePath);
    for (const ref of audit.internalRefs) {
      const value = ref.value;
      if (value.startsWith(REPO_BLOB_BASE + "/")) {
        const target = new URL(value);
        if (target.pathname.startsWith(blobPrefix) && target.pathname.endsWith(".md") && target.hash) {
          const file = join(repoRoot, decodeURIComponent(target.pathname.slice(blobPrefix.length)));
          if (!hasSection(file, decodeURIComponent(target.hash.slice(1)))) {
            throw new Error(`${pagePath} 引用的仓库文档章节不存在：${value}`);
          }
        }
      }
      if (/^(?:https?:|mailto:|tel:)/i.test(value)) continue;
      checkedLinks += 1;

      const hashIdx = value.indexOf("#");
      const rawPath = hashIdx >= 0 ? value.slice(0, hashIdx) : value;
      const rawHash = hashIdx >= 0 ? value.slice(hashIdx + 1) : "";

      let targetPage = pagePath;
      if (rawPath) {
        // 以 / 开头的绝对路径（只有 404 页用）按站点根目录解析。
        let joined = rawPath.startsWith("/")
          ? posix.normalize(rawPath.slice(1)) || "."
          : posix.normalize(pageDir === "." ? rawPath : posix.join(pageDir, rawPath));
        if (joined.startsWith("../")) {
          throw new Error(`${pagePath} 的站内链接越出站点根目录：${value}`);
        }
        if (joined === "." || joined === "") {
          joined = "index.html";
        } else if (joined.endsWith("/")) {
          joined += "index.html";
        } else if (!builtPages.has(joined) && !assetFiles.has(joined) && builtPages.has(`${joined}/index.html`)) {
          joined = `${joined}/index.html`;
        }

        if (!builtPages.has(joined) && !generatedFiles.has(joined) && !assetFiles.has(joined)) {
          throw new Error(`${pagePath} 存在无效站内链接：${value}（解析为 ${joined}）`);
        }
        targetPage = joined;
      }

      if (rawHash) {
        const targetAudit = allAudits.get(targetPage);
        if (!targetAudit) {
          throw new Error(`${pagePath} 的锚点链接指向非 HTML 文件：${value}`);
        }
        const decodedHash = decodeURIComponent(rawHash);
        if (!targetAudit.ids.has(decodedHash)) {
          throw new Error(`${pagePath} 存在无效锚点：${value}（${targetPage} 中缺少 id="${decodedHash}"）`);
        }
      }
    }
  }

  // 校验文档搜索索引中的每个路由与锚点均真实存在
  for (const locale of ["en", "zh"] as const) {
    if (searchIndexes[locale].length === 0) {
      throw new Error(`${locale}/docs/search-index.json 为空`);
    }
    for (const entry of searchIndexes[locale]) {
      const targetPage = `${locale}/docs/${entry.slug}/index.html`;
      const targetAudit = allAudits.get(targetPage);
      if (!targetAudit) {
        throw new Error(`搜索索引指向不存在的页面：${targetPage}`);
      }
      if (entry.anchor && !targetAudit.ids.has(entry.anchor)) {
        throw new Error(`搜索索引指向无效锚点：${targetPage}#${entry.anchor}`);
      }
    }
  }

  // 校验 llms.txt 中引用的所有本站 URL 均指向真实产物
  const siteOriginPrefix = `${SITE_ORIGIN}/`;
  for (const llmsFile of ["llms.txt", "en/llms.txt", "zh/llms.txt"] as const) {
    const content = generatedFiles.get(llmsFile) ?? "";
    const urlRe = new RegExp(`${SITE_ORIGIN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/([^\\s)\\]]+)`, "g");
    for (const match of content.matchAll(urlRe)) {
      const rawRel = match[1]!.split("#")[0]!;
      const resolved = rawRel.endsWith("/") ? `${rawRel}index.html` : rawRel;
      if (!builtPages.has(resolved) && !generatedFiles.has(resolved) && !assetFiles.has(resolved)) {
        throw new Error(`${llmsFile} 引用了不存在的本站路径：${siteOriginPrefix}${rawRel}`);
      }
    }
  }

  // 写出产物
  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });
  cpSync(join(src, "assets"), join(dist, "assets"), {
    recursive: true, filter: path => !basename(path).startsWith("."),
  });

  for (const [pagePath, html] of builtPages) {
    const outPath = join(dist, pagePath);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, html);
  }
  for (const [filePath, content] of generatedFiles) {
    const outPath = join(dist, filePath);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, content);
  }

  const result: BuildResult = {
    pages: [...builtPages.keys()].sort(),
    homeSections: homeAudits.en.sections.length,
    homeIds: homeAudits.en.ids.size,
    downloadIds: downloadAudits.en.ids.size,
    downloadLinks: totalDownloadLinks,
    docCount: DOCS.length,
    checkedLinks,
  };

  console.log(
    `构建校验通过：${result.pages.length} 个页面（中英文各 ${enRoutes.length} 路由，含 ${result.docCount} 篇文档）、` +
      `首页 ${result.homeSections} 区块 / ${result.homeIds} id、下载页 ${result.downloadIds} id、` +
      `校验 ${result.checkedLinks} 个站内链接无死链`,
  );

  return result;
}

export type ServeResolution =
  | { kind: "redirect"; location: string }
  | { kind: "file"; relPath: string; isHtml: boolean }
  | { kind: "not-found" };

export function resolveServeTarget(pathname: string, search: string, distDir: string): ServeResolution {
  const normalized = posix.normalize(pathname);
  if (normalized.includes("..")) return { kind: "not-found" };

  if (normalized === "/") {
    return { kind: "file", relPath: "index.html", isHtml: true };
  }

  const trimmed = normalized.replace(/^\/+/, "");
  if (normalized.endsWith("/")) {
    const candidate = `${trimmed}index.html`;
    return existsSync(join(distDir, candidate))
      ? { kind: "file", relPath: candidate, isHtml: true }
      : { kind: "not-found" };
  }

  // 无尾斜杠的干净目录路由（例如 /en、/en/download、/en/docs/trial-guide）重定向到带尾斜杠地址，确保相对链接准确解析
  if (existsSync(join(distDir, trimmed, "index.html"))) {
    return { kind: "redirect", location: `${normalized}/${search}` };
  }

  if (existsSync(join(distDir, trimmed))) {
    return { kind: "file", relPath: trimmed, isHtml: trimmed.endsWith(".html") };
  }

  return { kind: "not-found" };
}

export function contentTypeForPath(relPath: string): string | null {
  if (relPath.endsWith(".html")) return "text/html; charset=utf-8";
  if (relPath.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (relPath.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (relPath.endsWith(".json")) return "application/json; charset=utf-8";
  if (relPath.endsWith(".xml")) return "application/xml; charset=utf-8";
  return null;
}

if (import.meta.main) {
  build();
  console.log(`已构建 ${dist}`);

  if (process.argv.includes("--serve")) {
    const port = Number(process.env.PORT ?? 4300);
    Bun.serve({
      port,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        let resolution = resolveServeTarget(url.pathname, url.search, dist);
        if (
          resolution.kind === "file" &&
          (resolution.isHtml ||
            resolution.relPath.endsWith(".txt") ||
            resolution.relPath.endsWith(".md") ||
            resolution.relPath.endsWith("search-index.json"))
        ) {
          build();
          resolution = resolveServeTarget(url.pathname, url.search, dist);
        } else if (resolution.kind === "redirect") {
          return Response.redirect(new URL(resolution.location, url.origin), 302);
        }

        if (resolution.kind !== "file") {
          // 和线上托管一致：不存在的地址返回 404.html，状态码 404。
          return new Response(Bun.file(join(dist, "404.html")), { status: 404, headers: { "content-type": "text/html; charset=utf-8" } });
        }

        const file = Bun.file(join(dist, resolution.relPath));
        if (!file.size) return new Response("Not Found", { status: 404 });
        const contentType = contentTypeForPath(resolution.relPath);
        return contentType ? new Response(file, { headers: { "content-type": contentType } }) : new Response(file);
      },
    });
    console.log(`预览 http://127.0.0.1:${port}`);
  }
}
