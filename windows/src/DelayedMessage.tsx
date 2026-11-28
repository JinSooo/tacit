import { useEffect, useState } from "react";

export function DelayedMessage({ text }: { text: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(true), 350);
    return () => window.clearTimeout(timer);
  }, []);
  return shown ? <p className="timeline-message" role="status">{text}</p> : null;
}
