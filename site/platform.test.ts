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
};

/** Runs the head script against a fake page and reports where it went and what it set. */
function visit({ path, languages = ["en-US"], userAgent = "Mozilla/5.0 (Macintosh)", dark = false, stored = {} }: Visit) {
  const storage = new Map(Object.entries(stored));
  const attributes = new Map<string, string>();
  let replaced = null as string | null;
  const url = new URL(path, "https://tacit.example");
  const document = {
    documentElement: {
      classList: { add() {} },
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
  new Function("document", "navigator", "location", "localStorage", "matchMedia", source)(
    document, navigator, location, localStorage, matchMedia);
  return { replaced, theme: attributes.get("data-theme") ?? null, storage };
}

describe("language follows the reader", () => {
  test("a shared English link opens in Chinese for a Chinese browser, keeping the query and section", () => {
    expect(visit({ path: "/en/docs/android-and-sync/?ref=x#pairing", languages: ["zh-CN", "en"] }).replaced)
      .toBe("/zh/docs/android-and-sync/?ref=x#pairing");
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

  test("crawlers read each language where it is", () => {
    expect(visit({ path: "/zh/", userAgent: "Mozilla/5.0 (compatible; Googlebot/2.1)" }).replaced).toBeNull();
  });

  test("a local file preview maps to the sibling language folder", () => {
    expect(visit({ path: "/Users/a/site/dist/en/docs/index.html", languages: ["zh-CN"] }).replaced)
      .toBe("/Users/a/site/dist/zh/docs/index.html");
  });
});

describe("theme follows the system", () => {
  test("no choice follows the system stylesheet", () => {
    expect(visit({ path: "/en/", dark: true }).theme).toBeNull();
  });

  test("a manual theme holds while the system is unchanged", () => {
    const stored = { "tacit-theme": "light", "tacit-theme-system": "dark" };
    expect(visit({ path: "/en/", dark: true, stored }).theme).toBe("light");
  });

  test("a manual theme is dropped once the system switched since it was made", () => {
    const result = visit({ path: "/en/", dark: false, stored: { "tacit-theme": "dark", "tacit-theme-system": "dark" } });
    expect(result.theme).toBeNull();
    expect(result.storage.has("tacit-theme")).toBe(false);
  });

  test("a choice saved before the system was recorded follows the system again", () => {
    const result = visit({ path: "/en/", dark: true, stored: { "tacit-theme": "light" } });
    expect(result.theme).toBeNull();
    expect(result.storage.has("tacit-theme")).toBe(false);
  });
});
