const nav = document.getElementById("nav");

// Land on an incoming deep link before the first paint. Smooth scrolling
// belongs to subsequent, in-page actions, not the trip down a new document.
window.addEventListener("pageshow", () => {
  requestAnimationFrame(() => { document.documentElement.dataset.pageReady = ""; });
}, { once: true });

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

// Only move the rail, never the page or the reader's keyboard focus.
function revealInRail(rail, link) {
  if (!link || !rail?.clientHeight || rail.scrollHeight <= rail.clientHeight) return;
  const bounds = rail.getBoundingClientRect();
  const row = link.getBoundingClientRect();
  if (row.top < bounds.top || row.bottom > bounds.bottom) {
    rail.scrollTop += row.top - bounds.top - (bounds.height - row.height) / 2;
  }
}

let currentHeading;
function updateDocToc(force = false) {
  if (!tocTargets.length) return;
  const offset = (nav?.offsetHeight ?? 64) + 28;
  let lo = 0, hi = tocTargets.length;
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (tocTargets[mid].heading.getBoundingClientRect().top <= offset) lo = mid;
    else hi = mid;
  }
  // Several short sections can fit in the final viewport. Keep an explicit
  // fragment visible there, otherwise mark the last section as the page ends.
  const atEnd = window.scrollY > 0 && window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 1;
  const active = atEnd
    ? tocTargets.slice(lo).find(item => item.link.hash === location.hash) ?? tocTargets.at(-1)
    : tocTargets[lo];
  if (active !== currentHeading) {
    currentHeading?.link.removeAttribute("aria-current");
    active.link.setAttribute("aria-current", "location");
    currentHeading = active;
  } else if (!force) return;
  revealInRail(active.link.closest(".doc-toc"), active.link);
}

const sidebar = document.querySelector(".doc-sidebar");
if (sidebar || tocTargets.length) {
  const alignRails = () => {
    revealInRail(sidebar, sidebar?.querySelector('[aria-current="page"]'));
    updateDocToc(true);
  };
  alignRails();
  window.addEventListener("resize", alignRails);
  window.addEventListener("hashchange", () => updateDocToc(true));
  window.addEventListener("scroll", () => updateDocToc(), { passive: true });
}

for (const menu of document.querySelectorAll(".doc-mobile-nav, .doc-tablet-toc")) {
  menu.addEventListener("click", event => {
    if (event.target.closest("a")) menu.open = false;
  });
}

// Use the arrow keys to read wide examples without a mouse. Short examples
// should not add an extra Tab stop on the way to the next command.
const scrollRegions = document.querySelectorAll(".doc-prose pre, .doc-table-wrap");
if (scrollRegions.length) {
  const observer = new ResizeObserver(entries => {
    for (const { target } of entries) {
      if (target.scrollWidth > target.clientWidth) target.tabIndex = 0;
      else target.removeAttribute("tabindex");
    }
  });
  for (const region of scrollRegions) observer.observe(region);
}

// Static client-side documentation search
const searchBox = document.querySelector("[data-doc-search]");
// A single instruction is easier to scan than the opening paragraph of a
// section. Use the sentence containing the hit, including its platform.
const sentences = searchBox && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(document.documentElement.lang || undefined, { granularity: "sentence" }) : null;

function guideSnippet(text, tokens) {
  if (!text) return "";
  text = text.replace(/\s+([。？！：、，,!?])/g, "$1").replace(/ +\.(?=\s|$)/g, ".");
  const lower = text.toLowerCase();
  const limit = /[\u3400-\u9fff]/.test(text) ? 56 : 108;
  const hits = tokens.map(token => lower.indexOf(token)).filter(i => i >= 0);
  const hit = hits.length ? Math.min(...hits) : 0;
  const segments = sentences?.segment(text);
  const sentence = segments?.containing(hit);
  if (sentence && sentence.segment.trim().length <= limit) {
    const next = segments.containing(sentence.index + sentence.segment.length)?.segment || "";
    const pair = (sentence.segment + next).trim();
    return pair.length <= limit ? pair : sentence.segment.trim();
  }

  // Long instructions and code may not have sentence boundaries at all.
  let from = Math.max(0, hit - Math.floor(limit / 3));
  let to = Math.min(text.length, from + limit);
  if (from && /[a-z0-9]/i.test(text[from])) {
    const boundary = text.indexOf(" ", from);
    if (boundary >= 0 && boundary < hit) from = boundary + 1;
  }
  if (to < text.length && /[a-z0-9]/i.test(text[to])) {
    const boundary = text.lastIndexOf(" ", to);
    if (boundary > hit) to = boundary;
  }
  if (from && /[\uDC00-\uDFFF]/.test(text[from])) from--;
  if (to < text.length && /[\uDC00-\uDFFF]/.test(text[to])) to++;
  return (from ? "…" : "") + text.slice(from, to).trim() + (to < text.length ? "…" : "");
}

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
  let revision = 0;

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
  const dismiss = () => {
    ++revision;
    setExpanded(false);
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
    const request = ++revision;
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
      if (request === revision && document.activeElement === input) renderStatus(errorLabel);
      return;
    }

    if (request !== revision || input.value.trim() !== raw || document.activeElement !== input) return;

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

      const snippetText = guideSnippet(entry.text, tokens);
      if (snippetText) {
        const snippet = document.createElement("span");
        snippet.className = "doc-search-item-snippet";
        appendHighlighted(snippet, snippetText, tokens);
        link.appendChild(snippet);
      }

      link.addEventListener("click", dismiss);
      resultsEl.appendChild(link);
    }

    setExpanded(true);
  };

  input.addEventListener("focus", () => {
    loadIndex().catch(() => {});
    if (input.value.trim()) runSearch();
  });

  input.addEventListener("compositionstart", dismiss);
  input.addEventListener("compositionend", runSearch);
  input.addEventListener("input", event => {
    if (!event.isComposing) runSearch();
  });

  input.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Tab") dismiss();
    if (event.key === "ArrowDown" && !resultsEl.hidden) {
      event.preventDefault();
      updateActive(activeIndex + 1);
    } else if (event.key === "ArrowUp" && !resultsEl.hidden) {
      event.preventDefault();
      updateActive(activeIndex <= 0 ? resultsEl.querySelectorAll(".doc-search-item").length - 1 : activeIndex - 1);
    } else if (event.key === "Enter" && !resultsEl.hidden) {
      // A phone's Search key has no preceding arrow key to select a result.
      const target = resultsEl.querySelectorAll(".doc-search-item")[Math.max(activeIndex, 0)];
      if (!target) return;
      event.preventDefault();
      target.click();
    } else if (event.key === "Escape" && (!resultsEl.hidden || !statusEl.hidden)) {
      event.preventDefault();
      dismiss();
    } else if (event.key === "ArrowDown" && input.value.trim()) {
      event.preventDefault();
      runSearch();
    }
  });

  document.addEventListener("click", (event) => {
    if (!searchBox.contains(event.target)) dismiss();
  });

  document.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const tag = event.target?.tagName;
    const isEditable = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || event.target?.isContentEditable;
    if ((event.key === "/" && !isEditable && !event.metaKey && !event.ctrlKey && !event.altKey)
        || (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey))) {
      event.preventDefault();
      if (document.activeElement === input) runSearch();
      else input.focus();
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
  document.dispatchEvent(new Event("tacit-theme-change"));
}

const paper = document.documentElement;
let endTurn;
setTheme(paper.dataset.theme || "light");

// The reflection is drawn on the recording itself. Change all other surfaces
// together, including on a quick reversal, without capturing or moving text.
function canReflect() {
  if (!document.querySelector(".reel") || document.querySelector("dialog[open]")) return false;
  const demo = document.querySelector("[data-app]");
  return !demo || demo.getBoundingClientRect().top >= window.innerHeight;
}

toggle?.addEventListener("click", event => {
  const next = paper.dataset.theme === "dark" ? "light" : "dark";
  try { localStorage.setItem("tacit-theme", next); } catch {}
  const mirror = event.detail && !document.hidden && canReflect() &&
    !matchMedia("(prefers-reduced-motion: reduce), (forced-colors: active)").matches;
  clearTimeout(endTurn);
  paper.dataset.turn = mirror ? "mirror" : "instant";
  setTheme(next);
  endTurn = setTimeout(() => { delete paper.dataset.turn; }, mirror ? 700 : 80);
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

    button.addEventListener("click", async event => {
      const container = button.closest(".doc-code-block");
      const text = container?.querySelector("pre code")?.textContent?.trim() ?? "";
      if (!text) return;

      const statusEl = container?.querySelector("[data-copy-status]");

      clearTimeout(resetTimer);
      button.textContent = defaultLabel;
      button.removeAttribute("data-copied-state");
      try {
        await navigator.clipboard.writeText(text);
        if (statusEl) {
          statusEl.classList.add("visually-hidden");
          statusEl.textContent = button.dataset.copied || defaultLabel;
        }
        if (button.dataset.copiedButton) button.textContent = button.dataset.copiedButton;
        button.toggleAttribute("data-pressed", event.detail > 0);
        button.setAttribute("data-copied-state", "true");
        resetTimer = setTimeout(() => {
          button.textContent = defaultLabel;
          button.removeAttribute("data-copied-state");
          button.removeAttribute("data-pressed");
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
