import { useEffect, useState, useSyncExternalStore } from "react";
import { useReaderVersion } from "./ReaderState";
import { cutResourceEpoch, subscribeCutResources } from "./segment-delete/withdrawal";

type Resource<T> = { data?: T; error?: unknown };
type Stored<T> = Resource<T> & { key: string; version: string; epoch: number };

let readerVisible = true;
const readerVisibilityChanged = "tacit-reader-visibility";

// Native events can run microtasks between listeners. Notify every reader from
// one callback so synchronous reads of the same status share a single request.
const readers = new Set<(event: Event) => void>();
function notifyReaders(event: Event) {
  for (const read of readers) read(event);
}

function watchWindow(read: (event: Event) => void) {
  if (!readers.size) {
    window.addEventListener("focus", notifyReaders);
    document.addEventListener("visibilitychange", notifyReaders);
    window.addEventListener(readerVisibilityChanged, notifyReaders);
  }
  readers.add(read);
  return () => {
    readers.delete(read);
    if (readers.size) return;
    window.removeEventListener("focus", notifyReaders);
    document.removeEventListener("visibilitychange", notifyReaders);
    window.removeEventListener(readerVisibilityChanged, notifyReaders);
  };
}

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
    const current = () => !controller.signal.aborted && epoch === cutResourceEpoch();
    const visible = () => readerVisible && !document.hidden;
    let running = false;
    let refreshPending = false;
    let delay: number | undefined;
    let timer: number | undefined;
    async function refresh() {
      if (running || !current() || (interval && !visible())) return;
      running = true;
      refreshPending = false;
      try {
        const data = await load(controller.signal);
        if (!current()) return;
        if (typeof interval === "function") delay = interval(data);
        setState({ key, version, epoch, data });
      } catch (error) {
        if (current()) setState(previous => ({
          key, version, epoch, data: previous?.key === key && previous.version === version && previous.epoch === epoch ? previous.data : undefined, error,
        }));
      } finally {
        running = false;
        if (interval && current() && visible()) {
          if (refreshPending) void refresh();
          else if (typeof interval === "function") timer = window.setTimeout(refresh, delay ?? interval());
        }
      }
    }
    if (!interval) {
      void refresh();
      return () => controller.abort();
    }
    const stopTimer = () => typeof interval === "function" ? window.clearTimeout(timer) : window.clearInterval(timer);
    const wake = (event?: Event) => {
      const focus = event?.type === "focus";
      if (!focus || typeof interval === "function") stopTimer();
      if (!visible() || !current()) {
        refreshPending = false;
        return;
      }
      // Only a return to the window requests a follow-up. Slow polls skip
      // intervening timer ticks instead of starting a continuous read loop.
      if (running) refreshPending = true;
      else void refresh();
      if (!focus && typeof interval === "number") timer = window.setInterval(refresh, interval);
    };
    const unwatch = watchWindow(wake);
    wake();
    return () => {
      controller.abort();
      stopTimer();
      unwatch();
    };
  }, [key, load, interval, enabled, revision, version, epoch]);
  // Going back to a page or changing something reads it again. What is on screen stays until the new answer arrives;
  // if that fails, the old one is withdrawn, because it may have been deleted meanwhile.
  return enabled && state?.key === key && state.epoch === epoch && (state.version === version || state.error === undefined) ? state : {};
}
