import { computed, effect, signal } from "nsh";
import { api } from "../api";
import type { TimelineDay } from "../backendTypes";
import { ready, revision } from "../session";
import { action, read } from "../useResource";
import { mergePages, type ExtraPages } from "./projectPaging";

// Revalidate the first page on a timer. Older pages are fetched once at the
// user's request and rebuilt with fresh cursors after navigation or an edit.
export function projectProgress(id: string, place: { depth: number }) {
  const more = action(),
    extra = signal<ExtraPages>();
  let restored: number | undefined;
  const key = () => id + "/" + revision();
  const first = read(
    async (signal) => {
      const version = revision(),
        head = await api.timeline({ project_id: id });
      signal.throwIfAborted();
      if (version !== restored) {
        const days: TimelineDay[] = [];
        let cursor = head.next_cursor;
        for (let i = 0; cursor && i < place.depth; i++) {
          const next = await api.timeline({ project_id: id }, cursor);
          signal.throwIfAborted();
          days.push(...next.days);
          cursor = next.next_cursor === cursor ? null : next.next_cursor;
        }
        extra.set({ revision: version, days, next_cursor: cursor });
        restored = version;
      }
      return head;
    },
    { key, enabled: ready, interval: 180000 },
  );
  const page = computed(() => mergePages(first.value(), extra(), revision()));
  effect(() => {
    key();
    more.clear();
  });
  function load() {
    const cursor = page()?.next_cursor,
      version = revision();
    if (!cursor || more.busy() || first.busy() || !ready()) return;
    void more.run(
      () => api.timeline({ project_id: id }, cursor),
      (next) => {
        if (version !== revision() || page()?.next_cursor !== cursor) return;
        place.depth++;
        const previous = extra();
        const days = previous?.revision === version ? previous.days : [];
        extra.set({
          revision: version,
          days: [...days, ...next.days],
          next_cursor: next.next_cursor === cursor ? null : next.next_cursor,
        });
      },
    );
  }
  return {
    page,
    load,
    error: first.error,
    reload: first.reload,
    moreError: more.error,
    busy: () => more.busy() || first.busy(),
  };
}
