import { api } from "../api";

import { generation, primary, ready, revision } from "../session";
import { read } from "../useResource";

const RECHECK_DELAY = 3_000;

export function projectList() {
  let last: { generation: number; ids: Set<string> } | undefined;
  return read(
    async (signal) => {
      const key = generation();
      let items = await api.projects();
      const page = primary(),
        id = page.page === "project" ? page.id : undefined;
      if (id && last?.generation === key && last.ids.has(id) && !items.some((p) => p.id === id)) {
        // A partial projection refresh can temporarily omit the open project.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, RECHECK_DELAY);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
        signal.throwIfAborted();
        items = await api.projects();
      }
      signal.throwIfAborted();
      last = { generation: key, ids: new Set(items.map((p) => p.id)) };
      return items;
    },
    { key: () => String(generation()), revision, enabled: ready, interval: 15000 },
  );
}
