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
function selectTab(tab) {
  for (const item of tabs) {
    const selected = item === tab;
    item.setAttribute("aria-selected", String(selected));
    item.tabIndex = selected ? 0 : -1;
    document.getElementById(item.getAttribute("aria-controls")).hidden = !selected;
  }
  tab.focus();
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
