import { useEffect, useRef, useState } from "react";
import { CopyIcon } from "@phosphor-icons/react";
import { api } from "../api";
import type { Lang } from "../i18n";
import { words } from "../words";

/** Copies text, then draws a check mark in place of the icon for a moment. Windows does not remember a `secret` in its clipboard history. */
export function CopyButton({ text, lang, label, title, className = "quiet", iconOnly = false, secret = false }: {
  text: string | (() => string | Promise<string>); lang: Lang; label?: string; title?: string; className?: string; iconOnly?: boolean; secret?: boolean;
}) {
  const t = words(lang);
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const reset = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(reset.current), []);
  async function copy() {
    try {
      const value = typeof text === "string" ? text : await text();
      await (secret ? api.copySecret(value) : navigator.clipboard.writeText(value));
      setState("copied");
      window.clearTimeout(reset.current);
      reset.current = window.setTimeout(() => setState("idle"), 1500);
    } catch { setState("failed"); }
  }
  const idle = label ?? t.copy;
  const name = state === "copied" ? t.copied : idle;
  return <>
    <button type="button" className={className + " copy-button"} data-copied={state === "copied"} aria-label={iconOnly ? name : undefined}
      title={title ?? (iconOnly ? name : undefined)} onClick={() => void copy()}>
      <span className="copy-mark" aria-hidden>
        <CopyIcon size={14} />
        <svg viewBox="0 0 14 14" width={14} height={14} fill="none"><path pathLength={1} d="M2.5 7.5 5.6 10.6 11.5 4" /></svg>
      </span>{!iconOnly && <span className="copy-caption" data-alternate={state === "copied" ? idle : t.copied}>
        <span>{name}</span>
      </span>}
    </button>
    <span className="visually-hidden" role="status">{state === "copied" ? t.copied : ""}</span>
    {state === "failed" && <span role="alert" className="attention">{t.couldNotFinish}</span>}
  </>;
}
