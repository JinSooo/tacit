import { act } from "react";

export async function expectCompositionBlocksSubmit(form: HTMLFormElement, input: HTMLInputElement | HTMLTextAreaElement) {
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  if (submit.disabled) throw new Error("Expected a valid edit before starting composition");
  // Moving between fields fires the previous input's composition-reset handler.
  await act(async () => { input.focus(); });
  // Happy DOM does not give React's composition plugin a native CompositionEvent implementation.
  const key = Object.keys(input).find(name => name.startsWith("__reactProps"))!;
  const props = (input as unknown as Record<string, Record<string, () => void>>)[key];
  await act(async () => { props.onCompositionStart?.(); });
  if (!submit.disabled) throw new Error("Expected Save to be disabled during composition");
  if (document.activeElement !== input) throw new Error("Expected the IME input to keep focus");
  await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await act(async () => { props.onCompositionEnd?.(); });
  if (submit.disabled) throw new Error("Expected Save to be available after composition");
}
