import { expect, test } from "bun:test";
import { Window } from "happy-dom";

const styles = await Promise.all(["detail-navigation.css", "styles.css", "settings-layout.css"].map(
  file => Bun.file(new URL(file, import.meta.url)).text(),
));
const stylesheet = styles.join("\n")
  // Model the Windows palette and pointer states missing from Happy DOM.
  .replaceAll(/\bHighlightText\b/gi, "#263b50")
  .replaceAll(/\bHighlight\b/gi, "#8ee3f0")
  .replaceAll(/\bCanvasText\b/gi, "#ffffff")
  .replaceAll(/\bLinkText\b/gi, "#ffff00")
  .replaceAll(":hover", "[data-hover]")
  .replaceAll(":active", "[data-active]");
const highlight = ["#8ee3f0", "#263b50"];

test.each(["light", "dark"] as const)("toolbar controls keep readable interaction colors in %s themes", async theme => {
  for (const forcedColors of ["active", "none"] as const) {
    const window = new Window({ settings: { device: { forcedColors } } });
    try {
      const { document } = window;
      document.documentElement.setAttribute("data-theme", theme);
      const style = document.createElement("style");
      style.textContent = stylesheet;
      document.head.append(style);
      document.body.innerHTML = `
        <header class="window-toolbar">
          <button class="icon-button sidebar-toggle" aria-expanded="true"><svg fill="currentColor"></svg></button>
          <button class="icon-button" data-active>Back</button>
          <button class="icon-button" data-active disabled>Disabled</button>
          <details class="project-menu"><summary class="icon-button" data-active data-hover><svg fill="currentColor"></svg></summary></details>
        </header>
        <button class="settings-help-button" data-active>Help</button>
        <button class="date-button" data-active><span class="weekday">Mon</span><svg class="date-caret"></svg></button>
        <div class="density"><button aria-pressed="false" data-active data-hover>Detailed</button></div>
        <div class="search-page"><button class="search-clear" data-active data-hover>Clear</button></div>
        <nav class="settings-nav"><button aria-current="page">First</button><button data-active>Second</button></nav>
        <div class="task-level-picker"><div class="density"><button aria-pressed="true">Brief</button></div></div>
        <button class="nav-row" data-active><svg fill="currentColor"></svg>Search</button>
        <button class="nav-row" aria-current="page">Timeline</button>
        <button class="text-button neutral" data-active>Show details</button>
        <button class="switch" aria-checked="true"></button>
      `;
      const colorOf = (selector: string) => {
        const style = window.getComputedStyle(document.querySelector(selector)!);
        return [style.backgroundColor.toLowerCase(), style.color.toLowerCase()];
      };
      const toggle = document.querySelector(".sidebar-toggle")!;
      const idle = colorOf(".sidebar-toggle");
      expect(idle[1]).not.toBe(highlight[1]);
      for (const state of ["data-hover", "data-active"]) {
        toggle.setAttribute(state, "");
        const colors = colorOf(".sidebar-toggle");
        if (forcedColors === "active") {
          expect(colors).toEqual(highlight);
          expect(colorOf(".sidebar-toggle svg")[1]).toBe(highlight[1]);
        } else {
          expect(colors[1]).toBe(idle[1]);
          expect(colors[0]).not.toBe(highlight[0]);
        }
        toggle.removeAttribute(state);
      }
      if (forcedColors === "active") {
        for (const selector of [
          ".project-menu summary", ".settings-help-button", ".date-button", ".density button[data-active]",
          ".search-clear", ".settings-nav button[data-active]", ".settings-nav button[aria-current]",
          ".task-level-picker button[aria-pressed]",
        ]) {
          expect(colorOf(selector), selector).toEqual(highlight);
        }
        for (const selector of [".project-menu summary svg", ".weekday", ".date-caret"]) {
          expect(colorOf(selector)[1], selector).toBe(highlight[1]);
        }
        expect(colorOf(".icon-button[data-active]:not(:disabled)")).toEqual(highlight);
        expect(colorOf(".nav-row[data-active]")).toEqual(highlight);
        expect(colorOf(".nav-row[data-active] > svg")[1]).toBe(highlight[1]);
        expect(colorOf(".text-button[data-active]")).toEqual(highlight);
        expect(colorOf(".nav-row[aria-current]")).toEqual(highlight);
        expect(colorOf(".switch")[0]).toBe("#ffff00");
      }
      expect(colorOf("button:disabled")[1]).not.toBe(highlight[1]);
    } finally {
      await window.happyDOM.close();
    }
  }
});
