import { useContext, useEffect, useRef, useState } from "react";
import { FrontPage } from "./Toolbar";

/** Counts time only while the element is on the front page and inside its scroll viewport. */
export function useSeen<T extends HTMLElement>(seen: () => void, delay = 0) {
  const [element, ref] = useState<T | null>(null);
  const front = useContext(FrontPage);
  const notify = useRef(seen);
  notify.current = seen;

  useEffect(() => {
    if (!front || !element || typeof IntersectionObserver === "undefined") return;
    let inView = false, reported = false;
    let timer: number | undefined;
    const visible = () => inView && document.visibilityState === "visible";
    const report = () => {
      if (reported || !visible()) return;
      reported = true;
      notify.current();
    };
    const check = () => {
      window.clearTimeout(timer);
      if (reported || !visible()) return;
      if (delay) timer = window.setTimeout(report, delay);
      else report();
    };
    const observer = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      inView = !!entry?.isIntersecting && entry.intersectionRatio > 0;
      check();
    });
    observer.observe(element);
    document.addEventListener("visibilitychange", check);
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, [delay, element, front]);
  return ref;
}

/** Observe the place a notice will occupy, even before it has anything to show. */
export function useMomentViewport() {
  const [element, ref] = useState<HTMLElement | null>(null);
  const [visible, setVisible] = useState(false);
  const front = useContext(FrontPage);
  useEffect(() => {
    if (!element || !front) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      const entry = entries.at(-1);
      setVisible(!!entry?.isIntersecting && entry.intersectionRatio > 0);
    });
    observer.observe(element);
    return () => { observer.disconnect(); setVisible(false); };
  }, [element, front]);
  return [ref, front && visible] as const;
}

/** A hint is shown in at most three runs of the app, and never again once someone has done what it says. */
export type Hint = "timeline" | "conversation";
const limit = 3, done = -1;
const key = (hint: Hint) => `tacit.hint.${hint}`;
const before = new Map<Hint, number>();

function earlierRuns(hint: Hint) {
  if (!before.has(hint)) before.set(hint, Number(localStorage.getItem(key(hint))) || 0);
  return before.get(hint)!;
}

export function hintWanted(hint: Hint) {
  const runs = earlierRuns(hint);
  return localStorage.getItem(key(hint)) !== String(done) && runs >= 0 && runs < limit;
}
/** Call when the hint is on screen. Seeing it again in the same run does not count. */
export function hintSeen(hint: Hint) {
  if (hintWanted(hint)) localStorage.setItem(key(hint), String(earlierRuns(hint) + 1));
}
export const completeHint = (hint: Hint) => localStorage.setItem(key(hint), String(done));
