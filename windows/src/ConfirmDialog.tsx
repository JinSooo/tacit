import { useEffect, useRef, type ReactNode } from "react";

export function ConfirmDialog({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return <dialog ref={dialog} aria-label={title} onCancel={event => { event.preventDefault(); close(); }}>
    <h2>{title}</h2>
    {children}
  </dialog>;
}
