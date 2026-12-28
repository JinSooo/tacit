import { useLayoutEffect, useRef, type ReactNode } from "react";
import { canAnimate } from "../ui/motion";

export function RollingNumber({ value, children }: { value: number; children: ReactNode }) {
  const digits = useRef<HTMLSpanElement>(null);
  const last = useRef(value);
  useLayoutEffect(() => {
    const direction = Math.sign(value - last.current);
    last.current = value;
    if (!direction || !canAnimate()) return;
    const transition = digits.current?.animate?.([
      { transform: `translateY(${direction * 70}%)`, opacity: 0 },
      { transform: "translateY(0)", opacity: 1 },
    ], { duration: 240, easing: "ease-out" });
    return () => transition?.cancel();
  }, [value]);
  return <span className="panel-number"><span ref={digits}>{children}</span></span>;
}
