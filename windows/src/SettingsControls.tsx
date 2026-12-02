import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { CaretDownIcon, QuestionIcon } from "@phosphor-icons/react";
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

export function Help({ lang, label, children }: { lang: Lang; label: string; children: ReactNode }) {
  const id = useId();
  const tooltip = useRef<HTMLSpanElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = pinned || (!dismissed && (hovered || focused));
  const hide = () => { setPinned(false); setDismissed(true); };
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !tooltip.current?.contains(event.target)) hide();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") hide();
    }
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape);
    };
  }, [open]);
  return <span className="settings-help" ref={tooltip}
    onPointerEnter={event => { if (event.pointerType !== "touch") { setHovered(true); setDismissed(false); } }}
    onPointerLeave={() => setHovered(false)}>
    <button type="button" className="settings-help-button" aria-describedby={id} aria-expanded={open}
      aria-label={settingsWords(lang).l(`${label}说明`, `About ${label}`)}
      onFocus={() => { setFocused(true); setDismissed(false); }}
      onBlur={() => { setFocused(false); setPinned(false); }}
      onClick={() => { if (pinned) hide(); else setPinned(true); }}>
      <QuestionIcon size={16} aria-hidden />
    </button>
    <span id={id} role="tooltip" className="settings-help-text" hidden={!open}>{children}</span>
  </span>;
}

export function ConnectionDetails({ title, value, children }: { title: ReactNode; value: ReactNode; children: ReactNode }) {
  return <details className="connection-details">
    <summary className="row"><span className="row-text">{title}</span>
      <span className="settings-actions muted">{value}<CaretDownIcon size={14} aria-hidden /></span>
    </summary>
    {children}
  </details>;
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

export function Actions({ lang, children, errorText }: {
  lang: Lang; children: (run: Run, busy: boolean) => ReactNode; errorText?: (cause: unknown, lang: Lang) => string;
}) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ cause: unknown }>();
  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setFailure(undefined);
    try { await operation(); }
    catch (cause) { setFailure({ cause }); }
    finally { setBusy(false); }
  }
  return <>{children(run, busy)}{failure && <SettingsError lang={lang} message={errorText?.(failure.cause, lang)} />}</>;
}

export function SettingsError({ lang, message }: { lang: Lang; message?: string }) {
  return <p className="settings-message attention" role="alert">{message ?? settingsWords(lang).failed}</p>;
}

export function dateTime(value: string | null | undefined, lang: Lang) {
  const date = new Date(value ?? "");
  if (!Number.isFinite(date.getTime())) return "";
  const locale = lang === "zh" ? "zh-CN" : navigator.language.startsWith("en") ? navigator.language : "en";
  return new Intl.DateTimeFormat(locale, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: lang === "zh" ? false : undefined,
  }).format(date);
}
