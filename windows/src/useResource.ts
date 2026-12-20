import { useEffect, useState, useSyncExternalStore } from "react";
import { useReaderVersion } from "./ReaderState";
import { cutResourceEpoch, subscribeCutResources } from "./segment-delete/withdrawal";

type Resource<T> = { data?: T; error?: unknown };
type Stored<T> = Resource<T> & { key: string; version: string; epoch: number };

let readerVisible = true;
const readerVisibilityChanged = "tacit-reader-visibility";

export function setResourceWindowVisible(visible: boolean) {
  if (readerVisible === visible) return;
  readerVisible = visible;
  window.dispatchEvent(new Event(readerVisibilityChanged));
}

export function useResource<T>(key: string, load: (signal: AbortSignal) => Promise<T>, interval: number | ((data?: T) => number) = 0, enabled = true, revision = 0): Resource<T> {
  const version = useReaderVersion();
  const epoch = useSyncExternalStore(subscribeCutResources, cutResourceEpoch);
  const [state, setState] = useState<Stored<T>>();
  if (state && state.epoch !== epoch) setState(undefined);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let running = false;
    let delay: number | undefined;
    async function refresh() {
      if (running) return;
      running = true;
      try {
        const data = await load(controller.signal);
        if (typeof interval === "function") delay = interval(data);
        if (!controller.signal.aborted && epoch === cutResourceEpoch()) setState({ key, version, epoch, data });
      } catch (error) {
        if (!controller.signal.aborted && epoch === cutResourceEpoch()) setState(previous => ({
          key, version, epoch, data: previous?.key === key && previous.version === version && previous.epoch === epoch ? previous.data : undefined, error,
        }));
      } finally {
        running = false;
        if (typeof interval === "function" && !controller.signal.aborted && visible()) {
          timer = window.setTimeout(refresh, delay ?? interval());
        }
      }
    }
    if (!interval) {
      void refresh();
      return () => controller.abort();
    }
    let timer: number | undefined;
    const visible = () => readerVisible && !document.hidden;
    const focus = () => {
      if (!visible()) return;
      if (typeof interval === "function") window.clearTimeout(timer);
      void refresh();
    };
    const visibility = () => {
      window.clearInterval(timer);
      if (!visible()) return;
      void refresh();
      if (typeof interval === "number") timer = window.setInterval(refresh, interval);
    };
    visibility();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("focus", focus);
    window.addEventListener(readerVisibilityChanged, visibility);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("focus", focus);
      window.removeEventListener(readerVisibilityChanged, visibility);
    };
  }, [key, load, interval, enabled, revision, version, epoch]);
  // Going back to a page or changing something reads it again. What is on screen stays until the new answer arrives;
  // if that fails, the old one is withdrawn, because it may have been deleted meanwhile.
  return enabled && state?.key === key && state.epoch === epoch && (state.version === version || state.error === undefined) ? state : {};
}
