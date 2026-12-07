// Home page motion and the small working demos. Every animation plays once, when its result is in view;
// with reduced motion everything is simply there.
const motion = !matchMedia("(prefers-reduced-motion: reduce)").matches && "IntersectionObserver" in window;
const later = (ms, fn) => setTimeout(fn, ms);

function onceInView(el, fn, options = { rootMargin: "0px 0px -18% 0px", threshold: 0.2 }) {
  if (!el) return;
  if (!motion) { fn(); return; }
  const io = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      io.disconnect();
      fn();
    }
  }, options);
  io.observe(el);
}

// ---------- The name moves to the header once the hero name has scrolled under it ----------
const nav = document.getElementById("nav");
const heroName = document.querySelector("[data-hero-name]");
if (nav && heroName) {
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(([entry]) => {
      nav.toggleAttribute("data-brand", !entry.isIntersecting && entry.boundingClientRect.top < nav.offsetHeight);
    }, { rootMargin: `-${nav.offsetHeight}px 0px 0px 0px`, threshold: 0 });
    io.observe(heroName);
  } else {
    nav.setAttribute("data-brand", "");
  }
}

// ---------- The day sheet: rows open to their original words ----------
const sheet = document.getElementById("hero-sheet");
if (sheet) {
  const rows = [...sheet.querySelectorAll("[data-row]")];
  const segments = [...sheet.querySelectorAll(".sheet-track i")];
  let touched = false;

  rows.forEach((row, i) => row.style.setProperty("--i", String(i)));
  segments.forEach((seg, i) => seg.style.setProperty("--n", String(i)));

  const setOpen = (row, open) => {
    row.toggleAttribute("data-open", open);
    row.querySelector(".row-head")?.setAttribute("aria-expanded", String(open));
    const seg = segments[Number(row.dataset.seg)];
    if (seg) seg.classList.toggle("is-on", open);
  };

  for (const row of rows) {
    row.querySelector(".row-head")?.addEventListener("click", () => {
      touched = true;
      const open = !row.hasAttribute("data-open");
      for (const other of rows) if (other !== row) setOpen(other, false);
      setOpen(row, open);
    });
  }

  const auto = sheet.querySelector("[data-autoopen]");
  const finish = () => { if (!touched && auto) setOpen(auto, true); };

  const summary = sheet.querySelector("[data-write]");
  let writeTime = 0;
  if (motion && summary) {
    // Write the overview out character by character (word by word in English), the way the app does.
    const text = summary.textContent;
    const parts = document.documentElement.lang.startsWith("zh") ? [...text] : text.split(/(\s+)/);
    const step = document.documentElement.lang.startsWith("zh") ? 22 : 55;
    summary.setAttribute("aria-label", text);
    summary.textContent = "";
    let d = 0;
    for (const part of parts) {
      if (/^\s+$/.test(part)) { summary.append(part); continue; }
      const span = document.createElement("span");
      span.className = "ch";
      span.setAttribute("aria-hidden", "true");
      span.style.setProperty("--d", `${d}ms`);
      span.textContent = part;
      summary.append(span);
      d += step;
    }
    writeTime = d + 320;
  }

  if (!motion) {
    sheet.classList.add("is-ready", "is-date", "is-write", "is-bar", "is-rows");
    finish();
  } else {
    requestAnimationFrame(() => sheet.classList.add("is-ready"));
    later(260, () => sheet.classList.add("is-date"));
    later(560, () => sheet.classList.add("is-write"));
    const barAt = 560 + Math.min(writeTime, 1300);
    later(barAt, () => sheet.classList.add("is-bar"));
    later(barAt + 260, () => sheet.classList.add("is-rows"));
    later(barAt + 260 + rows.length * 90 + 900, finish);
  }
}

// ---------- Chapters: the dot on the axis takes ink when the reader arrives ----------
for (const chapter of document.querySelectorAll(".chapter")) {
  onceInView(chapter.querySelector(".chapter-head") ?? chapter, () => chapter.classList.add("is-inked"),
    { rootMargin: "0px 0px -38% 0px", threshold: 0 });
}

// ---------- Sources: each line settles into its ink tone ----------
const ink = document.querySelector("[data-ink]");
onceInView(ink, () => ink.classList.add("is-in"), { rootMargin: "0px 0px -20% 0px", threshold: 0.08 });

// ---------- Mini app: tabs, and a search that types itself once ----------
const app = document.querySelector("[data-app]");
if (app) {
  const tabs = [...app.querySelectorAll("[role='tab']")];
  const select = (tab, focus) => {
    for (const t of tabs) {
      const on = t === tab;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
      const pane = document.getElementById(t.getAttribute("aria-controls"));
      if (!pane) continue;
      pane.hidden = !on;
      pane.classList.toggle("is-shown", on && motion);
    }
    if (focus) tab.focus();
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => select(tab, false));
    tab.addEventListener("keydown", (event) => {
      const next = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
      if (!next) return;
      event.preventDefault();
      select(tabs[(i + next + tabs.length) % tabs.length], true);
    });
  });

  const query = app.querySelector("[data-type]");
  const hits = [...app.querySelectorAll("#app-search .hit, #app-search .app-day")];
  hits.forEach((hit, i) => hit.style.setProperty("--i", String(i)));
  if (motion && query) {
    const word = query.dataset.type;
    app.setAttribute("data-typing", "");
    query.textContent = "";
    query.classList.add("is-typing");
    onceInView(app, () => {
      const chars = [...word];
      let n = 0;
      const type = () => {
        n += 1;
        query.textContent = chars.slice(0, n).join("");
        if (n < chars.length) later(document.documentElement.lang.startsWith("zh") ? 220 : 110, type);
        else later(380, () => { app.removeAttribute("data-typing"); later(900, () => query.classList.remove("is-typing")); });
      };
      later(500, type);
    }, { rootMargin: "0px 0px -30% 0px", threshold: 0.3 });
  }
}

// ---------- Terminal: the conversation arrives line by line ----------
const term = document.querySelector("[data-term]");
if (term && motion) {
  const lines = [...term.querySelectorAll(".term-line:not(.term-cmd)")];
  term.setAttribute("data-play", "");
  onceInView(term, () => {
    let t = 300;
    for (const line of lines) {
      later(t, () => line.classList.add("is-in"));
      t += line.classList.contains("term-context") ? 620
        : line.classList.contains("term-tool") ? 520
        : line.querySelector("b[lang]") ? 700
        : 460;
    }
  }, { rootMargin: "0px 0px -12% 0px", threshold: 0 });
}

// ---------- Closing: the ensō is written in one stroke ----------
const enso = document.querySelector("[data-enso]");
onceInView(enso, () => enso.classList.add("is-drawn"), { rootMargin: "0px 0px -20% 0px", threshold: 0.6 });
