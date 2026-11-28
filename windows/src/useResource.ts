import { useEffect, useState } from "react";

type Resource<T> = { data?: T; error?: unknown };
type Stored<T> = Resource<T> & { key: string };

export function useResource<T>(key: string, load: (signal: AbortSignal) => Promise<T>, interval = 0, enabled = true, revision = 0): Resource<T> {
  const [state, setState] = useState<Stored<T>>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let running = false;
    async function refresh() {
      if (running) return;
      running = true;
      try {
        const data = await load(controller.signal);
        if (!controller.signal.aborted) setState({ key, data });
      } catch (error) {
        if (!controller.signal.aborted) setState(previous => ({ key, data: previous?.key === key ? previous.data : undefined, error }));
      } finally {
        running = false;
      }
    }
    void refresh();
    if (!interval) return () => controller.abort();
    const timer = window.setInterval(refresh, interval);
    window.addEventListener("focus", refresh);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [key, load, interval, enabled, revision]);
  return enabled && state?.key === key ? state : {};
}
