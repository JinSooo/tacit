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
}, { rootMargin: "-" + mast.offsetHeight + "px 0px 0px" }).observe(buttons.parentElement);

// Keep native controls without JS. With JS, the whole poster is a play button.
const film = document.getElementById("film");
const poster = document.querySelector(".film button");
const watchFilm = document.querySelector('.hero a[href="#film"]');
// The page itself needs only the poster. Give the decoder a head start on intent.
function prepareFilm(event) {
  if (film.preload !== "none" || !film.paused || event.pointerType === "touch") return;
  const connection = navigator.connection;
  if (connection?.saveData || connection?.effectiveType?.includes("2g")) return;
  film.preload = "metadata";
}
for (const button of [watchFilm, poster]) {
  button.addEventListener("pointerenter", prepareFilm);
  button.addEventListener("focus", prepareFilm);
}
function playFilm() {
  poster.hidden = true;
  film.controls = true;
  film.focus({ preventScroll: true });
  film.play().catch(() => {}); // Native controls remain available if playback is blocked.
}
poster.addEventListener("click", playFilm);
film.controls = false;
poster.hidden = false;
watchFilm.addEventListener("click", event => {
  if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  film.scrollIntoView({ behavior: "instant", block: "start" });
  playFilm();
});

// Keep the example views keyboard-accessible without moving focus into the page.
const demoWindow = document.querySelector("[data-app]");
const reading = demoWindow.querySelector(".readback");
const originals = [...reading.querySelectorAll(".original")];
const readingBack = reading.querySelector(".back");
const timeline = document.getElementById("app-timeline");
const noteBack = readingBack.cloneNode(true);
noteBack.hidden = true;
timeline.prepend(noteBack);
const narrowTabs = matchMedia("(max-width: 760px)");
const tabs = [...demoWindow.querySelectorAll("[role=tab]")];
const tabList = tabs[0].parentElement;
const selected = () => tabs.find(item => item.getAttribute("aria-selected") === "true");
const activePanel = () => document.getElementById(selected().getAttribute("aria-controls"));
function orientTabs() {
  tabList.setAttribute("aria-orientation", narrowTabs.matches ? "horizontal" : "vertical");
}
orientTabs();
narrowTabs.addEventListener("change", orientTabs);
reading.hidden = true;
demoWindow.setAttribute("data-ready", "");
let returnTo;
function closeOriginal() {
  if (reading.hidden) return;
  reading.hidden = true;
  reading.dispatchEvent(new Event("closeoriginal"));
  reading.parentElement.removeAttribute("data-reading");
}

function selectTab(tab, focus = true, pointer = false) {
  const previous = selected();
  if (tab.getAttribute("aria-controls") !== timeline.id && location.hash === "#note-1702") {
    history.replaceState(history.state, "", "#find");
    reading.dispatchEvent(new Event("closeoriginal"));
  }
  if (!reading.hidden) {
    closeOriginal();
    returnTo = null;
    history.replaceState(history.state, "", "#find");
  }
  const turn = pointer && tab !== previous && !matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (turn) {
    const from = previous.getBoundingClientRect(), to = tab.getBoundingClientRect();
    tab.style.setProperty("--from-x", (from.left - to.left) + "px");
    tab.style.setProperty("--from-y", (from.top - to.top) + "px");
    tab.style.setProperty("--from-scale", from.width / to.width);
  }
  tab.parentElement.toggleAttribute("data-turn", turn);
  for (const item of tabs) {
    const selected = item === tab;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
    document.getElementById(item.getAttribute("aria-controls")).hidden = !selected;
  }
  if (focus) tab.focus();
}
tabs.forEach((tab, index) => {
  tab.addEventListener("click", event => selectTab(tab, true, event.detail > 0));
  tab.addEventListener("keydown", (event) => {
    const next = {
      ArrowDown: narrowTabs.matches ? undefined : (index + 1) % tabs.length,
      ArrowUp: narrowTabs.matches ? undefined : (index + tabs.length - 1) % tabs.length,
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

for (const summary of document.querySelectorAll(".home summary")) {
  summary.addEventListener("click", event => {
    summary.parentElement.toggleAttribute("data-unfold", event.detail > 0 && !summary.parentElement.open);
  });
}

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

function findWords(line, query) {
  const matches = [];
  let start = 0;
  while (query) {
    const index = line.lower.indexOf(query, start);
    if (index < 0) break;
    start = index + query.length;
    matches.push([index, start]);
  }
  return matches;
}

// Native highlights leave links, text selection, emphasis and copy intact.
// Older browsers keep the ordinary fragment highlight.
function markOriginal({ line, hits }) {
  if (!CSS.highlights || !hits.length) return;
  const words = new Highlight();
  for (const { parts, matches } of hits) {
    for (const [start, end] of matches) {
      for (const part of parts) {
        const from = Math.max(0, start - part.start);
        const to = Math.min(part.node.length, end - part.start);
        if (from >= to) continue;
        const range = new Range();
        range.setStart(part.node, from);
        range.setEnd(part.node, to);
        words.add(range);
      }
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
      return sampleLine(source.hash, source.querySelector("time").dateTime.slice(11));
    });
    return { item, label, lines, original: label.textContent };
  });
  const field = document.createElement("input");
  field.type = "search";
  field.autocomplete = "off";
  field.spellcheck = false;
  // The film and no-script example show all three caption matches. Start
  // the interactive exercise on the interview, where the answer has context.
  const trial = document.querySelector(".try-search");
  field.defaultValue = trial.dataset.query || title.textContent.trim();
  field.placeholder = title.dataset.label;
  const search = document.createElement("label");
  search.className = "sample-search";
  field.setAttribute("aria-label", title.dataset.label);
  search.append(title.querySelector("svg"), field);
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  title.replaceWith(search);
  search.after(status);
  let opened;
  const visited = new Map();
  function openResult(result) {
    opened = result;
    if (result.line.href === "#note-1702") {
      noteBack.hidden = false;
      markOriginal(result);
    }
  }
  function clearOriginal() {
    if (!opened) return;
    CSS.highlights?.delete("sample-word");
    opened.line.target.classList.remove("word-match");
    opened = undefined;
    noteBack.hidden = true;
  }
  // A tap in the hero may have to travel more than a screen. Let the
  // query settle into place only when the search box actually arrives.
  const arrival = new IntersectionObserver(([entry]) => {
    if (entry.intersectionRatio < .95 || panel.hasAttribute("data-reading")) return;
    arrival.disconnect();
    search.setAttribute("data-arrived", "");
  }, { threshold: .95 });
  function update() {
    arrival.disconnect();
    search.removeAttribute("data-arrived");
    clearOriginal();
    visited.clear();
    const query = field.value.trim().toLowerCase();
    for (const word of suggestions) {
      if (word.textContent.toLowerCase() === query) word.setAttribute("aria-current", "true");
      else word.removeAttribute("aria-current");
    }
    let matches = 0;
    for (const { item, label, lines, original } of rows) {
      const hits = query ? lines.map(line => ({ ...line, matches: findWords(line, query) }))
        .filter(line => line.matches.length) : [];
      const match = query ? hits[0] : lines[0];
      item.hidden = !match;
      if (!match) continue;
      matches++;
      const link = document.createElement("a");
      link.href = match.href;
      label.textContent = match.time ? original.replace(/\d\d:\d\d(?::\d\d)?/, match.time) : original;
      link.append(label);
      let offset = 0;
      for (const [index, end] of match.matches || []) {
        const mark = document.createElement("mark");
        mark.textContent = match.text.slice(index, end);
        if (query.length <= 6) mark.className = "short-word";
        link.append(match.text.slice(offset, index), mark);
        offset = end;
      }
      link.append(match.text.slice(offset));
      link.addEventListener("click", event => {
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        clearOriginal();
        openResult({ line: match, link, hits, from: location.hash });
      });
      item.replaceChildren(link);
    }
    const count = matches === 1 ? title.dataset.result || title.dataset.results : title.dataset.results;
    status.classList.toggle("empty", matches === 0);
    status.textContent = matches ? count.replace("{n}", matches) : title.dataset.empty;
  }
  field.addEventListener("input", update);
  // Keep native links and Tab order. Enter must finish IME composition first.
  panel.addEventListener("keydown", event => {
    if (panel.hasAttribute("data-reading") || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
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
  function focusSearch(event) {
    // Return should open the first hit after a mouse click or key press.
    // On touch the reader needs the results, not an unsolicited keyboard.
    if (event.detail && (event.pointerType ? event.pointerType !== "mouse" :
      !matchMedia("(pointer: fine) and (hover: hover)").matches)) return;
    requestAnimationFrame(() => {
      if (selected()?.id === "app-tab-search" && !event.defaultPrevented) field.focus({ preventScroll: true });
    });
  }
  function trySearch(event) {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    selectTab(document.getElementById("app-tab-search"), false);
    field.value = trial.dataset.query;
    update();
    if (event.detail) arrival.observe(search);
    focusSearch(event);
  }
  trial.addEventListener("click", trySearch);
  document.querySelector("[data-mobile-try]").addEventListener("click", trySearch);
  const suggestions = document.querySelectorAll(".interactive-hint button");
  for (const word of suggestions) {
    word.addEventListener("click", event => {
      selectTab(document.getElementById("app-tab-search"), false);
      field.value = word.textContent;
      update();
      focusSearch(event);
    });
  }
  function exitNote(event) {
    if (noteBack.hidden || !reading.hidden || !opened || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    const origin = opened.link;
    selectTab(document.getElementById("app-tab-search"), false);
    origin.focus({ preventScroll: true });
    bringIntoView(demoWindow);
  }
  noteBack.addEventListener("click", exitNote);
  timeline.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.defaultPrevented) exitNote(event);
  });
  window.addEventListener("hashchange", () => {
    // Forward doesn't click the link again. Tag only this history entry and
    // keep the query and its DOM ranges in memory until the next search.
    if (opened && location.hash === opened.line.href) {
      visited.set(location.hash, opened);
      history.replaceState({ ...history.state, sampleHit: location.hash }, "");
      return;
    }
    const restored = history.state?.sampleHit === location.hash && visited.get(location.hash);
    if (restored) {
      clearOriginal();
      // The reader is mounted under the current tab. Forward must return a
      // transcript to Search even if the user switched tabs after Back.
      if (restored.line.href !== "#note-1702" && panel.hidden) {
        closeOriginal();
        selectTab(document.getElementById("app-tab-search"), false);
      }
      openResult(restored);
      if (noteBack.hidden) returnTo = restored.link;
      return;
    }
    if (!opened) return;
    // openExample restores focus for transcripts. A note lives in the timeline,
    // so only that path needs to return to the search tab here.
    const origin = !noteBack.hidden && location.hash === opened.from ? opened.link : null;
    clearOriginal();
    if (origin) {
      selectTab(document.getElementById("app-tab-search"), false);
      origin.focus({ preventScroll: true });
    }
  });
  reading.addEventListener("openoriginal", () => {
    // Reparenting a text node collapses its Range. Paint after moving the
    // transcript to the current tab, including in a query spanning two tags.
    if (opened) markOriginal(opened);
  });
  reading.addEventListener("closeoriginal", clearOriginal);
  update();
}
sampleSearch(document.getElementById("app-search"));

// Keep search, time and source in the same window. The URL still points
// to the actual sentence so deep links, Back, and a page without JS work.
function bringIntoView(element) {
  const { top, bottom } = element.getBoundingClientRect();
  if (top < mast.offsetHeight || bottom > innerHeight) element.scrollIntoView({ block: "center" });
}
function openExample() {
  const id = location.hash.slice(1);
  const target = id ? document.getElementById(id) : null;
  const source = target?.closest(".original");
  if (source) {
    const panel = activePanel();
    for (const original of originals) original.hidden = original !== source;
    const restoring = !reading.hidden;
    panel.append(reading);
    panel.setAttribute("data-reading", "");
    reading.hidden = false;
    readingBack.lastChild.textContent = readingBack.dataset.label.replace("{tab}", selected().textContent.trim());
    reading.dispatchEvent(new Event("openoriginal"));
    const line = target.closest("p") || source.querySelector("p");
    line.focus({ preventScroll: true });
    // If the window is taller than this screen, reveal the precise line.
    const compact = panel.offsetHeight + mast.offsetHeight > innerHeight;
    if (!restoring || compact) bringIntoView(compact ? line : demoWindow);
    return;
  }
  const wasReading = !reading.hidden;
  closeOriginal();
  if (id === "find" && !(wasReading && returnTo)) {
    selectTab(document.getElementById("app-tab-search"), false);
  } else if (id === "note-1702") {
    selectTab(document.getElementById("app-tab-timeline"), false);
    target.focus({ preventScroll: true });
    bringIntoView(demoWindow.offsetHeight + mast.offsetHeight > innerHeight ? target : demoWindow);
    return;
  }
  if (!wasReading) return;
  if (returnTo?.isConnected && !returnTo.closest("[hidden]")) returnTo.focus({ preventScroll: true });
  else selected().focus({ preventScroll: true });
  returnTo = null;
}
document.addEventListener("click", event => {
  if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const link = event.target.closest('a[href^="#"]');
  if (!link) return;
  const target = document.getElementById(link.hash.slice(1));
  if (target?.closest(".original") && reading.hidden) {
    if (!noteBack.hidden) reading.dispatchEvent(new Event("closeoriginal"));
    returnTo = demoWindow.contains(link) ? link : null;
    if (!returnTo) selectTab(document.getElementById("app-tab-search"), false);
  }
  // A link to the current fragment does not trigger a hashchange.
  if (link.hash === location.hash && (target?.closest(".original") || ["#find", "#note-1702"].includes(link.hash))) {
    openExample();
  }
});
function exitReading() {
  if (reading.hidden) return;
  const origin = returnTo;
  closeOriginal();
  history.replaceState(history.state, "", "#find");
  if (origin?.isConnected) origin.focus({ preventScroll: true });
  else selected().focus({ preventScroll: true });
  bringIntoView(origin || activePanel());
  returnTo = null;
}
readingBack.addEventListener("click", event => {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  event.preventDefault();
  exitReading();
});
reading.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    event.preventDefault();
    exitReading();
  }
});
window.addEventListener("hashchange", openExample);
openExample();

// Stack the two full-resolution previews in one grid cell. Both pictures
// decode near the viewport, and different caption heights never move the page.
const choices = document.querySelector(".screen-choice");
if (choices) {
  const computers = document.querySelector(".computers");
  const buttons = [...choices.querySelectorAll("[role=tab]")];
  const panels = buttons.map(button => document.getElementById(button.getAttribute("aria-controls")));
  const linked = () => panels.findIndex(panel => location.hash === "#" + panel.id);
  function show(index, focus = false) {
    choices.style.setProperty("--position", index);
    for (const [i, tab] of buttons.entries()) {
      tab.setAttribute("aria-selected", String(i === index));
      tab.tabIndex = i === index ? 0 : -1;
      panels[i].inert = i !== index;
    }
    if (focus) {
      buttons[index].focus({ preventScroll: true });
      if (linked() >= 0) history.replaceState(history.state, "", "#" + panels[index].id);
    }
  }
  buttons.forEach((button, i) => {
    panels[i].setAttribute("role", "tabpanel");
    panels[i].setAttribute("aria-labelledby", button.id);
    button.addEventListener("click", () => show(i, true));
    button.addEventListener("keydown", event => {
      const next = { ArrowLeft: 1 - i, ArrowRight: 1 - i, Home: 0, End: 1 }[event.key];
      if (next === undefined || event.metaKey || event.altKey || event.ctrlKey) return;
      event.preventDefault();
      show(next, true);
    });
  });
  show(linked() >= 0 ? linked() : document.documentElement.dataset.platform === "windows" ? 1 : 0);
  choices.hidden = false;
  computers.setAttribute("data-switchable", "");
  window.addEventListener("hashchange", () => {
    if (linked() >= 0) show(linked());
  });
}

// A small phone shows the reading column, but a tap always opens the whole
// native window. Preserve the point the reader chose when zooming to pixels.
const screens = document.querySelector(".screens");
if (screens && typeof HTMLDialogElement !== "undefined") {
  const viewer = document.createElement("dialog");
  viewer.className = "screen-zoom";
  const frame = document.createElement("div");
  frame.className = "zoom-frame";
  const image = document.createElement("img");
  image.draggable = false;
  frame.append(image);
  const toolbar = document.createElement("div");
  const platformName = document.createElement("strong");
  const scale = document.createElement("button");
  const close = document.createElement("button");
  scale.type = close.type = "button";
  close.setAttribute("aria-label", screens.dataset.close);
  close.textContent = "×";
  toolbar.className = "zoom-controls";
  toolbar.append(platformName, scale, close);
  viewer.append(frame, toolbar);
  document.body.append(viewer);

  let windows = false;
  function showSize(full, x, y) {
    viewer.toggleAttribute("data-full", full);
    frame.tabIndex = full ? 0 : -1;
    scale.textContent = full ? screens.dataset.fit : screens.dataset.pixels;
    if (!full) return;
    const width = image.offsetWidth, height = image.offsetHeight;
    // At narrow widths anchor the first word of the interview, instead of
    // leaving the reader in the middle of a clipped sentence.
    const desktop = width > height;
    // The wider English date column shifts the start of the transcript.
    const english = document.documentElement.lang.startsWith("en");
    const column = windows ? (english ? .295 : .289) : (english ? .39 : .368);
    const left = desktop ? Math.min(.53 * width - frame.clientWidth / 2, column * width - 16) : 0;
    frame.scrollLeft = x == null ? left : x * width - frame.clientWidth / 2;
    const middle = windows ? .52 : desktop ? .66 : .4;
    frame.scrollTop = (y ?? middle) * height - frame.clientHeight / 2;
  }
  scale.addEventListener("click", event => {
    const full = !viewer.hasAttribute("data-full");
    showSize(full);
    if (full && !event.detail) frame.focus({ preventScroll: true });
  });
  image.addEventListener("click", event => {
    const box = image.getBoundingClientRect();
    showSize(!viewer.hasAttribute("data-full"), (event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height);
  });
  close.addEventListener("click", () => viewer.close());
  viewer.addEventListener("click", event => { if (event.target === viewer) viewer.close(); });
  for (const picture of screens.querySelectorAll("picture")) {
    const preview = picture.querySelector("img");
    const label = picture.nextElementSibling.textContent;
    const zoom = document.createElement("button");
    zoom.type = "button";
    zoom.setAttribute("aria-haspopup", "dialog");
    zoom.setAttribute("aria-label", screens.dataset.zoom + " " + preview.alt);
    picture.replaceWith(zoom);
    zoom.append(picture);
    if (zoom.closest(".computers")) {
      const lens = document.createElement("span");
      lens.className = "lens";
      lens.setAttribute("aria-hidden", "true");
      if (zoom.closest("#only-windows")) {
        lens.append(document.createElement("span"), document.createElement("span"));
      }
      const focus = () => {
        lens.style.setProperty("--capture", "url(" + JSON.stringify(preview.currentSrc || preview.src) + ")");
        if (!lens.isConnected) zoom.append(lens);
      };
      preview.addEventListener("load", focus);
      if (preview.naturalWidth) focus();
    }
    zoom.addEventListener("click", () => {
      windows = Boolean(zoom.closest("#only-windows"));
      image.src = preview.currentSrc || preview.src;
      const width = Number(preview.getAttribute("width"));
      image.width = width;
      image.height = Number(preview.getAttribute("height"));
      image.alt = preview.alt;
      platformName.textContent = label;
      viewer.setAttribute("aria-label", preview.alt);
      showSize(false);
      viewer.showModal();
      // Match one source pixel to one display pixel on high-density phones.
      // If fit already uses that detail, allow a further look at CSS size.
      const pixels = width / Math.max(1, devicePixelRatio);
      image.style.setProperty("--pixel-width", (pixels > image.clientWidth ? pixels : width) + "px");
      close.focus({ preventScroll: true });
    });
  }
}
