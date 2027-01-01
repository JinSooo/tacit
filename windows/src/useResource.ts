import { batch, cleanup, computed, context, effect, signal, untracked } from "nsh";
import { RequestError } from "./api";
import { cutResourceEpoch, subscribeCutResources } from "./segment-delete/withdrawal";

export const visible = signal(true);
export const foreground = context<() => boolean>(() => true);
const epoch = signal(cutResourceEpoch());
subscribeCutResources(() => epoch.set(cutResourceEpoch()));

// A focus event is shared by all visible readers so concurrent status reads
// can share a request, regardless of microtask timing in the native bridge.
const wakeups = new Set<() => void>();
export function readerFocused() {
  for (const wake of [...wakeups]) wake();
}

// Compare the JSON values already on screen. Polling returns new objects even for
// identical content. Never serialize, log or keep an extra copy of the text.
export function sameSnapshot(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a))
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameSnapshot(item, b[i]));
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameSnapshot(a[key as keyof typeof a], b[key as keyof typeof b]))
  );
}

export interface ReadOptions {
  /** A new identity always clears the old data before rendering. */
  key?: () => string;
  enabled?: () => boolean;
  interval?: number | (() => number);
  revision?: () => number;
  equal?: (previous: unknown, next: unknown) => boolean;
}

/** Reads belong to the component that created them. Ignore late completions
 * after a page closes, the backend switches or a deletion withdraws data. */
export function read<T>(load: (signal: AbortSignal) => Promise<T>, options: ReadOptions = {}) {
  const inFront = foreground();
  const value = signal<T>();
  const error = signal<unknown>();
  const busy = signal(false);
  const refresh = signal(0);
  const key = computed(() => (options.enabled?.() === false ? undefined : (options.key?.() ?? "") + "/" + epoch()));
  const reload = () => refresh.update((n) => n + 1);
  let previous: string | undefined, loadedRevision: number | undefined;
  effect(() => {
    const current = key();
    const revision = options.revision?.();
    refresh();
    if (current !== previous || current === undefined) {
      previous = current;
      batch(() => {
        value.set(undefined);
        error.set(undefined);
        busy.set(false);
      });
    }
    if (current === undefined || !inFront() || (options.interval && !visible())) {
      busy.set(false);
      return;
    }
    const controller = new AbortController();
    const request = controller.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const live = () => !request.aborted && current === key() && revision === options.revision?.();
    let running = false,
      pending = false;
    const run = async () => {
      if (!live()) return;
      if (running) {
        pending = true;
        return;
      }
      running = true;
      clearTimeout(timer);
      busy.set(true);
      try {
        const data = await load(request);
        if (live())
          batch(() => {
            loadedRevision = revision;
            error.set(undefined);
            if (!options.equal?.(value(), data)) value.set(data);
          });
      } catch (e) {
        if (live())
          batch(() => {
            if (
              loadedRevision !== revision ||
              (e instanceof RequestError && (e.status === 401 || e.status === 403 || e.reason === "permission_denied"))
            )
              value.set(undefined);
            error.set(e);
          });
      } finally {
        running = false;
        if (live()) {
          if (pending) {
            pending = false;
            void run();
          } else {
            busy.set(false);
            if (options.interval && visible())
              timer = setTimeout(run, typeof options.interval === "function" ? options.interval() : options.interval);
          }
        }
      }
    };
    const wake = () => untracked(() => void run());
    if (options.interval) wakeups.add(wake);
    wake();
    return () => {
      controller.abort();
      clearTimeout(timer);
      wakeups.delete(wake);
    };
  });
  return { value, error, busy, reload };
}

// Submit once, keep edits on failure, and let closing the form prevent a
// late reply from changing whatever page the user moved to.
export function action() {
  const busy = signal(false),
    error = signal<unknown>();
  let live = true;
  cleanup(() => {
    live = false;
  });
  async function run<T>(submit: () => Promise<T>, success?: (result: T) => void) {
    if (!live || busy()) return;
    batch(() => {
      busy.set(true);
      error.set(undefined);
    });
    try {
      const result = await submit();
      if (live) success?.(result);
    } catch (e) {
      if (live) error.set(e);
    } finally {
      if (live) busy.set(false);
    }
  }
  return { busy, error, run, clear: () => error.set(undefined) };
}
