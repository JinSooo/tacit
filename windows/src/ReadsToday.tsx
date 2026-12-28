import { useEffect, useState } from "react";
import { api } from "./api";
import { toDayKey } from "./dates";
import type { Lang } from "./i18n";
import { canAnimate } from "./ui/motion";
import { words } from "./words";

const duration = 900;

/** Counts up from what this window showed last, so that coming back tells how much happened meanwhile. */
function useCountUp(count: number, scope: string) {
  const [shown, setShown] = useState<number>();
  useEffect(() => {
    let active = true, frame = 0;
    async function show() {
      if (document.visibilityState === "hidden") return;
      const from = count ? await api.readsShown(toDayKey(new Date()), scope, count).catch(() => null) : null;
      if (!active) return;
      cancelAnimationFrame(frame);
      if (from === null || from >= count || !canAnimate()) {
        setShown(count);
        return;
      }
      const start = performance.now();
      const step = () => {
        const rest = canAnimate() ? 1 - Math.min(1, (performance.now() - start) / duration) : 0;
        setShown(Math.round(count - (count - from) * rest ** 3));
        if (rest) frame = requestAnimationFrame(step);
      };
      step();
    }
    void show();
    document.addEventListener("visibilitychange", show);
    return () => {
      active = false;
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", show);
    };
  }, [count, scope]);
  return shown;
}

/** How often AI tools looked something up today. Leads to what they read. */
export function ReadsToday({ count, scope, lang, className, open }: {
  count: number; scope: string; lang: Lang; className: string; open: () => void;
}) {
  const shown = useCountUp(count, scope), t = words(lang);
  return shown ? <button type="button" className={className} title={t.seeAgentReads} onClick={open}>{t.agentReadsToday(shown)}</button> : null;
}
