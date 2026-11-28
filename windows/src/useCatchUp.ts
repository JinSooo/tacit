import { useEffect, useRef } from "react";

/**
 * Today's timeline asks for a catch-up summary whenever it has just read the day's data, not only when it was
 * opened: records can arrive, or the last summary can age past 30 minutes, while the window stays open.
 * The native command decides whether one is due; this only limits how often it is asked, and asks again
 * at the next read if the question itself failed.
 */
export function useCatchUp(active: boolean, data: unknown, check: () => Promise<unknown>, interval = 30_000) {
  const last = useRef<number>(undefined);
  useEffect(() => {
    if (!active || data === undefined) return;
    const now = Date.now();
    if (last.current !== undefined && now - last.current < interval) return;
    last.current = now;
    check().catch(() => { last.current = undefined; });
    // `check` and `interval` do not change what a new read means.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, data]);
}
