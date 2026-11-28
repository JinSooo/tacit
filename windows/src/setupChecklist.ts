// The first-run checklist opens whenever something unfinished is not covered by what the user collapsed it with,
// and remembers a manual collapse until a new item needs attention (same rules as the Mac checklist).

export const isExpanded = (unfinished: ReadonlySet<string>, collapsedWith: ReadonlySet<string>) =>
  ![...unfinished].every(item => collapsedWith.has(item));

/** What to remember after the lists changed: nothing once it must open, otherwise the collapse minus finished items. */
export function rememberedCollapse(unfinished: ReadonlySet<string>, completed: ReadonlySet<string>, collapsedWith: ReadonlySet<string>) {
  return isExpanded(unfinished, collapsedWith) ? new Set<string>() : new Set([...collapsedWith].filter(item => !completed.has(item)));
}

/** A summary model counts as connected after a real summarizing round, or after the saved model passed a connection test. */
export const modelConnected = (lastOkAt: string | null | undefined, testedAt: string | null | undefined) => Boolean(lastOkAt || testedAt);

const storageKey = "tacit.setupCollapsedWith";
export function readCollapsed(): Set<string> {
  try { return new Set((localStorage.getItem(storageKey) ?? "").split("|").filter(Boolean)); } catch { return new Set(); }
}
export function writeCollapsed(items: ReadonlySet<string>) {
  try { localStorage.setItem(storageKey, [...items].sort().join("|")); } catch { /* the choice just isn't remembered */ }
}
