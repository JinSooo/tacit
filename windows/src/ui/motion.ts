export const quietMotion = "(prefers-reduced-motion: reduce), (forced-colors: active)";

// Shortening a CSS animation alone can rewind it when the duration changes
// back. Finish the current pass, including delayed brushes, before resuming.
function finishEffects() {
  for (const animation of document.getAnimations?.() ?? []) {
    if (!("transitionProperty" in animation) && animation.playState === "running"
      && animation.effect?.getComputedTiming().endTime !== Infinity) animation.finish();
  }
}

/** Track the input, not focus-visible: a mouse click can also focus a text field. */
export function trackInputMode() {
  const root = document.documentElement;
  const quiet = window.matchMedia(quietMotion);
  const keys = () => {
    if (root.hasAttribute("data-keyboard")) return;
    finishEffects();
    root.setAttribute("data-keyboard", "");
  };
  const pointer = () => {
    if (!root.hasAttribute("data-keyboard")) return;
    root.removeAttribute("data-keyboard");
    finishEffects();
  };
  const visibility = () => { if (document.hidden) finishEffects(); };
  window.addEventListener("keydown", keys, true);
  window.addEventListener("pointerdown", pointer, true);
  quiet.addEventListener("change", finishEffects);
  document.addEventListener("visibilitychange", visibility);
  return () => {
    window.removeEventListener("keydown", keys, true);
    window.removeEventListener("pointerdown", pointer, true);
    quiet.removeEventListener("change", finishEffects);
    document.removeEventListener("visibilitychange", visibility);
    root.removeAttribute("data-keyboard");
  };
}

/** Check at the moment of the action. Changing preferences later must not replay it. */
export function canAnimate() {
  return !document.hidden && !document.documentElement.hasAttribute("data-keyboard")
    && !window.matchMedia(quietMotion).matches;
}
