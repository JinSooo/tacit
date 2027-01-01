import { cleanup, context, type JSX, type Signal } from "nsh";

// A screen owns the commands and their state. Only their placement belongs
// to the reader. Detach callbacks when a screen leaves or access is withdrawn.
export type PageTools = { leading?: () => JSX.Element; trailing?: () => JSX.Element };
export const toolbar = context<Signal<PageTools | undefined> | undefined>(undefined);
export function usePageTools(tools: PageTools) {
  const slot = toolbar();
  if (!slot) return;
  slot.set(tools);
  cleanup(() => slot.update((current) => (current === tools ? undefined : current)));
}
