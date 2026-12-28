import { useEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { native } from "../api";
import { quietMotion } from "../ui/motion";

const rest = [5.6, 12.4, 18, 10, 4.8];
const opacity = [0.54, 0.8, 1, 0.8, 0.54];

export function ListeningMark() {
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!native) return;
    const bars = mark.current?.querySelectorAll("i");
    if (!bars) return;
    const motion = window.matchMedia(quietMotion);
    let generation = 0, pending = false, refresh: number | undefined, stale: number | undefined;
    const levels = rest.map(() => 0);

    // Five real samples at the panel's existing 100 ms cadence. CSS interpolates
    // between samples. Silence leaves the static mark with no drawing timer.
    const reset = () => {
      window.clearTimeout(stale);
      levels.fill(0);
      bars.forEach(bar => bar.style.removeProperty("transform"));
    };
    const read = async () => {
      if (pending) return;
      const started = generation;
      pending = true;
      const level = await invoke<number>("panel_audio_level").catch(() => 0);
      if (started !== generation) return;
      pending = false;
      if (!level && !levels.some(Boolean)) return;
      levels.shift();
      levels.push(level);
      bars.forEach((bar, i) => {
        bar.style.transform = `scaleY(${(4 + 14 * levels[i]) / rest[i]})`;
      });
      // A missing reply and a run of zeroes settle in the same ~400 ms,
      // including the CSS transition back to the resting waveform.
      if (level) {
        window.clearTimeout(stale);
        stale = window.setTimeout(reset, 300);
      }
    };
    const stop = () => {
      generation++;
      pending = false;
      window.clearInterval(refresh);
      reset();
    };
    const sync = () => {
      stop();
      if (motion.matches || document.hidden) return;
      refresh = window.setInterval(read, 100);
      void read();
    };
    motion.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    sync();
    return () => {
      stop();
      motion.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);
  return <span ref={mark} className="panel-listening" aria-hidden>
    {rest.map((height, i) => <i key={i} style={{ height: height * 0.73, opacity: opacity[i] }} />)}
  </span>;
}
