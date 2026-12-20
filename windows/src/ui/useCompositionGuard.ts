import { useRef, useState } from "react";

/** Keep the input focused while the IME is still choosing text. */
export function useCompositionGuard() {
  const active = useRef(false);
  const [composing, setComposing] = useState(false);
  function update(value: boolean) {
    active.current = value;
    setComposing(value);
  }
  return {
    composing,
    canSubmit: () => !active.current,
    inputEvents: { onCompositionStart: () => update(true), onCompositionEnd: () => update(false), onBlur: () => update(false) },
  };
}
