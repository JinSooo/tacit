import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./src/scripts/main.js", import.meta.url), "utf8");

function visit({ reduced = false, search = false } = {}) {
  const toggle = Object.assign(new EventTarget(), {
    dataset: { activeTheme: "", lightLabel: "Light", darkLabel: "Dark" },
    setAttribute() {},
  });
  const input = Object.assign(new EventTarget(), { value: "录音", setAttribute() {}, removeAttribute() {} });
  const opened: string[] = [];
  const items = ["first", "second"].map(id => ({
    id, setAttribute() {}, scrollIntoView() {}, click() { opened.push(id); },
  }));
  const results = { hidden: true, querySelectorAll: () => items };
  const status = { hidden: true, firstElementChild: { textContent: "" } };
  const field = {
    getAttribute() {},
    querySelector: (s: string) => s === "#doc-search-input" ? input : s === "#doc-search-results" ? results : status,
  };
  const root = {
    dataset: { theme: "light" } as Record<string, string>,
  };
  const screen = { media: "" };
  const storage = new Map<string, string>();
  const changes: string[] = [];
  const document = Object.assign(new EventTarget(), {
    documentElement: root,
    activeElement: input,
    getElementById: (id: string) => id === "theme-toggle" ? toggle : null,
    querySelector: (s: string) => s === ".reel" && !search ? {} : search && s === "[data-doc-search]" ? field : null,
    querySelectorAll: (s: string) => s === "[data-dark-screenshot]" ? [screen] : [],
  });
  document.addEventListener("tacit-theme-change", () => changes.push(root.dataset.theme!));
  const storageAPI = { setItem: (key: string, value: string) => storage.set(key, value) };
  const snippet = new Function("document", "window", "navigator", "localStorage", "matchMedia", "fetch",
    source + "\nreturn guideSnippet;")(
    document, new EventTarget(), {}, storageAPI, () => ({ matches: reduced }), async () => ({ ok: false }),
  ) as (text: string, tokens: string[]) => string;
  const click = (detail = 1) => toggle.dispatchEvent(Object.assign(new Event("click"), { detail }));
  return { click, changes, input, status, screen, storage, root, toggle, snippet, results, opened };
}

test("Enter opens the first visible guide result or the arrow selection, but never during composition", () => {
  const { input, results, opened } = visit({ search: true });
  const press = (key: string, isComposing = false) => {
    input.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key, isComposing }));
  };
  press("Enter");
  results.hidden = false;
  press("Enter", true);
  expect(opened).toEqual([]);
  press("Enter");
  press("ArrowDown");
  press("ArrowDown");
  press("Enter");
  press("Escape");
  press("Enter");
  expect(opened).toEqual(["first", "second"]);
});

test("guide results show the instruction around the hit and trim long excerpts at text boundaries", () => {
  const { snippet } = visit({ search: true });
  const guide = "检查是否已下载完整。安装被拦时，先确认安装包来自官方下载页 。来源不明时请重新下载。" +
    "Windows 上请检查 SmartScreen 的提醒，核对安装包来源。";
  expect(snippet(guide, ["安装被拦"])).toBe("安装被拦时，先确认安装包来自官方下载页。来源不明时请重新下载。");
  const long = "transcription ".repeat(12) + "microphone " + "permission ".repeat(13);
  expect(snippet(long, ["microphone"])).toMatch(/^…(transcription )+microphone( permission)+…$/);
  const mixed = "录音".repeat(14) + "🌘" + "检索".repeat(10) + "🌙" + "检索".repeat(18);
  const excerpt = snippet(mixed, ["检索"]);
  expect(excerpt).toContain("检索");
  expect(excerpt).toBe(new TextDecoder().decode(new TextEncoder().encode(excerpt)));
});

test("reversing a theme turn immediately restores the paper, native screenshots and saved choice", () => {
  const page = visit();
  page.click();
  expect(page.screen.media).toBe("all");
  expect(page.root.dataset.turn).toBe("mirror");
  page.click();
  expect(page.changes).toEqual(["light", "dark", "light"]);
  expect(page.root.dataset.theme).toBe("light");
  expect(page.screen.media).toBe("not all");
  expect(page.toggle.dataset.activeTheme).toBe(page.storage.get("tacit-theme")!);
});

test("guides, keyboard and reduced motion update the theme and screenshots in place", () => {
  for (const [options, detail] of [[{ reduced: true }, 1], [{}, 0], [{ search: true }, 1]] as const) {
    const page = visit(options);
    page.click(detail);
    expect(page.root.dataset.turn).toBe("instant");
    expect(page.screen.media).toBe("all");
    expect(page.root.dataset.theme).toBe("dark");
    expect(page.storage.get("tacit-theme")).toBe("dark");
  }
});

test("closing the documentation picker during loading suppresses a late error, even with focus retained", async () => {
  const { input, status } = visit({ search: true });
  input.dispatchEvent(new Event("input"));
  expect(status.hidden).toBe(false);
  const escape = Object.assign(new Event("keydown", { cancelable: true }), { key: "Escape" });
  input.dispatchEvent(escape);
  expect(escape.defaultPrevented).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(input.value).toBe("录音");
  expect(status.hidden).toBe(true);
});
