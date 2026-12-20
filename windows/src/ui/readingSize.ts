/** Reading pages can be enlarged with Ctrl + / − / 0. Settings, the sidebar, the toolbar and dialogs stay as they are. */
const preference = "tacit.textSize";
const sizes = [15, 17, 19, 21];

function saved() {
  const size = Number(localStorage.getItem(preference));
  return sizes.includes(size) ? size : sizes[0];
}

export function applyReadingSize() {
  document.documentElement.style.setProperty("--reading-scale", String(saved() / sizes[0]));
}

export function readingSizeLimits() {
  const size = saved();
  return { smallest: size === sizes[0], largest: size === sizes.at(-1) };
}

/** `0` goes back to the normal size. */
export function changeReadingSize(step: -1 | 0 | 1) {
  const index = step ? Math.max(0, Math.min(sizes.length - 1, sizes.indexOf(saved()) + step)) : 0;
  if (index) localStorage.setItem(preference, String(sizes[index]));
  else localStorage.removeItem(preference);
  applyReadingSize();
}
