const nav = document.getElementById("nav");

function updateNav() {
  nav?.toggleAttribute("data-scrolled", window.scrollY > 8);
}
updateNav();
window.addEventListener("scroll", updateNav, { passive: true });

// Docs right-hand TOC scrollspy
const tocLinks = [...document.querySelectorAll(".doc-toc a[href^='#']")];
const tocTargets = tocLinks
  .map((link) => ({ link, heading: document.getElementById(link.getAttribute("href").slice(1)) }))
  .filter((item) => item.heading);

function updateDocToc() {
  if (!tocTargets.length) return;
  const offset = (nav?.offsetHeight ?? 64) + 28;
  let active = tocTargets[0];
  for (const item of tocTargets) {
    if (item.heading.getBoundingClientRect().top <= offset) active = item;
  }
  for (const item of tocTargets) {
    if (item === active) item.link.setAttribute("aria-current", "location");
    else item.link.removeAttribute("aria-current");
  }
}

if (tocTargets.length) {
  updateDocToc();
  window.addEventListener("resize", updateDocToc);
  window.addEventListener("scroll", updateDocToc, { passive: true });
}

for (const menu of document.querySelectorAll(".doc-mobile-nav, .doc-tablet-toc")) {
  menu.addEventListener("click", event => {
    if (event.target.closest("a")) menu.open = false;
  });
}

// Static client-side documentation search
const searchBox = document.querySelector("[data-doc-search]");
if (searchBox) {
  const input = searchBox.querySelector("#doc-search-input");
  const resultsEl = searchBox.querySelector("#doc-search-results");
  const statusEl = searchBox.querySelector("[role=status]");
  const indexUrl = searchBox.getAttribute("data-index-url");
  const docBase = searchBox.getAttribute("data-doc-base") ?? "";
  const emptyLabel = searchBox.getAttribute("data-empty-label") || "No matching results";
  const loadingLabel = searchBox.getAttribute("data-loading-label") || "Loading…";
  const errorLabel = searchBox.getAttribute("data-error-label") || "Unable to load index";

  searchBox.hidden = false;

  let indexPromise = null;
  let indexEntries = null;
  let activeIndex = -1;

  const loadIndex = () => {
    if (indexEntries) return Promise.resolve(indexEntries);
    if (!indexPromise) {
      indexPromise = fetch(indexUrl)
        .then((res) => {
          if (!res.ok) throw new Error(String(res.status));
          return res.json();
        })
        .then((data) => {
          indexEntries = Array.isArray(data) ? data : [];
          return indexEntries;
        })
        .catch((error) => {
          indexPromise = null;
          throw error;
        });
    }
    return indexPromise;
  };

  const setExpanded = (open) => {
    statusEl.hidden = true;
    resultsEl.hidden = !open;
    input.setAttribute("aria-expanded", open ? "true" : "false");
    input.removeAttribute("aria-activedescendant");
    activeIndex = -1;
  };

  const appendHighlighted = (parent, text, tokens) => {
    if (!text) return;
    const lower = text.toLowerCase();
    const ranges = [];
    for (const token of tokens) {
      let from = 0;
      while (from < lower.length) {
        const idx = lower.indexOf(token, from);
        if (idx === -1) break;
        ranges.push([idx, idx + token.length]);
        from = idx + token.length;
      }
    }
    if (!ranges.length) {
      parent.appendChild(document.createTextNode(text));
      return;
    }
    ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    const merged = [ranges[0]];
    for (let i = 1; i < ranges.length; i += 1) {
      const prev = merged[merged.length - 1];
      const cur = ranges[i];
      if (cur[0] <= prev[1]) prev[1] = Math.max(prev[1], cur[1]);
      else merged.push(cur);
    }
    let cursor = 0;
    for (const [start, end] of merged) {
      if (start > cursor) parent.appendChild(document.createTextNode(text.slice(cursor, start)));
      const mark = document.createElement("mark");
      mark.textContent = text.slice(start, end);
      parent.appendChild(mark);
      cursor = end;
    }
    if (cursor < text.length) parent.appendChild(document.createTextNode(text.slice(cursor)));
  };

  const buildSnippet = (text, tokens) => {
    if (!text) return "";
    const lower = text.toLowerCase();
    let hit = -1;
    for (const token of tokens) {
      const idx = lower.indexOf(token);
      if (idx !== -1 && (hit === -1 || idx < hit)) hit = idx;
    }
    const maxLen = 120;
    if (text.length <= maxLen) return text;
    const start = hit === -1 ? 0 : Math.max(0, hit - 36);
    const end = Math.min(text.length, start + maxLen);
    return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
  };

  const renderStatus = (message) => {
    resultsEl.textContent = "";
    setExpanded(false);
    statusEl.hidden = false;
    statusEl.firstElementChild.textContent = message;
  };

  const updateActive = (nextIdx) => {
    const items = [...resultsEl.querySelectorAll(".doc-search-item")];
    if (!items.length) {
      activeIndex = -1;
      return;
    }
    activeIndex = ((nextIdx % items.length) + items.length) % items.length;
    items.forEach((item, i) => {
      item.setAttribute("aria-selected", i === activeIndex ? "true" : "false");
    });
    input.setAttribute("aria-activedescendant", items[activeIndex].id);
    items[activeIndex].scrollIntoView({ block: "nearest" });
  };

  const runSearch = async () => {
    const raw = input.value.trim();
    if (!raw) {
      resultsEl.textContent = "";
      setExpanded(false);
      return;
    }

    const tokens = raw.toLowerCase().split(/\s+/).filter(Boolean);
    if (!indexEntries) renderStatus(loadingLabel);

    let entries;
    try {
      entries = await loadIndex();
    } catch {
      if (input.value.trim() === raw && document.activeElement === input) renderStatus(errorLabel);
      return;
    }

    if (input.value.trim() !== raw || document.activeElement !== input) return;

    const scored = [];
    for (const entry of entries) {
      const headingLower = (entry.heading || "").toLowerCase();
      const docLower = (entry.docTitle || "").toLowerCase();
      const groupLower = (entry.groupTitle || "").toLowerCase();
      const textLower = (entry.text || "").toLowerCase();
      const combined = `${docLower} ${groupLower} ${headingLower} ${textLower}`;

      let allMatch = true;
      let score = 0;
      for (const token of tokens) {
        if (!combined.includes(token)) {
          allMatch = false;
          break;
        }
        if (headingLower === token) score += 120;
        else if (headingLower.includes(token)) score += 60;
        if (docLower.includes(token)) score += 36;
        if (groupLower.includes(token)) score += 12;
        const bodyIdx = textLower.indexOf(token);
        if (bodyIdx !== -1) score += Math.max(4, 20 - Math.floor(bodyIdx / 40));
      }

      if (allMatch) {
        if (!entry.anchor) score += 8;
        scored.push({ entry, score });
      }
    }

    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, 8);

    if (!top.length) {
      renderStatus(emptyLabel);
      return;
    }

    resultsEl.textContent = "";
    for (const [index, { entry }] of top.entries()) {
      const link = document.createElement("a");
      link.className = "doc-search-item";
      link.id = "doc-option-" + index;
      link.tabIndex = -1;
      link.setAttribute("role", "option");
      link.setAttribute("aria-selected", "false");
      const hash = entry.anchor ? `#${encodeURIComponent(entry.anchor)}` : "";
      link.href = `${docBase}${entry.slug}/${hash}`;

      const meta = document.createElement("span");
      meta.className = "doc-search-item-meta";
      meta.textContent = entry.anchor ? `${entry.groupTitle} · ${entry.docTitle}` : entry.groupTitle;

      const title = document.createElement("span");
      title.className = "doc-search-item-title";
      appendHighlighted(title, entry.heading, tokens);

      link.appendChild(meta);
      link.appendChild(title);

      const snippetText = buildSnippet(entry.text, tokens);
      if (snippetText) {
        const snippet = document.createElement("span");
        snippet.className = "doc-search-item-snippet";
        appendHighlighted(snippet, snippetText, tokens);
        link.appendChild(snippet);
      }

      link.addEventListener("click", () => {
        setExpanded(false);
      });
      resultsEl.appendChild(link);
    }

    setExpanded(true);
  };

  input.addEventListener("focus", () => {
    loadIndex().catch(() => {});
    if (input.value.trim()) runSearch();
  });

  input.addEventListener("input", () => {
    runSearch();
  });

  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (event.key === "Tab") setExpanded(false);
    if (event.key === "ArrowDown" && !resultsEl.hidden) {
      event.preventDefault();
      updateActive(activeIndex + 1);
    } else if (event.key === "ArrowUp" && !resultsEl.hidden) {
      event.preventDefault();
      updateActive(activeIndex <= 0 ? resultsEl.querySelectorAll(".doc-search-item").length - 1 : activeIndex - 1);
    } else if (event.key === "Enter" && !resultsEl.hidden && activeIndex >= 0) {
      event.preventDefault();
      const target = resultsEl.querySelectorAll(".doc-search-item")[activeIndex];
      target?.click();
    } else if (event.key === "Escape") {
      setExpanded(false);
      input.blur();
    }
  });

  document.addEventListener("click", (event) => {
    if (!searchBox.contains(event.target)) setExpanded(false);
  });

  document.addEventListener("keydown", (event) => {
    const tag = event.target?.tagName;
    const isEditable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target?.isContentEditable;
    if ((event.key === "/" && !isEditable && !event.metaKey && !event.ctrlKey && !event.altKey)
        || (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey))) {
      event.preventDefault();
      input.focus();
      input.select();
    }
  });
}

// Keep the page, the browser chrome and native screenshots in the same theme.
const toggle = document.getElementById("theme-toggle");
const darkScreenshots = document.querySelectorAll("[data-dark-screenshot]");
const themeColors = [...document.querySelectorAll('meta[name="theme-color"]')];
for (const meta of themeColors) meta.dataset.paperColor = meta.content;

function setTheme(theme) {
  const dark = theme === "dark";
  document.documentElement.dataset.theme = theme;
  for (const source of darkScreenshots) source.media = dark ? "all" : "not all";
  const color = themeColors.find(meta => meta.media.includes(theme))?.dataset.paperColor;
  if (color) for (const meta of themeColors) meta.content = color;
  if (!toggle) return;
  const label = dark ? toggle.dataset.lightLabel : toggle.dataset.darkLabel;
  toggle.dataset.activeTheme = theme;
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
  toggle.hidden = false;
}

setTheme(document.documentElement.dataset.theme || "light");
toggle?.addEventListener("click", () => {
  const next = toggle.dataset.activeTheme === "dark" ? "light" : "dark";
  setTheme(next);
  try { localStorage.setItem("tacit-theme", next); } catch {}
});

// Move the actual article so keyboard focus follows the visual order.
const android = document.getElementById("download-android");
if (android && document.documentElement.dataset.platform === "android") android.parentElement.prepend(android);

// Copy buttons in docs code blocks
if (navigator.clipboard?.writeText) {
  for (const button of document.querySelectorAll("[data-copy-code]")) {
    button.hidden = false;
    let resetTimer = null;
    const defaultLabel = button.textContent.trim();

    button.addEventListener("click", async () => {
      const container = button.closest(".doc-code-block");
      const text = container?.querySelector("pre code")?.textContent?.trim() ?? "";
      if (!text) return;

      const statusEl = container?.querySelector("[data-copy-status]");

      try {
        await navigator.clipboard.writeText(text);
        if (statusEl) {
          statusEl.classList.add("visually-hidden");
          statusEl.textContent = button.dataset.copied || defaultLabel;
        }
        if (button.dataset.copiedButton) button.textContent = button.dataset.copiedButton;
        button.setAttribute("data-copied-state", "true");
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          button.textContent = defaultLabel;
          button.removeAttribute("data-copied-state");
        }, 1800);
      } catch {
        if (statusEl) {
          statusEl.textContent = button.dataset.copyFailed || "";
          statusEl.classList.remove("visually-hidden");
        }
      }
    });
  }
}
