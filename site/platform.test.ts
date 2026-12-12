import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dir, "src/scripts/platform.js"), "utf8");

type Visit = {
  path: string;
  languages?: string[];
  userAgent?: string;
  dark?: boolean;
  stored?: Record<string, string>;
  translatedIds?: Record<string, string>;
};

/** Runs the head script against a fake page and reports where it went and what it set. */
function visit({ path, languages = ["en-US"], userAgent = "Mozilla/5.0 (Macintosh)", dark = false, stored = {}, translatedIds = {} }: Visit) {
  const storage = new Map(Object.entries(stored));
  const attributes = new Map<string, string>();
  const listeners = new Map<string, (event: unknown) => void>();
  const window = {
    addEventListener: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
  };
  let replaced = null as string | null;
  const url = new URL(path, "https://tacit.example");
  const document = {
    documentElement: {
      classList: { add() {} },
      dataset: { translatedIds: JSON.stringify(translatedIds) },
      setAttribute: (name: string, value: string) => attributes.set(name, value),
    },
  };
  const navigator = { userAgent, languages, language: languages[0], platform: "MacIntel", maxTouchPoints: 0, webdriver: false };
  const location = {
    pathname: url.pathname,
    search: url.search,
    hash: url.hash,
    replace: (to: string) => { replaced = to; },
  };
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  };
  const matchMedia = () => ({ matches: dark });
  new Function("document", "navigator", "location", "localStorage", "matchMedia", "window", source)(
    document, navigator, location, localStorage, matchMedia, window);
  return { replaced, theme: attributes.get("data-theme") ?? null, storage, listeners };
}

describe("language follows the reader", () => {
  test("a shared English link opens in Chinese for a Chinese browser, keeping the query and section", () => {
    expect(visit({ path: "/en/docs/android-and-sync/?ref=x#pairing", languages: ["zh-CN", "en"] }).replaced)
      .toBe("/zh/docs/android-and-sync/?ref=x#pairing");
  });

  test("a cross-language link keeps the intended section even when the heading changes", () => {
    const path = "/zh/docs/trial-guide/?from=readme#" + encodeURIComponent("打开第一条记录");
    const translatedIds = { "打开第一条记录": "open-your-first-record" };
    expect(visit({ path, translatedIds }).replaced).toBe("/en/docs/trial-guide/?from=readme#open-your-first-record");
  });

  test("a Chinese link opens in English for other browsers", () => {
    expect(visit({ path: "/zh/download/", languages: ["ja-JP"] }).replaced).toBe("/en/download/");
  });

  test("a page already in the reader's language stays", () => {
    expect(visit({ path: "/zh/", languages: ["zh-TW"] }).replaced).toBeNull();
  });

  test("an explicit language switch wins over the browser", () => {
    expect(visit({ path: "/en/", languages: ["zh-CN"], stored: { "tacit-lang": "en" } }).replaced).toBeNull();
    expect(visit({ path: "/en/", languages: ["en-US"], stored: { "tacit-lang": "zh" } }).replaced).toBe("/zh/");
  });

  test("switching from a partially loaded guide preserves both the section and chosen language", () => {
    const { storage, listeners } = visit({
      path: "/en/docs/trial-guide/?ref=mail#first-record",
      translatedIds: { "first-record": "第一条记录" },
      stored: { "tacit-lang": "en" },
    });
    const link = Object.assign(new URL("https://tacit.example/zh/docs/trial-guide/"), {
      dataset: { langSwitch: "zh" },
    });
    // The header is visible, but DOMContentLoaded hasn't fired yet.
    listeners.get("click")!({ target: { closest: () => link } });
    expect(storage.get("tacit-lang")).toBe("zh");
    expect(decodeURI(link.href)).toBe("https://tacit.example/zh/docs/trial-guide/?ref=mail#第一条记录");
  });

  test("crawlers read each language where it is", () => {
    expect(visit({ path: "/zh/", userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1)" }).replaced).toBeNull();
  });

  test("a local file preview maps to the sibling language folder", () => {
    expect(visit({ path: "/Users/a/site/dist/en/docs/index.html", languages: ["zh-CN"] }).replaced)
      .toBe("/Users/a/site/dist/zh/docs/index.html");
  });
});

describe("appearance", () => {
  test("first visit uses paper even on a dark desktop", () => {
    expect(visit({ path: "/en/", dark: true }).theme).toBe("light");
  });

  test("an explicit dark choice survives a change of system appearance", () => {
    const stored = { "tacit-theme": "dark", "tacit-theme-system": "dark" };
    expect(visit({ path: "/zh/", languages: ["zh"], dark: false, stored }).theme).toBe("dark");
  });
});
