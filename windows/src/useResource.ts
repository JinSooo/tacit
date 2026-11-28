import { useEffect, useState } from "react";

type Resource<T> = { data?: T; error?: unknown };
type Stored<T> = Resource<T> & { key: string };

export function useResource<T>(key: string, load: () => Promise<T>, interval = 0, enabled = true): Resource<T> {
  const [state, setState] = useState<Stored<T>>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let running = false;
    async function refresh() {
      if (running) return;
      running = true;
      try {
        const data = await load();
        if (active) setState({ key, data });
      } catch (error) {
        if (active) setState(previous => ({ key, data: previous?.key === key ? previous.data : undefined, error }));
      } finally {
        running = false;
      }
    }
    void refresh();
    if (!interval) return () => { active = false; };
    const timer = window.setInterval(refresh, interval);
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [key, load, interval, enabled]);
  return enabled && state?.key === key ? state : {};
}
