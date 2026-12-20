import { useCallback, useRef } from "react";
import { api } from "../api";
import type { Project } from "../backendTypes";
import { useResource } from "../useResource";

const RECHECK_DELAY = 3_000;

export function useProjectList(key: string, selected: string | undefined, enabled: boolean, revision: number) {
  const active = useRef(selected);
  active.current = selected;
  const latest = useRef<{ key: string; items: Project[] }>(undefined);
  const load = useCallback(async (signal: AbortSignal) => {
    let items = await api.projects();
    const id = active.current;
    if (id && latest.current?.key === key && latest.current.items.some(project => project.id === id)
      && !items.some(project => project.id === id)) {
      // An interrupted projection pull can briefly omit the open project.
      await new Promise<void>(resolve => {
        const timeout = window.setTimeout(resolve, RECHECK_DELAY);
        signal.addEventListener("abort", () => { window.clearTimeout(timeout); resolve(); }, { once: true });
      });
      signal.throwIfAborted();
      items = await api.projects();
    }
    signal.throwIfAborted();
    latest.current = { key, items };
    return items;
  }, [key]);
  return useResource(key, load, 15_000, enabled, revision);
}
