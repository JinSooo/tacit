import { useSyncExternalStore } from "react";

const idle = () => () => {};

/** Share a pending import with hover/focus. Only publish code, never replay the navigation that requested it. */
export function pageModule<T extends object>(load: () => Promise<T>) {
  let page: T | null | undefined;
  let loading = false;
  const listeners = new Set<() => void>();

  function finish(result: T | null) {
    loading = false;
    // A failed speculative load should not show an error on the first real visit.
    page = result ?? (listeners.size ? null : undefined);
    for (const notify of listeners) notify();
  }
  function preload() {
    if (page || loading) return;
    loading = true;
    void load().then(finish, () => finish(null));
  }
  function subscribe(notify: () => void) {
    listeners.add(notify);
    preload();
    return () => {
      listeners.delete(notify);
      if (!listeners.size && page === null) page = undefined;
    };
  }
  /** An active page is undefined while loading, null on failure. Call preload again to retry. */
  function usePage(active: boolean) {
    return useSyncExternalStore(active ? subscribe : idle, () => active ? page : undefined);
  }
  return { preload, usePage };
}
