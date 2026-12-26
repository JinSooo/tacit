// Keep the native installer first in both the tab order and the layout.
const buttons = document.querySelector(".hero .buttons");
const platform = document.documentElement.dataset.platform;
if (platform === "android") {
  buttons.prepend(buttons.querySelector('[data-platform-target="android"]'));
} else if (platform !== "mac") {
  // On other systems, show the chosen installer and its requirements before downloading.
  for (const link of buttons.querySelectorAll("[data-platform-target]")) {
    link.href = "download/#download-" + link.dataset.platformTarget;
  }
}
const mast = document.getElementById("nav");
new IntersectionObserver(([entry]) => {
  mast.toggleAttribute("data-download", entry.boundingClientRect.bottom <= mast.offsetHeight);
}, { rootMargin: "-" + mast.offsetHeight + "px 0px 0px" }).observe(buttons);

// Keep native controls without JS. With JS, the whole poster is a play button.
const film = document.getElementById("film");
const poster = document.querySelector(".film button");
function playFilm() {
  poster.hidden = true;
  film.controls = true;
  film.focus({ preventScroll: true });
  film.play().catch(() => {}); // Native controls remain available if playback is blocked.
}
poster.addEventListener("click", playFilm);
film.controls = false;
poster.hidden = false;
document.querySelector('.hero a[href="#film"]').addEventListener("click", event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  playFilm();
});

// Keep the example views keyboard-accessible without moving focus into the page.
const tabs = [...document.querySelectorAll("[data-app] [role=tab]")];
function selectTab(tab, focus = true) {
  for (const item of tabs) {
    const selected = item === tab;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
    document.getElementById(item.getAttribute("aria-controls")).hidden = !selected;
  }
  if (focus) tab.focus();
}
tabs.forEach((tab, index) => {
  tab.addEventListener("click", () => selectTab(tab));
  tab.addEventListener("keydown", (event) => {
    const next = {
      ArrowRight: (index + 1) % tabs.length,
      ArrowLeft: (index + tabs.length - 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectTab(tabs[next]);
  });
});

// The searchable text and the original are the same nodes. A phrase can
// cross an emphasis boundary, but never includes the date or speaker.
function sampleLine(href, time) {
  const target = document.getElementById(href.slice(1));
  const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  const parts = [];
  let text = "";
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (target.firstElementChild.contains(node)) continue;
    parts.push({ node, start: text.length });
    text += node.data;
  }
  return { target, href, time, text, parts, lower: text.toLowerCase() };
}

// Native highlights leave links, text selection, emphasis and copy intact.
// Older browsers keep the ordinary fragment highlight.
function markOriginal(line, marks) {
  if (!CSS.highlights || !marks.length) return;
  const words = new Highlight();
  for (const [start, end] of marks) {
    for (const part of line.parts) {
      const from = Math.max(0, start - part.start);
      const to = Math.min(part.node.length, end - part.start);
      if (from >= to) continue;
      const range = new Range();
      range.setStart(part.node, from);
      range.setEnd(part.node, to);
      words.add(range);
    }
  }
  CSS.highlights.set("sample-word", words);
  line.target.classList.add("word-match");
}

function sampleSearch(panel) {
  const title = panel.querySelector("h3");
  const list = panel.querySelector("ol");
  const rows = [...list.children].map(item => {
    const label = item.querySelector("span");
    const lines = item.dataset.lines.split(" ").map(id => {
      if (id === "note") return sampleLine("#note-1702");
      const source = document.getElementById("when-" + id);
      return sampleLine(source.hash, source.querySelector("time").dateTime.slice(11, 16));
    });
    return { item, label, lines, original: label.textContent };
  });
  const field = document.createElement("input");
  field.type = "search";
  field.autocomplete = "off";
  field.spellcheck = false;
  field.defaultValue = title.textContent.trim();
  field.placeholder = title.dataset.label;
  const search = document.createElement("label");
  search.className = "sample-search";
  field.setAttribute("aria-label", title.dataset.label);
  search.append(title.querySelector("svg"), field);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  title.replaceWith(search);
  list.after(status);
  let opened;
  function clearOriginal() {
    if (!opened) return;
    CSS.highlights?.delete("sample-word");
    opened.line.target.classList.remove("word-match");
    opened = undefined;
  }
  function update() {
    clearOriginal();
    const query = field.value.trim().toLowerCase();
    let matches = 0;
    for (const { item, label, lines, original } of rows) {
      const match = lines.find(line => line.lower.includes(query));
      item.hidden = !match;
      if (!match) continue;
      matches++;
      const link = document.createElement("a");
      link.href = match.href;
      label.textContent = match.time ? original.replace(/\d\d:\d\d/, match.time) : original;
      link.append(label);
      const marks = [];
      let offset = 0;
      while (query) {
        const index = match.lower.indexOf(query, offset);
        if (index < 0) break;
        const mark = document.createElement("mark");
        mark.textContent = match.text.slice(index, index + query.length);
        if (query.length <= 6) mark.className = "short-word";
        link.append(match.text.slice(offset, index), mark);
        offset = index + query.length;
        marks.push([index, offset]);
      }
      link.append(match.text.slice(offset));
      link.addEventListener("click", event => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        clearOriginal();
        opened = { line: match, link, from: location.hash };
        markOriginal(match, marks);
      });
      item.replaceChildren(link);
    }
    const count = matches === 1 ? title.dataset.result || title.dataset.results : title.dataset.results;
    status.classList.toggle("visually-hidden", matches > 0);
    status.textContent = matches ? count.replace("{n}", matches) : title.dataset.empty;
  }
  field.addEventListener("input", update);
  // Keep native links and Tab order. Enter must finish IME composition first.
  panel.addEventListener("keydown", event => {
    if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    const links = [...list.querySelectorAll("li:not([hidden]) a")];
    if (event.target === field) {
      if (!links.length || !field.value.trim()) return;
      if (event.key === "Enter") links[0].click();
      else if (event.key === "ArrowDown") links[0].focus();
      else return;
    } else {
      const index = links.indexOf(event.target);
      if (index < 0) return;
      if (event.key === "Escape" || (event.key === "ArrowUp" && !index)) field.focus();
      else if (event.key === "ArrowDown") links[index + 1]?.focus();
      else if (event.key === "ArrowUp") links[index - 1].focus();
      else return;
    }
    event.preventDefault();
  });
  document.querySelector(".try-search").addEventListener("click", event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    field.value = field.defaultValue;
    update();
  });
  for (const word of document.querySelectorAll(".interactive-hint button")) {
    word.addEventListener("click", () => {
      selectTab(document.getElementById("app-tab-search"), false);
      field.value = word.textContent;
      update();
    });
  }
  window.addEventListener("hashchange", () => {
    if (!opened || location.hash === opened.line.href) return;
    if (location.hash === opened.from) {
      selectTab(document.getElementById("app-tab-search"), false);
      opened.link.focus({ preventScroll: true });
    }
    clearOriginal();
  });
  update();
}
sampleSearch(document.getElementById("app-search"));

function openExample() {
  if (location.hash === "#find") {
    selectTab(document.getElementById("app-tab-search"), false);
  } else if (location.hash === "#note-1702") {
    const note = document.getElementById("note-1702");
    selectTab(document.getElementById("app-tab-timeline"), false);
    note.focus({ preventScroll: true });
    note.scrollIntoView({ block: "center" });
  }
}
// Returning to the same fragment by link won't dispatch a hashchange.
document.addEventListener("click", event => {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const link = event.target.closest('a[href="#find"], a[href="#note-1702"]');
  if (link && link.hash === location.hash) openExample();
});
window.addEventListener("hashchange", openExample);
openExample();
