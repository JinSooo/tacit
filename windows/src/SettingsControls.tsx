import { useEffect, useRef, useState, type ReactNode } from "react";
import { settingsWords } from "./words";
import type { Lang } from "./i18n";

export function Section({ title, children, footer }: { title?: string; children: ReactNode; footer?: ReactNode }) {
  return <section className="section" aria-label={title}>
    {title && <h2 className="section-label">{title}</h2>}
    <div className="card">{children}</div>
    {footer && <div className="footer">{footer}</div>}
  </section>;
}

export function Row({ title, detail, children }: { title: ReactNode; detail?: ReactNode; children?: ReactNode }) {
  return <div className="row">
    <div className="row-text">{title}{detail && <div className="row-sub">{detail}</div>}</div>
    {children != null && <div className="settings-actions">{children}</div>}
  </div>;
}

export function Switch({ label, checked, change, disabled }: { label: string; checked: boolean; change: () => void; disabled?: boolean }) {
  return <button type="button" className="switch" role="switch" aria-label={label} aria-checked={checked}
    disabled={disabled} onClick={change}><span className="switch-thumb" /></button>;
}

export function CopyButton({ value, lang, label }: { value: string; lang: Lang; label?: string }) {
  const { copy, copied, failed } = settingsWords(lang);
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function write() {
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
      timer.current = window.setTimeout(() => setState("idle"), 1_500);
    } catch { setState("failed"); }
  }
  return <><button type="button" className="text-button" onClick={() => void write()}>{state === "copied" ? copied : label ?? copy}</button>
    {state === "failed" && <span role="alert" className="attention">{failed}</span>}</>;
}

export type Run = (operation: () => Promise<void>) => Promise<void>;

export function Actions({ lang, children }: { lang: Lang; children: (run: Run, busy: boolean) => ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError(false);
    try { await operation(); }
    catch { setError(true); }
    finally { setBusy(false); }
  }
  return <>{children(run, busy)}{error && <SettingsError lang={lang} />}</>;
}

export function SettingsError({ lang }: { lang: Lang }) {
  return <p className="settings-message attention" role="alert">{settingsWords(lang).failed}</p>;
}

export function dateTime(value: string | null | undefined, lang: Lang) {
  const date = new Date(value ?? "");
  if (!Number.isFinite(date.getTime())) return "";
  const locale = lang === "zh" ? "zh-CN" : navigator.language.startsWith("en") ? navigator.language : "en";
  return new Intl.DateTimeFormat(locale, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: lang === "zh" ? false : undefined,
  }).format(date);
}
