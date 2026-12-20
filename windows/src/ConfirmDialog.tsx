import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

export function ConfirmDialog({ title, titleAction, initialFocus, children, close }: {
  title: string; titleAction?: ReactNode; initialFocus?: RefObject<HTMLElement | null>; children: ReactNode; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  // Remember the trigger before React mounts an autoFocus field. A menu has already
  // returned focus to its button by then. Don't steal focus from a replacement dialog.
  const [opener] = useState(() => document.activeElement);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    initialFocus?.current?.focus({ preventScroll: true });
    return () => {
      element.close();
      queueMicrotask(() => {
        if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body) {
          opener.focus({ preventScroll: true });
        }
      });
    };
  }, [opener, initialFocus]);
  return <dialog ref={dialog} aria-label={title} onCancel={event => { event.preventDefault(); close(); }}>
    {titleAction ? <header className="dialog-heading"><h2>{title}</h2>{titleAction}</header> : <h2>{title}</h2>}
    {children}
  </dialog>;
}
