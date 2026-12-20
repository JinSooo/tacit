import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { native } from "../api";

const rest = [5.6, 12.4, 18, 10, 4.8];
const rate = [5.1, 6.3, 4.4, 7, 5.7];
const opacity = [0.54, 0.8, 1, 0.8, 0.54];

export function ListeningMark() {
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!native) return;
    const bars = mark.current?.querySelectorAll("i");
    if (!bars) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let stopped = false, pending = false, loudness = 0, presence = 0, lastReply = 0;
    const levels = rest.map(() => 0);
    const read = () => {
      if (pending || document.hidden || motion.matches) return;
      pending = true;
      void invoke<number>("panel_audio_level").then(level => {
        if (!stopped && !motion.matches && !document.hidden) {
          loudness = level;
          lastReply = performance.now();
        }
      }, () => { loudness = 0; }).finally(() => { pending = false; });
    };
    const reset = () => {
      loudness = 0;
      presence = 0;
      levels.fill(0);
      bars.forEach((bar, i) => { bar.style.height = `${rest[i] * 0.73}px`; });
    };
    const draw = () => {
      if (motion.matches || document.hidden) return;
      const time = performance.now();
      if (time - lastReply >= 500) loudness = 0;
      const now = time / 1_000;
      presence += ((loudness > 0 ? 1 : 0) - presence) * (loudness > 0 ? 0.3 : 0.22);
      bars.forEach((bar, i) => {
        const syllable = Math.max(0, Math.sin(now * rate[i] + i)) * 0.75 + Math.abs(Math.sin(now * 2.3 + i)) * 0.25;
        const target = loudness * syllable;
        levels[i] += (target - levels[i]) * (target > levels[i] ? 0.45 : 0.25);
        bar.style.height = `${(rest[i] + (4 + 14 * levels[i] - rest[i]) * presence) * 0.73}px`;
      });
    };
    const refresh = window.setInterval(read, 100);
    const animate = window.setInterval(draw, 1_000 / 30);
    motion.addEventListener("change", reset);
    document.addEventListener("visibilitychange", reset);
    read();
    return () => {
      stopped = true;
      clearInterval(refresh);
      clearInterval(animate);
      motion.removeEventListener("change", reset);
      document.removeEventListener("visibilitychange", reset);
    };
  }, []);
  return <span ref={mark} className="panel-listening" aria-hidden>
    {rest.map((height, i) => <i key={i} style={{ height: height * 0.73, opacity: opacity[i] }} />)}
  </span>;
}
