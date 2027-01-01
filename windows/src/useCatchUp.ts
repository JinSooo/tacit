import { effect, untracked } from "nsh";

// A new read may include late records. The native command checks whether
// summarization is due. Failed checks may be retried at the very next read.
export function catchUp<T>(current: () => T | undefined, check: (data: T) => Promise<unknown>, interval = 30000) {
  let last: number | undefined;
  effect(() => {
    const data = current(),
      now = Date.now();
    if (data === undefined || (last !== undefined && now - last < interval)) return;
    last = now;
    untracked(
      () =>
        void check(data).catch(() => {
          if (last === now) last = undefined;
        }),
    );
  });
}
