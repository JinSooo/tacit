import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";

export function ConfirmDialog({ title, titleAction, hideTitle, initialFocus, children, close }: {
  title: string; titleAction?: ReactNode; hideTitle?: boolean; initialFocus?: RefObject<HTMLElement | null>; children: ReactNode; close?: () => void;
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
  // A browser can issue a non-cancelable close request, including on a second
  // Escape. A required choice must opt out before the request is dispatched.
  return <dialog ref={dialog} aria-label={title} closedby={close ? undefined : "none"} onCancel={event => {
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    close?.();
  }}>
    {!hideTitle && (titleAction ? <header className="dialog-heading"><h2>{title}</h2>{titleAction}</header> : <h2>{title}</h2>)}
    {children}
  </dialog>;
}
