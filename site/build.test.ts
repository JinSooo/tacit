import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import demo from "./film-day.json";
import {
  applyDownloadTokens,
  applyReleaseTokens,
  auditHtmlPage,
  build,
  contentTypeForPath,
  DOC_GROUPS,
  DOCS,
  extractSearchEntries,
  prepareDocMarkdownForLlm,
  readReleaseVersions,
  renderAppcast,
  renderDocMarkdown,
  repositorySectionChecker,
  resolveDocSource,
  resolveServeTarget,
  rewriteDocHref,
  sanitizeDocHtml,
  slugifyHeading,
  stripDocPreamble,
  validateWindowsUpdate,
  type SearchIndexEntry,
} from "./build.ts";

const siteDir = import.meta.dir;
const repoRoot = join(siteDir, "..");
const distDir = join(siteDir, "dist");
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("site/build.ts 多页官网与文档站构建", () => {
  const result = build();

  test("生成全部预期路由与根路径 latest.json", () => {
    const expectedFiles = [
      "index.html",
      "latest.json",
      "windows-update.json",
      "assets/signal.svg",
      "assets/reel-day.webp",
      "assets/reel-night.webp",
      "assets/tape.webp",
      "assets/fold.webp",
      "robots.txt",
      "llms.txt",
      "llms-full.txt",
      "en/llms.txt",
      "en/llms-full.txt",
      "zh/llms.txt",
      "zh/llms-full.txt",
      "en/index.html",
      "zh/index.html",
      "en/download/index.html",
      "zh/download/index.html",
      "en/docs/index.html",
      "zh/docs/index.html",
      "en/docs/search-index.json",
      "zh/docs/search-index.json",
      ...DOCS.flatMap((doc) => [
        `en/docs/${doc.slug}/index.html`,
        `zh/docs/${doc.slug}/index.html`,
        `en/docs/${doc.slug}.md`,
        `zh/docs/${doc.slug}.md`,
      ]),
    ];

    for (const rel of expectedFiles) {
      expect(existsSync(join(distDir, rel))).toBe(true);
    }
    for (const path of ["zh/", "zh/download/", "zh/docs/", "zh/docs/trial-guide/"]) {
      const content = readFileSync(join(distDir, path, "index.html"), "utf8");
      const mark = content.match(/class="brand-mark" src="([^"]*signal\.svg)"/)?.[1];
      expect(mark && join(distDir, path, mark)).toBe(join(distDir, "assets/signal.svg"));
    }

    expect(readFileSync(join(distDir, "latest.json"), "utf8")).toBe(
      readFileSync(join(siteDir, "src/latest.json"), "utf8"),
    );
    expect(result.docCount).toBe(14);
    // 根跳转页、404 页，加上中英文的首页、下载页、文档首页和每篇文档。
    expect(result.pages.length).toBe(2 + 2 * (1 + 1 + 1 + DOCS.length));
  });

  test("不存在的地址有 404 页：按地址前缀选语言，链接都用绝对路径", () => {
    // 回归：线上曾经没有 404.html，Cloudflare Pages 把错链当单页应用回退，返回 200 并悄悄跳回首页。
    const html = readFileSync(join(distDir, "404.html"), "utf8");
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain('path.startsWith("/zh/")');
    for (const href of ["/zh/", "/zh/docs/", "/zh/download/", "/en/", "/en/docs/", "/en/download/", "/assets/favicon.ico"]) {
      expect(html).toContain(`href="${href}"`);
    }
    expect(html).not.toMatch(/(?:href|src)="(?!\/|https?:)/);
  });

  test("根路径 index.html 的 JS 语言分流保留 query/hash，静态无 JS 回落指向 en/", () => {
    const rootHtml = readFileSync(join(distDir, "index.html"), "utf8");
    // JS 语言分流分支（保留 search 与 hash）
    expect(rootHtml).toContain('localStorage.getItem("tacit-lang")');
    expect(rootHtml).toContain("navigator.languages");
    expect(rootHtml).toContain('primary.startsWith("zh")');
    expect(rootHtml).toContain("location.replace(target + location.search + location.hash)");
    // 静态无 JS 回落（纯静态 HTML 仅跳转至默认英文首页，不拼接 query/hash）
    expect(rootHtml).toContain('<html lang="zh-CN">');
    const titles = ["zh", "en"].map(lang => {
      const home = readFileSync(join(distDir, lang, "index.html"), "utf8");
      return home.match(/<title>Tacit \| ([^<]+)<\/title>/)![1];
    });
    expect(rootHtml).toContain(`<title>Tacit | ${titles.join(" | ")}</title>`);
    expect(rootHtml).toContain('<meta property="og:image" content="https://tacit.jinso.top/assets/og-cover.png">');
    expect(rootHtml).toContain('<meta http-equiv="refresh" content="0; url=en/">');
    expect(rootHtml).toContain('<link rel="canonical" href="https://tacit.jinso.top/en/">');
    expect(rootHtml).toContain('<link rel="alternate" hreflang="en" href="https://tacit.jinso.top/en/">');
    expect(rootHtml).toContain('<link rel="alternate" hreflang="zh-CN" href="https://tacit.jinso.top/zh/">');
    expect(rootHtml).toContain('<link rel="alternate" hreflang="x-default" href="https://tacit.jinso.top/en/">');
    expect(rootHtml).toContain('href="en/"');
    expect(rootHtml).toContain('href="zh/"');
  });

  test("顶栏标明目标语言、保留主题开关并切到同一页", () => {
    const checks: Array<{ file: string; altHref: string; switchLang: string }> = [
      { file: "en/index.html", altHref: "../zh/", switchLang: "zh" },
      { file: "zh/index.html", altHref: "../en/", switchLang: "en" },
      { file: "en/download/index.html", altHref: "../../zh/download/", switchLang: "zh" },
      { file: "zh/download/index.html", altHref: "../../en/download/", switchLang: "en" },
      { file: "en/docs/index.html", altHref: "../../zh/docs/", switchLang: "zh" },
      { file: "zh/docs/index.html", altHref: "../../en/docs/", switchLang: "en" },
      { file: "en/docs/troubleshooting/index.html", altHref: "../../../zh/docs/troubleshooting/", switchLang: "zh" },
      { file: "zh/docs/troubleshooting/index.html", altHref: "../../../en/docs/troubleshooting/", switchLang: "en" },
    ];

    for (const { file, altHref, switchLang } of checks) {
      const html = readFileSync(join(distDir, file), "utf8");
      expect(html).not.toContain("language-notice");
      expect(html).toContain(`href="${altHref}"`);
      expect(html).toContain(`data-lang-switch="${switchLang}"`);
      const switcher = html.match(/<a [^>]*data-lang-switch="[^"]+"[^>]*>(.*?)<\/a>/)?.[1];
      expect(switcher).toBe(switchLang === "zh" ? "中文" : "EN");
      expect(html).toContain('href="#src-sun"');
      expect(html).toContain('href="#src-moon"');
      expect(html).not.toMatch(/fonts\.googleapis\.com|cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare/i);
    }
  });

  test("首页首屏直达两端安装包，收尾按设备提供下载与站内帮助", () => {
    for (const locale of ["en", "zh"] as const) {
      const html = readFileSync(join(distDir, `${locale}/index.html`), "utf8");
      const intro = html.split('id="hero-title"')[1]!.split("</header>")[0]!;
      const versions = readReleaseVersions(repoRoot);
      expect(intro).toContain(`href="${versions.mac.download}"`);
      expect(intro).toContain(`href="${versions.android.download}"`);
      expect(html).toContain("data-platform-single");
      expect(html).not.toContain('data-platform-target="windows"');
      expect(html).toContain('data-platform-cta="mac"');
      expect(html).toContain('data-platform-cta="android"');
      expect(html).toContain('data-platform-cta="other"');
      expect(html).toContain('href="download/"');
      expect(html).toContain('href="docs/faq/"');
      expect(html).toContain('href="download/#download-open"');
      expect(html).not.toContain("https://github.com/JinSooo/tacit/blob/main/docs/server-deployment.md");
    }
  });

  test("独立下载页从实时版本源派生 Mac、Android、Docker 链接与文件名", () => {
    const versions = readReleaseVersions(repoRoot);
    for (const locale of ["en", "zh"] as const) {
      const html = readFileSync(join(distDir, `${locale}/download/index.html`), "utf8");
      expect(html).toContain(`data-platform-target="windows" href="${versions.windows.download}"`);
      expect(html).toContain(`Tacit-${versions.windows.version}-setup.exe`);
      expect(html).toContain('href="../docs/windows/"');
      expect(html).toContain(`href="${versions.mac.download}"`);
      expect(versions.mac.download).toBe(`https://github.com/JinSooo/tacit/releases/download/mac-v${versions.mac.version}/Tacit-${versions.mac.version}.dmg`);
      expect(html).toContain(`Tacit-${versions.mac.version}.dmg`);
      expect(html).toContain(`href="${versions.android.download}"`);
      expect(html).not.toContain(`href="${versions.mac.url}"`);
      expect(html).toContain(`Tacit-${versions.android.version}.apk`);
      expect(html).toContain(`v${versions.hub.version}</p>`);
      expect(html).toContain('href="../docs/trial-guide/"');
      expect(html).toContain('href="../docs/server-deployment/"');
      expect(html).toContain('href="https://github.com/JinSooo/tacit/releases"');
      expect(html).toContain('aria-current="page"');
      expect(html).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    }
  });

  test("两种语言的手机下载入口都能找到电脑配对步骤和随站发布的连接图", () => {
    for (const [locale, optionalPairing, pairAnchor, phoneAnchor] of [["en", "Connect to a computer (optional)", "pair-your-phone", "use-android-on-its-own"], ["zh", "连接电脑（可选）", "配对手机", "手机单独使用"]] as const) {
      const download = readFileSync(join(distDir, locale, "download/index.html"), "utf8");
      const phone = download.split('id="download-android"')[1]!.split("</article>")[0]!;
      expect(phone).toContain(optionalPairing);
      expect(phone).toContain(`href="../docs/android-and-sync/#${pairAnchor}"`);
      const home = readFileSync(join(distDir, locale, "index.html"), "utf8");
      expect(home).toContain(`href="docs/android-and-sync/#${phoneAnchor}"`);
      const guide = readFileSync(join(distDir, locale, "docs/android-and-sync/index.html"), "utf8");
      const faq = readFileSync(join(distDir, locale, "docs/faq/index.html"), "utf8");
      const labels = readFileSync(join(import.meta.dir, "..", "android/app/src/main/res", locale === "en" ? "values" : "values-zh", "strings.xml"), "utf8");
      const phoneSummaries = /<string name="ai_summaries">([^<]+)<\/string>/.exec(labels)![1];
      expect(faq).toContain(phoneSummaries);
      expect(guide).toContain(phoneSummaries);
      expect(guide).toContain('src="../../../assets/sync-routes.svg"');
      expect(existsSync(join(distDir, "assets/sync-routes.svg"))).toBe(true);
      const markdown = readFileSync(join(distDir, locale, "docs/android-and-sync.md"), "utf8");
      expect(markdown).toContain("https://tacit.jinso.top/assets/sync-routes.svg");
    }
  });

  test("publishes product screenshots from repository-relative guide images", () => {
    for (const locale of ["en", "zh"] as const) {
      const screenshots = {
        "trial-guide": [`mac-setup-${locale}-light`],
        "ai-tools-and-models": [`mac-ai-settings-${locale}-light`],
        "timeline-and-projects": ["mac-timeline-expanded", "mac-day-records", "mac-project", "mac-search"]
          .map((name) => `${name}-${locale}-light`),
      };
      for (const [slug, names] of Object.entries(screenshots)) {
        const html = readFileSync(join(distDir, locale, "docs", slug, "index.html"), "utf8");
        const markdown = readFileSync(join(distDir, locale, "docs", `${slug}.md`), "utf8");
        for (const name of names) {
          const asset = `assets/product/${name}.png`;
          expect(html).toContain(`src="../../../${asset}"`);
          expect(markdown).toContain(`https://tacit.jinso.top/${asset}`);
          expect(existsSync(join(distDir, asset))).toBe(true);
        }
      }
    }
  });

  test("Sparkle sends users crossing the Mac signing change to the manual upgrade instructions", () => {
    const versions = readReleaseVersions(repoRoot);
    const entry = { version: "0.8.1", length: 1024, edSignature: "example" };
    const mac = { version: entry.version, tag: "mac-v0.8.1", url: "https://example.org/release", download: "https://example.org/Tacit.dmg" };
    const feed = renderAppcast(entry, { ...versions, mac });
    expect(feed).toContain(`<link>${mac.url}</link>`);
    expect(feed).toMatch(/<sparkle:informationalUpdate>\s*<sparkle:belowVersion>0\.8\.0<\/sparkle:belowVersion>\s*<\/sparkle:informationalUpdate>/);
    expect(feed).toContain(`<enclosure url="${mac.download}"`);
    expect(renderAppcast({ ...entry, version: "0.7.10" }, versions)).not.toContain("<sparkle:informationalUpdate>");
  });

  test("a stale or unsigned Windows feed cannot accompany a new download", () => {
    const versions = readReleaseVersions(repoRoot);
    const entry = { signature: "fixture", url: versions.windows.download };
    const source = (v: string, item = entry) => JSON.stringify({ version: v, platforms: { "windows-x86_64": item } });
    const version = versions.windows.version;
    expect(() => validateWindowsUpdate(source(version), versions)).not.toThrow();
    for (const invalid of [source("previous"), source(version, { ...entry, signature: " " }),
      source(version, { ...entry, url: "https://example.org/Tacit-old.exe" })]) {
      expect(() => validateWindowsUpdate(invalid, versions)).toThrow("windows-update.json");
    }
  });

  test("a new source version cannot publish a download or container before its release", () => {
    const root = mkdtempSync(join(tmpdir(), "tacit-site-pending-"));
    tempDirs.push(root);
    mkdirSync(join(root, "site/src"), { recursive: true });
    mkdirSync(join(root, "android/app"), { recursive: true });
    writeFileSync(join(root, "package.json"), '{"version":"8.1.0"}');
    writeFileSync(join(root, "android/app/build.gradle.kts"), 'versionName = "7.1.0"');
    const feed = {
      mac: { version: "8.0.0", url: "https://github.com/JinSooo/tacit/releases/tag/mac-v8.0.0" },
      android: { version: "7.0.0", apk: "https://github.com/JinSooo/tacit/releases/download/android-v7.0.0/Tacit-7.0.0.apk",
        sha256: "a".repeat(64), mirrors: ["https://example.org/Tacit-7.0.0.apk"] },
      windows: { version: "6.0.0" },
    };
    const path = join(root, "site/src/latest.json");
    writeFileSync(path, JSON.stringify(feed));
    const versions = readReleaseVersions(root);
    expect(versions.android.download).toEndWith("/android-v7.0.0/Tacit-7.0.0.apk");
    expect(versions.android.mirror).toBe(feed.android.mirrors[0]);
    expect(versions.hub.version).toBe(feed.mac.version);
    expect(versions.summary).toBe("Mac v8.0.0 · Windows v6.0.0 · Android v7.0.0");
    for (const locale of ["zh", "en"] as const) {
      const page = readFileSync(join(siteDir, "src", locale, "download.html"), "utf8");
      const html = applyDownloadTokens(page, versions, locale);
      expect(html).toContain(versions.android.download);
      expect(html).toContain(feed.android.mirrors[0]!);
      expect(html).not.toMatch(/(?:7|8)\.1\.0/);
    }
    writeFileSync(path, JSON.stringify({ ...feed, android: { ...feed.android, apk: "https://example.org/Tacit-7.1.0.apk" } }));
    expect(() => readReleaseVersions(root)).toThrow("Android");
    writeFileSync(path, JSON.stringify({ ...feed, android: undefined }));
    expect(() => readReleaseVersions(root)).toThrow("Android");
  });

  test("rejects mismatched mirrors and unusable Android updates before publishing", () => {
    const root = mkdtempSync(join(tmpdir(), "tacit-release-inconsistent-"));
    tempDirs.push(root);
    mkdirSync(join(root, "site/src"), { recursive: true });
    const original = JSON.parse(readFileSync(join(repoRoot, "site/src/latest.json"), "utf8"));
    const path = join(root, "site/src/latest.json");
    for (const [platform, change] of [
      ["mac", { mirrors: [original.android.apk] }],
      ["windows", { mirrors: ["https://example.org/windows/Tacit-9.9.9-setup.exe"] }],
      ["android", { mirrors: [original.android.apk, "https://other.example/Tacit-0.0.1.apk"] }],
      ["mac", { mirrors: [`https://www.modelscope.cn/models/example/tools/resolve/master/android/Tacit-${original.mac.version}.dmg`] }],
      ["android", { apk: undefined }], ["android", { sha256: undefined }], ["android", { sha256: "1234" }],
    ] as const) {
      writeFileSync(path, JSON.stringify({ ...original, [platform]: { ...original[platform], ...change } }));
      expect(() => readReleaseVersions(root)).toThrow("latest.json");
    }
  });

  test("the download page links the first published mirror for each current installer", () => {
    const root = mkdtempSync(join(tmpdir(), "tacit-site-mirrors-"));
    tempDirs.push(root);
    mkdirSync(join(root, "site/src"), { recursive: true });
    const original = readReleaseVersions(repoRoot);
    const mac = `https://mirror.example.com/Tacit-${original.mac.version}.dmg?x=$&y=2`;
    const android = `https://mirror.example.com/Tacit-${original.android.version}.apk`;
    const windows = `https://mirror.example.com/Tacit-${original.windows.version}-setup.exe`;
    const feed = {
      mac: { version: original.mac.version, url: original.mac.url, mirrors: [mac, `https://example.com/unused/Tacit-${original.mac.version}.dmg`] },
      android: { version: original.android.version, apk: original.android.download, sha256: "a".repeat(64), mirrors: [android] },
      windows: { version: original.windows.version, mirrors: [windows] },
    };
    const feedPath = join(root, "site/src/latest.json");
    writeFileSync(feedPath, JSON.stringify(feed));
    for (const [locale, label] of [["en", "ModelScope mirror"], ["zh", "国内下载"]] as const) {
      const template = readFileSync(join(siteDir, "src", locale, "download.html"), "utf8");
      const html = applyDownloadTokens(template, readReleaseVersions(root), locale);
      for (const [platform, url] of [["Mac", mac], ["Android", android], ["Windows", windows]] as const) {
        const name = locale === "zh" ? `${label} · ${platform} 版（魔搭）` : `${label} for ${platform} (China)`;
        expect(html).toContain(`<a class="link" href="${url.replace("&", "&amp;")}" aria-label="${name}">${label}</a>`);
      }
      expect(html).not.toContain("example.com/unused/");
    }
    writeFileSync(feedPath, JSON.stringify({
      ...feed, mac: { ...feed.mac, mirrors: [] }, android: { ...feed.android, mirrors: [] },
      windows: { version: original.windows.version },
    }));
    const html = applyDownloadTokens("{{MAC_MIRROR_LINK}}{{ANDROID_MIRROR_LINK}}{{WINDOWS_MIRROR_LINK}}", readReleaseVersions(root), "zh");
    expect(html).toBe("");
  });

  test("两端版本号独立变更时 applyReleaseTokens 正确生成各自链接与摘要", () => {
    const template = "{{RELEASE_SUMMARY}}|{{MAC_RELEASE_URL}}|{{MAC_DOWNLOAD_URL}}|{{ANDROID_RELEASE_URL}}|{{ANDROID_DOWNLOAD_URL}}|{{HUB_VERSION}}";
    const rendered = applyReleaseTokens(template, {
      mac: { version: "0.8.0", tag: "mac-v0.8.0", url: "https://github.com/JinSooo/tacit/releases/tag/mac-v0.8.0",
        download: "https://github.com/JinSooo/tacit/releases/download/mac-v0.8.0/Tacit-0.8.0.dmg" },
      android: { version: "0.7.2", tag: "android-v0.7.2", url: "https://github.com/JinSooo/tacit/releases/tag/android-v0.7.2",
        download: "https://github.com/JinSooo/tacit/releases/download/android-v0.7.2/Tacit-0.7.2.apk" },
      windows: { version: "0.1.3", download: "https://example.org/test-setup.exe" },
      hub: { version: "0.8.0" },
      summary: "Mac v0.8.0 · Android v0.7.2",
    });
    expect(rendered).toBe(
      "Mac v0.8.0 · Android v0.7.2|https://github.com/JinSooo/tacit/releases/tag/mac-v0.8.0|https://github.com/JinSooo/tacit/releases/download/mac-v0.8.0/Tacit-0.8.0.dmg"
        + "|https://github.com/JinSooo/tacit/releases/tag/android-v0.7.2|https://github.com/JinSooo/tacit/releases/download/android-v0.7.2/Tacit-0.7.2.apk|0.8.0",
    );
  });

  test("文档站正确渲染 Markdown 并移除顶部注释和 GitHub 语言切换行", () => {
    const enTrial = readFileSync(join(distDir, "en/docs/trial-guide/index.html"), "utf8");
    expect(enTrial).not.toContain("<!-- source:");
    expect(enTrial).not.toContain("English | ");
    expect(enTrial).toContain('href="../troubleshooting/"');
    expect(enTrial).toContain("doc-toc");

    const zhServer = readFileSync(join(distDir, "zh/docs/server-deployment/index.html"), "utf8");
    expect(zhServer).toContain('id="7-windows-电脑docker-desktop"');
    expect(zhServer).toContain("doc-code-block");
    expect(zhServer).toContain("data-copy-code");
  });

  test("文档站生成分组导航、产品 FAQ 页面与双语搜索索引", () => {
    for (const locale of ["en", "zh"] as const) {
      const indexHtml = readFileSync(join(distDir, `${locale}/docs/index.html`), "utf8");
      for (const group of DOC_GROUPS) {
        expect(indexHtml).toContain(`id="doc-group-${group.id}"`);
        expect(indexHtml).toContain(group.title[locale].replaceAll("&", "&amp;"));
      }
      expect(indexHtml).toContain('data-doc-search');
      expect(indexHtml).toContain('data-index-url="search-index.json"');
      expect(indexHtml).toContain('id="doc-search-input"');

      const faqHtml = readFileSync(join(distDir, `${locale}/docs/faq/index.html`), "utf8");
      expect(faqHtml).toContain('data-index-url="../search-index.json"');
      expect(faqHtml).toContain('class="doc-nav-group"');
      expect(faqHtml).toContain('class="doc-toc"');

      const searchEntries = JSON.parse(
        readFileSync(join(distDir, `${locale}/docs/search-index.json`), "utf8"),
      ) as SearchIndexEntry[];
      expect(searchEntries.length).toBeGreaterThan(DOCS.length * 3);
      const indexedSlugs = new Set(searchEntries.map((entry) => entry.slug));
      for (const doc of DOCS) {
        expect(indexedSlugs.has(doc.slug)).toBe(true);
      }
      expect(searchEntries.some((entry) => entry.slug === "faq" && entry.anchor.length > 0)).toBe(true);
    }
  });

  test("生成 llms.txt、llms-full.txt、纯 Markdown 端点、robots.txt 与页面发现链接", () => {
    const rootLlms = readFileSync(join(distDir, "llms.txt"), "utf8");
    const enLlms = readFileSync(join(distDir, "en/llms.txt"), "utf8");
    const zhLlms = readFileSync(join(distDir, "zh/llms.txt"), "utf8");
    const rootFull = readFileSync(join(distDir, "llms-full.txt"), "utf8");
    const zhFull = readFileSync(join(distDir, "zh/llms-full.txt"), "utf8");
    const robots = readFileSync(join(distDir, "robots.txt"), "utf8");

    expect(rootLlms).toBe(enLlms);
    expect(rootLlms).toStartWith("# Tacit\n");
    expect(rootLlms).toContain(`Windows v${readReleaseVersions(repoRoot).windows.version}`);
    expect(rootLlms).toContain("## Optional");
    expect(zhLlms).toStartWith("# Tacit\n");
    expect(zhLlms).toContain(`Windows v${readReleaseVersions(repoRoot).windows.version}`);
    expect(zhLlms).toContain("## Optional");
    expect(zhLlms).not.toMatch(/中枢|提炼|线程|注入|档位|OCR/);

    for (const doc of DOCS) {
      expect(rootLlms).toContain(`https://tacit.jinso.top/en/docs/${doc.slug}.md`);
      expect(zhLlms).toContain(`https://tacit.jinso.top/zh/docs/${doc.slug}.md`);
      expect(rootFull).toContain(`Markdown: https://tacit.jinso.top/en/docs/${doc.slug}.md`);
      expect(zhFull).toContain(`Markdown: https://tacit.jinso.top/zh/docs/${doc.slug}.md`);

      const enMd = readFileSync(join(distDir, `en/docs/${doc.slug}.md`), "utf8");
      const zhMd = readFileSync(join(distDir, `zh/docs/${doc.slug}.md`), "utf8");
      expect(enMd).not.toContain("<!-- source:");
      expect(zhMd).not.toContain("<!-- source:");
      expect(enMd).not.toContain("English | [简体中文]");
      expect(zhMd).not.toContain("[English](");
    }

    expect(robots).toContain("Allow: /");
    expect(robots).toContain("https://tacit.jinso.top/llms.txt");

    const enFaqHtml = readFileSync(join(distDir, "en/docs/faq/index.html"), "utf8");
    expect(enFaqHtml).toContain('<link rel="alternate" type="text/plain" title="llms.txt" href="https://tacit.jinso.top/llms.txt">');
    expect(enFaqHtml).toContain('<link rel="alternate" type="text/markdown" href="https://tacit.jinso.top/en/docs/faq.md">');
    expect(enFaqHtml).toContain('href="../faq.md"');

    const zhFaqHtml = readFileSync(join(distDir, "zh/docs/faq/index.html"), "utf8");
    expect(zhFaqHtml).toContain('<link rel="alternate" type="text/plain" title="llms.txt" href="https://tacit.jinso.top/zh/llms.txt">');
    expect(zhFaqHtml).toContain('<link rel="alternate" type="text/markdown" href="https://tacit.jinso.top/zh/docs/faq.md">');
    expect(zhFaqHtml).toContain('href="../faq.md"');
  });
});

describe("文档源目录双布局兼容", () => {
  test("旧布局：docs/<slug>.md 为中文，docs/en/<slug>.md 为英文", () => {
    const dir = mkdtempSync(join(tmpdir(), "tacit-docs-legacy-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "docs/en"), { recursive: true });
    writeFileSync(join(dir, "docs/trial-guide.md"), "# 试用说明\n");
    writeFileSync(join(dir, "docs/en/trial-guide.md"), "# Trying Tacit\n");

    expect(resolveDocSource(dir, "en", "trial-guide")).toBe("docs/en/trial-guide.md");
    expect(resolveDocSource(dir, "zh", "trial-guide")).toBe("docs/trial-guide.md");
  });

  test("新布局（英文优先）：docs/<slug>.md 为英文，docs/zh/<slug>.md 为中文", () => {
    const dir = mkdtempSync(join(tmpdir(), "tacit-docs-en-first-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "docs/zh"), { recursive: true });
    writeFileSync(join(dir, "docs/trial-guide.md"), "# Trying Tacit\n");
    writeFileSync(join(dir, "docs/zh/trial-guide.md"), "# 试用说明\n");

    expect(resolveDocSource(dir, "en", "trial-guide")).toBe("docs/trial-guide.md");
    expect(resolveDocSource(dir, "zh", "trial-guide")).toBe("docs/zh/trial-guide.md");
  });
});

describe("Markdown 清洗、链接重写与渲染辅助函数", () => {
  test("stripDocPreamble 去除 source 注释与 GitHub 语言切换行", () => {
    const input = [
      "<!-- source: docs/trial-guide.md @ abc123 -->",
      "",
      "English | [简体中文](../trial-guide.md)",
      "",
      "# Trying Tacit",
      "",
      "Body text.",
    ].join("\n");
    expect(stripDocPreamble(input)).toBe("# Trying Tacit\n\nBody text.");

    const zhInput = "[English](en/trial-guide.md)\n\n# 试用说明\n\n正文。";
    expect(stripDocPreamble(zhInput)).toBe("# 试用说明\n\n正文。");
  });

  test("rewriteDocHref 正确重写站内文档路由与仓库 GitHub 链接", () => {
    expect(rewriteDocHref("troubleshooting.md", "docs/en/trial-guide.md")).toBe("../troubleshooting/");
    expect(rewriteDocHref("troubleshooting.md#sync", "docs/trial-guide.md")).toBe("../troubleshooting/#sync");
    const gitAnchor = "wechat-conversations-mac--windows-optional";
    const siteAnchor = slugifyHeading("WeChat conversations (Mac &amp; Windows, optional)");
    expect(rewriteDocHref(`sources-and-recording.md#${gitAnchor}`, "docs/windows.md"))
      .toBe(`../sources-and-recording/#${siteAnchor}`);
    expect(rewriteDocHref(`../README.md#${gitAnchor}`, "docs/windows.md")).toEndWith(`#${gitAnchor}`);
    expect(rewriteDocHref("../contracts.md#2-插件协议", "docs/en/plugins.md")).toBe(
      "https://github.com/JinSooo/tacit/blob/main/docs/contracts.md#2-插件协议",
    );
    expect(rewriteDocHref("../../examples/text-file-plugin", "docs/en/plugins.md")).toBe(
      "https://github.com/JinSooo/tacit/blob/main/examples/text-file-plugin",
    );
    expect(rewriteDocHref("../../README.md", "docs/en/installation.md")).toBe(
      "https://github.com/JinSooo/tacit/blob/main/README.md",
    );
    expect(rewriteDocHref("#7-windows-with-docker-desktop", "docs/en/server-deployment.md")).toBe(
      "#7-windows-with-docker-desktop",
    );
    expect(rewriteDocHref("https://example.com/a", "docs/en/trial-guide.md")).toBe("https://example.com/a");
  });

  test("仓库文档的片段指向真实标题或手写锚点，不把围栏里的示例当作已发布的章节", () => {
    const dir = mkdtempSync(join(tmpdir(), "tacit-docs-"));
    tempDirs.push(dir);
    const file = join(dir, "README.md");
    writeFileSync(file, [
      "# User guide", "## 把录音发给电脑", "## 把录音发给电脑", "### **Save** & play",
      "~~~md", "## Not yet published", "~~~", "<!-- <h2>Draft</h2> -->",
      '<a name="legacy"></a>', '<span id="extra"></span>',
    ].join("\n"));
    const hasSection = repositorySectionChecker(dir);
    for (const id of ["把录音发给电脑", "把录音发给电脑-1", "save--play", "legacy", "extra"]) {
      expect(hasSection(file, id)).toBe(true);
    }
    expect(hasSection(file, "not-yet-published")).toBe(false);
    expect(hasSection(file, "draft")).toBe(false);
    expect(hasSection(join(dir, "missing.md"), "user-guide")).toBe(false);
    writeFileSync(file, "## Not yet published");
    expect(repositorySectionChecker(dir)(file, "not-yet-published")).toBe(true);
  });

  test("slugifyHeading 生成与 GitHub 兼容的中英文锚点", () => {
    expect(slugifyHeading("7. Windows 电脑（Docker Desktop）")).toBe("7-windows-电脑docker-desktop");
    expect(slugifyHeading("2. Get the image and start the container")).toBe("2-get-the-image-and-start-the-container");
  });

  test("renderDocMarkdown 渲染 Alert、表格包裹、代码块复制按钮且不改写代码块内文本", () => {
    const md = [
      "# Guide",
      "",
      "## Overview",
      "",
      "> [!WARNING]",
      "> Keep your key safe.",
      "",
      "| Col | Val |",
      "| --- | --- |",
      "| A | 1 |",
      "",
      "```html",
      '<a href="troubleshooting.md">keep literal</a>',
      "```",
    ].join("\n");

    const rendered = renderDocMarkdown(md, "docs/en/trial-guide.md", "en");
    expect(rendered.title).toBe("Guide");
    expect(rendered.toc).toEqual([{ level: 2, id: "overview", text: "Overview" }]);
    expect(rendered.html).toContain('class="doc-alert doc-alert-warning"');
    expect(rendered.html).toContain("Warning");
    expect(rendered.html).toContain('class="doc-table-wrap"');
    expect(rendered.html).toContain('class="doc-code-block"');
    expect(rendered.html).toContain("data-copy-code");
    expect(rendered.html).toContain("&lt;a href=&quot;troubleshooting.md&quot;&gt;keep literal&lt;/a&gt;");

    const entries = extractSearchEntries(rendered, DOCS[0]!, "en");
    expect(entries.length).toBe(2);
    expect(entries[0]!.anchor).toBe("");
    expect(entries[1]!.anchor).toBe("overview");
    expect(entries[1]!.text).toContain("Keep your key safe.");
    expect(entries[1]!.text).not.toContain("Copy");
  });

  test("prepareDocMarkdownForLlm 清洗头部并将代码块外的相对链接改写为绝对地址", () => {
    const md = [
      "<!-- source: docs/android-and-sync.md @ abc123 -->",
      "",
      "[English](../android-and-sync.md) | 简体中文",
      "",
      "# Android 与多设备同步",
      "",
      "先看 [产品常见问题](faq.md#sync) 和 [`relay/README.md`](../../relay/README.md)，以及 [外部](https://example.com) 和 [页内](#top)。",
      "行内代码 `[不要改](faq.md)` 保持原样。",
      "",
      "```md",
      "[代码块内也不要改](faq.md)",
      "```",
    ].join("\n");

    const cleaned = prepareDocMarkdownForLlm(md, "docs/zh/android-and-sync.md", "zh");
    expect(cleaned).not.toContain("<!-- source:");
    expect(cleaned).not.toContain("[English]");
    expect(cleaned).toContain("[产品常见问题](https://tacit.jinso.top/zh/docs/faq.md#sync)");
    expect(cleaned).toContain("[`relay/README.md`](https://github.com/JinSooo/tacit/blob/main/relay/README.md)");
    expect(cleaned).toContain("[外部](https://example.com)");
    expect(cleaned).toContain("[页内](#top)");
    expect(cleaned).toContain("`[不要改](faq.md)`");
    expect(cleaned).toContain("[代码块内也不要改](faq.md)");
  });

  test("renderDocMarkdown 清洗原始 HTML、阻断主动内容且不对查询参数双重转义", () => {
    const md = [
      "# Security",
      "",
      "Check [query link](https://example.com/?p=1&q=2) and [bad](javascript:alert(1)).",
      "",
      "<details open><summary>Note</summary>Safe text</details>",
      "",
      '<script>window.pwned = true</script><iframe src="https://evil.example"></iframe>',
      '<a href="&#106;avascript:alert(1)" onclick="alert(1)">encoded</a>',
      '<img src="data:image/svg+xml,<svg/>" onerror="alert(1)">',
    ].join("\n");

    const rendered = renderDocMarkdown(md, "docs/en/trial-guide.md", "en");
    expect(rendered.html).toContain('href="https://example.com/?p=1&amp;q=2"');
    expect(rendered.html).not.toContain("&amp;amp;");
    expect(rendered.html).not.toContain("<script");
    expect(rendered.html).not.toContain("window.pwned");
    expect(rendered.html).not.toContain("<iframe");
    expect(rendered.html).not.toContain("<details");
    expect(rendered.html).not.toContain("<summary");
    expect(rendered.html).toContain("Safe text");
    expect(rendered.html).not.toContain("onclick");
    expect(rendered.html).not.toContain("onerror");
    expect(rendered.html).not.toContain("javascript:");
    expect(rendered.html).not.toContain("data:image");

    expect(sanitizeDocHtml('<a href="https://example.com/?a=1&amp;b=2" style="color:red">ok</a>')).toBe(
      '<a href="https://example.com/?a=1&amp;b=2">ok</a>',
    );

    // 单遍 HTML 实体解码：命名实体大小写精确匹配、不命中原型属性、字面实体不二次解码、C1 与越界数字实体合规
    const entityMd = [
      "# Entities",
      "",
      '<a href="https://example.com/?currency=&euro;&amp;c1=&#128;&amp;acc=&eacute;&amp;literal=&amp;lt;&amp;unknown=&Euro;&amp;proto=&constructor;&amp;bad=&#99999999;">link</a>',
    ].join("\n");
    const entityRendered = renderDocMarkdown(entityMd, "docs/en/trial-guide.md", "en");
    expect(entityRendered.html).toContain(
      'href="https://example.com/?currency=€&amp;c1=€&amp;acc=é&amp;literal=&amp;lt;&amp;unknown=&amp;Euro;&amp;proto=&amp;constructor;&amp;bad=\ufffd"',
    );
    expect(entityRendered.html).not.toContain("function Object");
    expect(entityRendered.html).not.toContain("&amp;euro;");
    expect(entityRendered.html).not.toContain("literal=<");

    expect(() =>
      auditHtmlPage("en/docs/test/index.html", '<div class="doc-prose"><script>1</script></div>'),
    ).toThrow(/禁止的标签/);
    expect(() =>
      auditHtmlPage("en/docs/test/index.html", '<div class="doc-prose"><a href="javascript:alert(1)">x</a></div>'),
    ).toThrow(/不安全的链接协议/);
  });
});

describe("--serve 路由解析", () => {
  test("干净路径、尾斜杠重定向、静态文件与 404 处理", () => {
    expect(resolveServeTarget("/", "", distDir)).toEqual({ kind: "file", relPath: "index.html", isHtml: true });
    expect(resolveServeTarget("/en", "", distDir)).toEqual({ kind: "redirect", location: "/en/" });
    expect(resolveServeTarget("/en/", "", distDir)).toEqual({ kind: "file", relPath: "en/index.html", isHtml: true });
    expect(resolveServeTarget("/zh", "?ref=1", distDir)).toEqual({ kind: "redirect", location: "/zh/?ref=1" });
    expect(resolveServeTarget("/zh/", "", distDir)).toEqual({ kind: "file", relPath: "zh/index.html", isHtml: true });
    expect(resolveServeTarget("/en/download", "", distDir)).toEqual({ kind: "redirect", location: "/en/download/" });
    expect(resolveServeTarget("/en/download/", "", distDir)).toEqual({
      kind: "file",
      relPath: "en/download/index.html",
      isHtml: true,
    });
    expect(resolveServeTarget("/en/docs", "", distDir)).toEqual({ kind: "redirect", location: "/en/docs/" });
    expect(resolveServeTarget("/en/docs/troubleshooting", "", distDir)).toEqual({
      kind: "redirect",
      location: "/en/docs/troubleshooting/",
    });
    expect(resolveServeTarget("/en/docs/troubleshooting/", "", distDir)).toEqual({
      kind: "file",
      relPath: "en/docs/troubleshooting/index.html",
      isHtml: true,
    });
    expect(resolveServeTarget("/zh/docs/search-index.json", "", distDir)).toEqual({
      kind: "file",
      relPath: "zh/docs/search-index.json",
      isHtml: false,
    });
    expect(resolveServeTarget("/llms.txt", "", distDir)).toEqual({
      kind: "file",
      relPath: "llms.txt",
      isHtml: false,
    });
    expect(resolveServeTarget("/zh/llms-full.txt", "", distDir)).toEqual({
      kind: "file",
      relPath: "zh/llms-full.txt",
      isHtml: false,
    });
    expect(resolveServeTarget("/zh/docs/faq.md", "", distDir)).toEqual({
      kind: "file",
      relPath: "zh/docs/faq.md",
      isHtml: false,
    });
    expect(contentTypeForPath("zh/llms.txt")).toBe("text/plain; charset=utf-8");
    expect(contentTypeForPath("zh/docs/faq.md")).toBe("text/markdown; charset=utf-8");
    expect(resolveServeTarget("/latest.json", "", distDir)).toEqual({
      kind: "file",
      relPath: "latest.json",
      isHtml: false,
    });
    expect(resolveServeTarget("/../package.json", "", distDir)).toEqual({ kind: "not-found" });
    expect(resolveServeTarget("/does-not-exist/", "", distDir)).toEqual({ kind: "not-found" });
  });
});

describe("发布页与文档的用户路径", () => {
  for (const lang of ["zh", "en"] as const) {
    const page = (path: string) => readFileSync(join(distDir, lang, path, "index.html"), "utf8");

    test(`${lang} — 部署命令与面板文件使用同一套地址和版本，未通过校验时不复制旧命令`, async () => {
      const window = new Window({
        url: `https://example.test/${lang}/docs/server-deployment/`,
        settings: { disableCSSFileLoading: true, disableJavaScriptFileLoading: true, enableImageFileLoading: false },
      });
      try {
        const { document } = window;
        document.write(page("docs/server-deployment").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ""));
        document.close();
        const copies: string[] = [], downloads: string[] = [];
        let blob: Blob | undefined, denied = false;
        const clipboard = { async writeText(value: string) {
          if (denied) throw new Error("denied");
          copies.push(value);
        } };
        window.HTMLAnchorElement.prototype.click = function () { downloads.push(this.download); };
        const url = { createObjectURL(value: Blob) { blob = value; return "blob:test"; }, revokeObjectURL() {} };
        const code = readFileSync(join(siteDir, "src/scripts/server-setup.js"), "utf8");
        new Function("document", "navigator", "URL", "setTimeout", "clearTimeout", code)(
          document, { clipboard }, url, window.setTimeout.bind(window), window.clearTimeout.bind(window),
        );
        const setup = document.getElementById("deploy")!;
        expect(setup.querySelector("[data-controls]")!.hasAttribute("hidden")).toBe(false);
        expect(document.querySelector('.doc-toc a[href="#deploy"]')?.textContent).toBe(setup.querySelector("h2")!.textContent);
        const [address, zone] = setup.querySelectorAll("input");
        const submit = () => setup.querySelector("form")!.dispatchEvent(new window.Event("submit", { cancelable: true }));
        const download = () => setup.querySelector("[data-compose-download]")!.dispatchEvent(new window.Event("click"));
        const preview = setup.querySelector("[data-command]")!;
        const invite = setup.querySelector("[data-invite]")!;
        address!.value = "http://100.64.1.9:51230/";
        zone!.value = "Europe/Paris";
        submit();
        download();
        expect(downloads).toEqual(["tacit-server.yaml"]);
        const yaml = await blob!.text();
        expect(copies[0]).not.toContain("\n");
        expect(Buffer.byteLength(copies[0]!)).toBeLessThan(4000);
        expect(copies[0]).toContain("--force-recreate --wait");
        if (process.platform !== "win32") {
          // The shell must feed Compose the exact downloaded bytes, even with
          // nested quotes. Keep Docker and all other executables out of PATH.
          const script = 'docker() { if [ "$1" = compose ]; then /bin/cat; fi; }\n' + copies[0];
          const result = Bun.spawnSync(["/bin/sh", "-c", script], { env: { PATH: "/nonexistent" } });
          expect(result.exitCode).toBe(0);
          expect(result.stdout.toString()).toBe(yaml);
        }
        expect(yaml).not.toContain("${");
        const { hub, prepare } = (Bun.YAML.parse(yaml) as { services: Record<string, {
          ports: string[]; image: string; environment: Record<string, string>;
        }> }).services;
        expect(hub!.image).toBe("ghcr.io/jinsooo/tacit-hub:" + readReleaseVersions(repoRoot).hub.version);
        expect(prepare!.image).toBe(hub!.image);
        expect(hub!.ports).toEqual(["100.64.1.9:51230:47824"]);
        expect(hub!.environment.TACIT_LANGUAGE).toBe(lang);
        expect(hub!.environment.TZ).toBe("Europe/Paris");
        expect(prepare!.environment.TZ).toBe(hub!.environment.TZ);
        expect(copies[0]).toContain("&& docker exec tacit-hub bun hub/src/cli.ts pair --role admin --address http://100.64.1.9:51230");
        setup.querySelector("select")!.value = "ps";
        submit();
        expect(copies[1]).toContain("@'\n" + yaml + "'@ | docker compose");
        expect(copies[1]).toContain("if (-not $?) { throw 'docker compose up failed' }\n" + invite.querySelector("pre code")!.textContent);
        for (const invalid of ["", "0.0.0.0", "8.8.8.8", "172.32.0.1", "10.00.0.1", "10.1.1.1:22", "10.0.0.1:65536", "10.0.0.1; echo bad"]) {
          address!.value = invalid;
          submit();
          download();
          expect(setup.querySelector('[aria-invalid="true"]')?.id).toBe("deploy-address");
          expect(preview.textContent).not.toContain("docker compose");
          expect(invite.textContent).not.toContain("docker exec");
        }
        address!.value = "192.168.2.4";
        zone!.value = "UTC\u0024(bad)";
        submit();
        expect(document.activeElement?.id).toBe("deploy-zone");
        expect(copies).toHaveLength(2);
        expect(downloads).toHaveLength(1);
        zone!.value = "Asia/Shanghai";
        download();
        expect(await blob!.text()).toContain("192.168.2.4:47824:47824");
        expect(setup.querySelector('[role="status"]')!.textContent).toContain("192.168.2.4:47824");
        expect(invite.querySelector("pre code")!.textContent).toEndWith("--address http://192.168.2.4:47824");
        invite.querySelector("button")!.click();
        expect(copies[2]).toEndWith("--address http://192.168.2.4:47824");
        denied = true;
        submit();
        await Promise.resolve();
        expect(preview.hasAttribute("open")).toBe(true);
        expect(document.activeElement?.tagName).toBe("PRE");
        expect(document.getSelection()?.toString()).toBe(preview.querySelector("code")!.textContent);
        expect(document.getSelection()?.toString()).toContain("--address http://192.168.2.4:47824");
        invite.querySelector("button")!.click();
        await Promise.resolve();
        expect(document.getSelection()?.toString()).toBe(copies[2]!);
      } finally {
        await window.happyDOM.close();
      }
    });

    test(`${lang} — 浏览器后退回到打开原话或补写的那条结果，保留搜索词`, async () => {
      const url = `https://example.test/${lang}/`;
      const window = new Window({
        url: url + "#find",
        settings: { disableCSSFileLoading: true, disableJavaScriptFileLoading: true, enableImageFileLoading: false },
      });
      const { document } = window;
      const errors: string[] = [];
      window.addEventListener("error", event => {
        errors.push(event instanceof window.ErrorEvent ? event.message : event.type);
        event.preventDefault();
      });
      try {
        // Only run the local example controller. The browser follows fragment links
        // after the click handler and traverses the previous URL on Back.
        document.write(page("").replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ""));
        document.close();
        const code = readFileSync(join(siteDir, "src/scripts/home.js"), "utf8");
        new Function("window", `
          const { document, navigator, history, location, IntersectionObserver, Event,
            NodeFilter, CSS, Range, Highlight, innerHeight } = window;
          const matchMedia = window.matchMedia.bind(window);
          ${code}`)(window);
        const navigate = (hash: string) => {
          window.happyDOM.setURL(url + hash);
          window.dispatchEvent(new window.Event("hashchange"));
        };
        const field = document.getElementById("app-search")!.querySelector("input")!;
        const query = lang === "zh" ? "字幕" : "captions";
        field.value = query;
        field.dispatchEvent(new window.Event("input"));
        for (const href of ["#line-1523", "#note-1702"]) {
          const result = document.querySelector(`#app-search a[href="${href}"]`)!;
          result.dispatchEvent(new window.Event("click", { bubbles: true, cancelable: true }));
          navigate(href);
          expect(document.activeElement?.id).toBe(href.slice(1));
          const state = window.history.state;
          navigate("#find");
          expect(errors).toEqual([]);
          expect(document.activeElement === result).toBe(true);
          expect(field.value).toBe(query);
          expect(document.getElementById("app-tab-search")?.getAttribute("aria-selected")).toBe("true");
          // Forward restores the fragment's state without firing another click.
          // Tabs do not add history entries. Changing tabs between Back and
          // Forward must not leave the original result in a hidden panel.
          document.getElementById("app-tab-tide")!.dispatchEvent(new window.Event("click", { bubbles: true }));
          expect(document.getElementById("app-tab-tide")?.getAttribute("aria-selected")).toBe("true");
          window.history.replaceState(state, "", href);
          navigate(href);
          expect(document.activeElement?.id).toBe(href.slice(1));
          document.activeElement!.dispatchEvent(new window.KeyboardEvent("keydown", {
            key: "Escape", bubbles: true, cancelable: true,
          }));
          expect(window.location.hash).toBe("#find");
          expect(document.getElementById("app-tab-search")?.getAttribute("aria-selected")).toBe("true");
          expect(document.activeElement === result).toBe(true);
          expect(errors).toEqual([]);
        }
      } finally {
        await window.happyDOM.close();
      }
    });

    test(`${lang} — 入门页可直达三端与配对，换机用户在开始记录前能找到恢复入口`, () => {
      const isZh = lang === "zh";
      const paths: string[] = [];
      new HTMLRewriter().on(".doc-start a", {
        element(el) { paths.push(decodeURIComponent(el.getAttribute("href") ?? "")); },
      }).transform(page("docs"));
      expect(paths).toHaveLength(4);
      for (const path of ["trial-guide/", "windows/", ...(
        isZh ? ["手机单独使用", "配对手机"] : ["use-android-on-its-own", "pair-your-phone"]
      ).map(anchor => `android-and-sync/#${anchor}`)]) {
        expect(paths).toContain(path);
      }
      const restore = isZh ? "从备份恢复" : "Restore from backup";
      const start = isZh ? "开始记录" : "Start recording";
      for (const slug of ["trial-guide", "windows"]) {
        let body = "";
        new HTMLRewriter().on("article strong", {
          text(chunk) { body += chunk.text; },
        }).transform(page(`docs/${slug}`));
        expect(body.indexOf(restore)).toBeGreaterThanOrEqual(0);
        expect(body.indexOf(start)).toBeGreaterThan(body.indexOf(restore));
      }
    });

    test(`${lang} — 手机访谈可在三端实屏查看，桌面图片保留放大镜所用的原尺寸`, () => {
      const home = page("");
      for (const [device, scene, width, height] of [
        ["mac", "mac-timeline-expanded", 2400, 1640],
        ["windows", "windows-voice", 2400, 1640],
        ["android", "android-interview", 1080, 2400],
      ] as const) {
        const images: string[] = [];
        new HTMLRewriter().on(`#only-${device} picture > *`, {
          element(el) { images.push(el.getAttribute("src") ?? el.getAttribute("srcset") ?? ""); },
        }).transform(home);
        for (const theme of ["light", "dark"]) {
          const asset = `assets/film/${scene}-${lang}-${theme}.png`;
          expect(images).toContain(`../${asset}`);
          const png = readFileSync(join(distDir, asset));
          expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([width, height]);
        }
      }
    });

    test(`${lang} — 首页和 README 能回到短片中的模型对比与访谈原话`, () => {
      const home = page("");
      const readme = readFileSync(join(repoRoot, lang === "zh" ? "README.md" : "README.en.md"), "utf8");
      expect(readme).toContain(`href="https://tacit.jinso.top/${lang}/#film"`);
      expect(home).toContain('href="#film"');
      const player = home.match(/<video\b[^>]*>/)?.[0];
      expect(player).toContain(`poster="../assets/film/tacit-${lang}.jpg"`);
      expect(player).toContain(`src="../assets/film/tacit-${lang}.mp4"`);
      const text = (selector: string) => {
        const rows: string[] = [];
        new HTMLRewriter().on(selector, {
          element() { rows.push(""); },
          text(chunk) { rows[rows.length - 1] += chunk.text.replace(/\s/g, ""); },
        }).transform(home);
        return rows;
      };

      const matches = demo.activities.filter(activity => activity.recordIds.some(id => demo.search.records.includes(id)));
      // The wave can surface any utterance, including later lines of the same recording.
      const sources = matches.filter(activity => activity.kind !== "note");
      const lines = sources.flatMap(activity => activity.lines).sort((a, b) => a.time.localeCompare(b.time));
      expect(text("#source time")).toEqual(lines.map(line => (lang === "zh" ? "12月13日" : "Dec13") + line.time));
      expect(text("#source blockquote")).toEqual(lines.map(line => line.text[lang].replace(/\s/g, "")));
      for (const source of sources) expect(readme).toContain(source.lines[0]!.text[lang]);

      // A valid anchor can still lead to the wrong sentence. Exercise the same
      // references used when a search matches a later line of a recording.
      const groups: string[][] = [];
      const links = new Map<string, string>();
      new HTMLRewriter()
        .on("#app-search li", {
          element(row) { groups.push((row.getAttribute("data-lines") ?? "").split(" ")); },
        })
        .on("#source a.source", {
          element(link) { links.set(link.getAttribute("id") ?? "", link.getAttribute("href") ?? ""); },
        })
        .transform(home);
      const newest = [...matches].sort((a, b) => b.lines[0]!.time.localeCompare(a.lines[0]!.time));
      expect(groups).toEqual(newest.map(activity => activity.kind === "note"
        ? ["note"] : activity.lines.map(line => line.time.replaceAll(":", ""))));
      for (const line of lines) {
        const key = line.time.replaceAll(":", "");
        const quote = line.text[lang].replace(/\s/g, "");
        expect(text(`#quote-${key}`)).toEqual([quote]);
        const target = links.get(`when-${key}`);
        expect(target).toMatch(/^#[a-z0-9-]+$/);
        const original = text(target!);
        expect(original).toHaveLength(1);
        expect(original[0]).toContain(line.time);
        expect(original[0]).toEndWith(quote);
      }

      // Search and timeline also include the note about the next test.
      const records = matches.map(activity => activity.lines[0]!).sort((a, b) => a.time.localeCompare(b.time));
      const times = records.map(line => line.time);
      const quotes = records.map(line => line.text[lang].replace(/\s/g, ""));
      expect(text("#app-timeline li")).toEqual(quotes.map((quote, i) => times[i] + quote).reverse());
      expect(text("main.home").join("")).not.toMatch(/微信|WeChat|上次怎么定的/);

      const keyword = text("#app-search h3")[0]!;
      const hits = text("#app-search li");
      const evidence = [...text("#ai blockquote p"), ...text("#agents blockquote p")];
      expect(keyword).toBe(demo.search.query[lang]);
      expect(hits).toHaveLength(quotes.filter(quote => quote.includes(keyword)).length);
      // The suggestions must still work when the film changes. Count a recording
      // only once, including when the word first appears in a later sentence.
      const suggestions = text("#find .interactive-hint button");
      expect(suggestions[0]).toBe(keyword);
      // The homepage trial starts with the interview so a first click lands
      // on an exchange with context, not the one-line note from the film.
      const interview = sources.find(source => source.kind === "audio")!;
      const trial = suggestions[1]!;
      expect(text(`.try-search[data-query="${trial}"][href="#find"]`)).toHaveLength(1);
      expect(interview.lines[0]!.text[lang].toLowerCase()).toContain(trial.toLowerCase());
      expect(text("#agents blockquote p")).toEqual(interview.lines.map(line =>
        expect.stringContaining(line.text[lang].replace(/\s/g, ""))));
      const counts = suggestions.map(term => matches.filter(activity =>
        activity.lines.some(line => line.text[lang].toLowerCase().includes(term.toLowerCase()))).length);
      expect(counts).toEqual([3, 2, 1]);
      expect(evidence).toHaveLength(lines.length);
      for (const [i, line] of lines.entries()) {
        expect(evidence[i]).toContain(line.time);
        expect(evidence[i]).toEndWith(line.text[lang].replace(/\s/g, ""));
      }
      for (const [i, quote] of quotes.entries()) {
        const atTime = (item: string) => item.includes(times[i]!);
        if (quote.includes(keyword)) expect(hits.find(atTime)).toEndWith(quote);
      }
    });

    test(`${lang} — 升级操作不能跳到维护者发布流程`, () => {
      const anchor = lang === "zh" ? "如何升级" : "how-to-update";
      const download = page("download");
      for (const device of ["mac", "android"]) {
        const section = download.split(`id="download-${device}"`)[1]!.split("</article>")[0]!;
        expect(section).toContain(`href="../docs/changelog/#${anchor}"`);
      }
      expect(page("docs/trial-guide")).toContain(`href="../changelog/#${encodeURIComponent(anchor)}"`);
      const readme = readFileSync(join(repoRoot, lang === "zh" ? "README.md" : "README.en.md"), "utf8");
      expect(readme).toContain(`changelog.md#${anchor}`);
      expect(readme).not.toContain("installation.md#mac)");
    });

    test(`${lang} — 安装被拦能直接搜到解决步骤`, () => {
      const entries: SearchIndexEntry[] = JSON.parse(
        readFileSync(join(distDir, lang, "docs/search-index.json"), "utf8"),
      );
      const query = lang === "zh" ? "安装被拦" : "installation blocked";
      const article = entries.find(entry => entry.slug === "troubleshooting" &&
        entry.anchor && entry.text.toLowerCase().includes(query));
      expect(article?.text).toContain("Android");
      expect(article?.text).toContain("Mac");
      expect(article?.text).toContain("Windows");
    });

    test(`${lang} — 复制查询示例不会夹带写入请求`, () => {
      const guide = page("docs/ai-tools-and-models");
      const samples = [...guide.matchAll(/<code class="language-text">([\s\S]*?)<\/code>/g)].map(m => m[1]!.trim());
      expect(samples.some(s => s.includes(lang === "zh" ? "按省" : "province"))).toBe(true);
      const write = samples.find(s => s.includes(lang === "zh" ? "存到我的 Tacit" : "Save the key conclusions"));
      expect(write?.split("\n")).toHaveLength(1);
    });
  }
});
