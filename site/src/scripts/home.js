// Home page motion and the small working demos. Every animation plays once, when its result is in view;
// with reduced motion everything is simply there.
const motion = !matchMedia("(prefers-reduced-motion: reduce)").matches && "IntersectionObserver" in window;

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
  const setOpen = (row, open) => {
    row.toggleAttribute("data-open", open);
    row.querySelector(".row-head")?.setAttribute("aria-expanded", String(open));
    const seg = segments[Number(row.dataset.seg)];
    if (seg) seg.classList.toggle("is-on", open);
  };

  for (const row of rows) {
    row.querySelector(".row-head")?.addEventListener("click", () => {
      const open = !row.hasAttribute("data-open");
      for (const other of rows) if (other !== row) setOpen(other, false);
      setOpen(row, open);
    });
  }

}

// ---------- Chapters: the dot on the axis takes ink when the reader arrives ----------
for (const chapter of document.querySelectorAll(".chapter")) {
  onceInView(chapter.querySelector(".chapter-head") ?? chapter, () => chapter.classList.add("is-inked"),
    { rootMargin: "0px 0px -38% 0px", threshold: 0 });
}

// ---------- Search and project views ----------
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

  const narrow = matchMedia("(max-width: 760px)");
  const syncTabs = () => app.querySelector("[role=tablist]").setAttribute("aria-orientation", narrow.matches ? "horizontal" : "vertical");
  syncTabs();
  narrow.addEventListener("change", syncTabs);
}

// ---------- Closing: the ensō is written in one stroke ----------
const enso = document.querySelector("[data-enso]");
onceInView(enso, () => enso.classList.add("is-drawn"), { rootMargin: "0px 0px -20% 0px", threshold: 0.6 });
