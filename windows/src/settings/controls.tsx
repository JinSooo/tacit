import { useEffect, useId, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode } from "react";
import { CaretRightIcon, InfoIcon, XIcon } from "@phosphor-icons/react";
import { RequestError } from "../api";
import { formatDateTime } from "../dates";
import type { Lang } from "../i18n";
import { settingsWords } from "../words";

/** A card of rows. `help` goes beside the title, `footer` below the card. */
export function Section({ title, help, children, footer }: { title?: string; help?: ReactNode; children?: ReactNode; footer?: ReactNode }) {
  return <section className="section" aria-label={title}>
    {title && <h2 className="section-label">{title}{help}</h2>}
    {children && <div className="card">{children}</div>}
    {footer && <div className="footer">{footer}</div>}
  </section>;
}

/** What a setting is on the left, its value or its buttons on the right. */
export function Row({ icon, title, help, detail, children, onContextMenu }: {
  icon?: ReactNode; title: ReactNode; help?: ReactNode; detail?: ReactNode; children?: ReactNode; onContextMenu?: MouseEventHandler<HTMLDivElement>;
}) {
  return <div className="row" onContextMenu={onContextMenu} tabIndex={onContextMenu ? -1 : undefined}
    aria-keyshortcuts={onContextMenu ? "Shift+F10 ContextMenu" : undefined}
    onKeyDown={onContextMenu ? event => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      event.preventDefault();
      event.currentTarget.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    } : undefined}>
    {icon && <span className="row-icon" aria-hidden>{icon}</span>}
    <div className="row-text">{title}{help}{detail && <div className="row-sub">{detail}</div>}</div>
    {children != null && <div className="settings-actions">{children}</div>}
  </div>;
}

/**
 * A row that opens the next page. All of it can be clicked, except for what is given as `children`, for example a switch.
 * `value` is what is set now, `detail` a line below the name. `attention` colors the one that asks for something.
 */
export function LinkRow({ icon, title, label, detail, value, attention, disabled, open, children }: {
  icon?: ReactNode; title: ReactNode; label?: string; detail?: ReactNode; value?: ReactNode; attention?: "detail" | "value";
  disabled?: boolean; open: () => void; children?: ReactNode;
}) {
  return <div className="row link-row">
    <button type="button" className="row-link" aria-label={label} disabled={disabled} onClick={open}>
      {icon && <span className="row-icon" aria-hidden>{icon}</span>}
      <span className="row-text">{title}{detail && <>{" "}<span className={attention === "detail" ? "row-sub attention" : "row-sub"}>{detail}</span></>}</span>
      {value && <span className={attention === "value" ? "row-value attention" : "row-value"}>{value}</span>}
    </button>
    {children != null && <div className="settings-actions">{children}</div>}
    <CaretRightIcon className="row-caret" size={14} aria-hidden />
  </div>;
}

/** Says what came of the last change, or why something can't be changed. */
export function Message({ attention = false, children }: { attention?: boolean; children: ReactNode }) {
  return <p className={attention ? "settings-message attention" : "settings-message"} role={attention ? "alert" : "status"}>{children}</p>;
}

/** Choices that are set often enough to know them by heart: the current one as text, the others in the list. */
export function Select<Value extends string>({ label, value, options, change, disabled }: {
  label: string; value: Value; options: { value: Value; label: string; disabled?: boolean }[]; change: (value: Value) => void; disabled?: boolean;
}) {
  return <select className="value-select" aria-label={label} value={value} disabled={disabled} onChange={event => change(event.target.value as Value)}>
    {options.map(option => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
  </select>;
}

/** A longer explanation behind an “i”. It shows on hover, on focus and when clicked. */
export function Help({ lang, label, children }: { lang: Lang; label: string; children: ReactNode }) {
  const id = useId();
  const tooltip = useRef<HTMLSpanElement>(null);
  const bubble = useRef<HTMLSpanElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [hovered, setHovered] = useState(false);
  const [hoverReady, setHoverReady] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const open = pinned || (!dismissed && (hoverReady || focused));
  const hide = () => { setPinned(false); setDismissed(true); };
  useEffect(() => {
    if (!hovered) return;
    const timer = window.setTimeout(() => setHoverReady(true), 400);
    return () => window.clearTimeout(timer);
  }, [hovered]);
  // Place before paint. A help button can be on the last row of a scrolled
  // pane, or near the right edge after its translated label wraps.
  useLayoutEffect(() => {
    const anchor = trigger.current, panel = bubble.current;
    if (!open || !anchor || !panel) return;
    const position = () => {
      const rect = anchor.getBoundingClientRect();
      const inset = 8, gap = 4;
      const below = window.innerHeight - rect.bottom - inset - gap;
      const above = rect.top - inset - gap;
      const up = panel.scrollHeight + 2 > below && above > below;
      const left = Math.max(inset, Math.min(rect.left - 8, window.innerWidth - panel.offsetWidth - inset));
      panel.style.left = `${left}px`;
      panel.style.top = up ? "auto" : `${rect.bottom + gap}px`;
      panel.style.bottom = up ? `${window.innerHeight - rect.top + gap}px` : "auto";
      panel.style.maxHeight = `${Math.max(0, up ? above : below)}px`;
      panel.dataset.side = up ? "above" : "below";
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(position);
    observer?.observe(anchor);
    observer?.observe(panel);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !tooltip.current?.contains(event.target)) hide();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || document.querySelector("dialog[open]") && !tooltip.current?.closest("dialog")) return;
      if (document.activeElement?.closest('[role="menu"]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (tooltip.current?.contains(document.activeElement)) trigger.current?.focus();
      hide();
    }
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", escape, true);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", escape, true);
    };
  }, [open]);
  return <span className="settings-help" ref={tooltip}
    onPointerEnter={event => { if (event.pointerType !== "touch") { setHovered(true); setDismissed(false); } }}
    onPointerLeave={() => { setHovered(false); setHoverReady(false); }}
    onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
    <button ref={trigger} type="button" className="settings-help-button" aria-describedby={id} aria-expanded={open}
      aria-label={settingsWords(lang).l(`了解${label}`, `About ${label}`)}
      onFocus={() => { setFocused(true); setDismissed(false); }}
      onClick={() => { if (pinned) hide(); else setPinned(true); }}>
      <InfoIcon size={16} aria-hidden />
    </button>
    <span ref={bubble} className="settings-help-text" hidden={!open}>
      <span id={id} role="tooltip">{children}</span>
      {open && <button type="button" className="settings-help-button" onFocus={() => setFocused(true)} aria-label={settingsWords(lang).l("关闭", "Close")}
        onClick={() => { trigger.current?.focus(); hide(); }}><XIcon size={12} aria-hidden /></button>}
    </span>
  </span>;
}

export function Switch({ label, checked, change, disabled }: { label: string; checked: boolean; change: () => void; disabled?: boolean }) {
  return <button type="button" className="switch" role="switch" aria-label={label} aria-checked={checked}
    disabled={disabled} onClick={change}><span className="switch-thumb" /></button>;
}

export type Run = (operation: () => Promise<void>) => Promise<void>;

/** Runs one change at a time and says so below when it did not work. */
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
  return <Message attention>{message ?? settingsWords(lang).failed}</Message>;
}

/** The sentence for a page that could not be read, with the reason where people can act on it. */
export function unreadable(error: unknown, sentence: string, lang: Lang) {
  const { l } = settingsWords(lang);
  const reason = !(error instanceof RequestError) ? undefined
    : error.reason === "timed_out" ? l("后台服务没有响应，可能正忙", "the background service didn't respond and may be busy")
    : error.reason === "background_unavailable" ? l("连不上后台服务", "can't reach the background service")
    : error.reason === "device_link" || error.reason === "device_link_unreadable"
      ? l("这台电脑和后台之间的加密连接还没建好", "this computer's secure link to the background service isn't ready")
    : error.reason === "bad_response" ? l("后台返回的内容读不出来，可能版本不一致", "the background service sent a reply this version can't read")
    : error.status >= 500 ? l("后台服务出错了", "the background service ran into an error") : undefined;
  const base = sentence.replace(/[。.]$/, "");
  return reason ? l(`${base}：${reason}。`, `${base}: ${reason}.`) : sentence;
}

export const dateTime = (value: string | null | undefined, lang: Lang) => formatDateTime(value, lang);
