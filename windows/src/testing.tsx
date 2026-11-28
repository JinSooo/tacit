// Minimal DOM rendering helpers for component tests (bun test + happy-dom).
// A test file calls `installDom()` in `beforeAll` and `removeDom()` in `afterAll`, so other test files in the same run keep the real globals.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

export function installDom() {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: "http://localhost/" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}
export async function removeDom() {
  if (GlobalRegistrator.isRegistered) await GlobalRegistrator.unregister();
}
// Some modules read browser globals while they load.
installDom();

export interface Rendered { container: HTMLElement; rerender: (node: ReactNode) => void; unmount: () => Promise<void> }

export async function render(node: ReactNode): Promise<Rendered> {
  const container = document.createElement("div");
  document.body.append(container);
  const root: Root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    rerender: (next: ReactNode) => root.render(next),
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

/** Lets pending promises and effects settle. */
export const settle = (ms = 0) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });

export const click = (element: Element | null | undefined) => {
  if (!element) throw new Error("Element to click was not found");
  return act(async () => { element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
};

export const byText = (container: ParentNode, selector: string, text: string) =>
  [...container.querySelectorAll(selector)].find(element => element.textContent?.includes(text));

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
