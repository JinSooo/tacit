import { useEffect, useState } from "react";
import { useReaderVersion } from "./ReaderState";

type Resource<T> = { data?: T; error?: unknown };
type Stored<T> = Resource<T> & { key: string; version: string };

export function useResource<T>(key: string, load: (signal: AbortSignal) => Promise<T>, interval = 0, enabled = true, revision = 0): Resource<T> {
  const version = useReaderVersion();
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
        if (!controller.signal.aborted) setState({ key, version, data });
      } catch (error) {
        if (!controller.signal.aborted) setState(previous => ({ key, version, data: previous?.key === key && previous.version === version ? previous.data : undefined, error }));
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
  }, [key, load, interval, enabled, revision, version]);
  return enabled && state?.key === key && state.version === version ? state : {};
}
