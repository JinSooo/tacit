import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type Ref } from "react";
import { createPortal } from "react-dom";
import { CaretRightIcon, CheckIcon } from "@phosphor-icons/react";

type Place = HTMLElement | { x: number; y: number };
interface Opened { at: Place; opener: HTMLElement; keyboard: boolean }
const MenuTree = createContext("");
const CloseMenu = createContext<() => void>(() => {});

/** A button that opens a menu below itself. The button's name is also the menu's. */
export function MenuButton({ ref, label, value, icon, children, align = "end", className = "icon-button", disabled, title }: {
  ref?: Ref<HTMLButtonElement>; label: string; value?: string; icon: ReactNode; children: ReactNode;
  align?: "start" | "end"; className?: string; disabled?: boolean; title?: string;
}) {
  const [opened, setOpened] = useState<Opened>();
  const id = useId();
  return <>
    <button ref={ref} type="button" className={className} aria-label={label} title={title ?? label}
      id={value ? id : undefined} aria-labelledby={value ? `${id}-value ${id}` : undefined}
      aria-haspopup="menu" aria-expanded={!!opened} disabled={disabled}
      onClick={event => {
        const button = event.currentTarget;
        setOpened(opened ? undefined : { at: button, opener: button, keyboard: event.detail === 0 });
      }}>{value && <span id={`${id}-value`}>{value}</span>}{icon}</button>
    {opened && <MenuPanel {...opened} label={label} align={align} close={() => setOpened(undefined)}>{children}</MenuPanel>}
  </>;
}

/** A menu at the pointer, or below the focused element when the keyboard asked for it. Render `menu` next to the rows. */
export function useContextMenu(label: string) {
  const [opened, setOpened] = useState<Opened & { items: ReactNode }>();
  const close = useCallback(() => setOpened(undefined), []);
  return {
    menu: opened && <MenuPanel key={opened.opener.id} {...opened} label={label} align="start" close={close}>{opened.items}</MenuPanel>,
    close,
    open(event: MouseEvent<HTMLElement>, items: ReactNode) {
      event.preventDefault();
      const opener = event.currentTarget, keyboard = event.clientX === 0 && event.clientY === 0;
      setOpened({ at: keyboard ? opener : { x: event.clientX, y: event.clientY }, opener, keyboard, items });
    },
  };
}

const itemSelector = "[role^=menuitem]:not(:disabled)";

function MenuPanel({ at, opener, keyboard, label, align, close, children, submenu }: Opened & {
  label: string; align: "start" | "end"; close: () => void; children: ReactNode;
  submenu?: { id: string; select: () => void };
}) {
  const panel = useRef<HTMLDivElement>(null);
  const rootId = useId(), tree = useContext(MenuTree) || rootId;
  const nested = Boolean(submenu);
  const dismiss = useRef(close);
  dismiss.current = close;
  const [place, setPlace] = useState<{ left: number; top: number; maxHeight: number }>();

  useLayoutEffect(() => {
    // Placed before the first paint. It is never hidden meanwhile: a hidden element cannot take the focus.
    const element = panel.current!, edge = 8;
    const button = at instanceof HTMLElement;
    const rect = button ? at.getBoundingClientRect() : { left: at.x, right: at.x, top: at.y, bottom: at.y };
    const gap = button ? 4 : 0, width = element.offsetWidth, height = element.scrollHeight + 2;
    const below = window.innerHeight - rect.bottom - gap - edge, above = rect.top - gap - edge;
    const up = height > below && above > below;
    const left = nested ? rect.right + width <= window.innerWidth - edge || rect.left - width < edge ? rect.right : rect.left - width
      : button && align === "end" ? rect.right - width : rect.left;
    setPlace({
      left: Math.max(edge, Math.min(left, window.innerWidth - width - edge)),
      top: nested ? Math.max(edge, Math.min(rect.top, window.innerHeight - height - edge)) : up ? Math.max(edge, rect.top - gap - height) : rect.bottom + gap,
      maxHeight: nested ? window.innerHeight - 2 * edge : up ? above : below,
    });
    if (keyboard || !nested) (keyboard ? element.querySelector<HTMLElement>(itemSelector) ?? element : element).focus({ preventScroll: true });
  }, [at, align, keyboard, nested]);

  useEffect(() => {
    const outside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && (panel.current?.contains(target) || event.type === "pointerdown" && opener.contains(target))) return;
      if (!nested && target instanceof Element && target.closest<HTMLElement>("[data-menu-tree]")?.dataset.menuTree === tree) return;
      dismiss.current();
    };
    const gone = () => dismiss.current();
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("blur", gone);
    window.addEventListener("resize", gone);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("blur", gone);
      window.removeEventListener("resize", gone);
    };
  }, [opener, tree, nested]);

  function leave() {
    close();
    if (opener.isConnected) opener.focus({ preventScroll: true });
  }

  function move(event: KeyboardEvent) {
    const items = [...panel.current!.querySelectorAll<HTMLElement>(itemSelector)];
    const index = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "ArrowDown" ? (index + 1) % items.length : event.key === "ArrowUp" ? (index <= 0 ? items.length : index) - 1
      : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : undefined;
    if (next !== undefined) items[next]?.focus();
    else if (event.key === "Tab" && submenu) submenu.select();
    else if (event.key === "Escape" || event.key === "Tab" || nested && event.key === "ArrowLeft") leave();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  // A menu opened from a modal dialog has to live in it: everything outside a modal dialog is inert.
  return createPortal(<div ref={panel} className="menu" id={submenu?.id} data-menu-tree={tree} role="menu" aria-label={label} tabIndex={-1} onKeyDown={move}
    onBlur={nested ? event => {
      if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== opener) close();
    } : undefined}
    onContextMenu={event => event.preventDefault()} style={place}>
    <MenuTree.Provider value={tree}><CloseMenu.Provider value={submenu?.select ?? leave}>{children}</CloseMenu.Provider></MenuTree.Provider>
  </div>, opener.closest("dialog") ?? document.body);
}

export function MenuItem({ children, onSelect, icon, hint, danger, disabled, checked }: {
  children: ReactNode; onSelect: () => void; icon?: ReactNode; hint?: string; danger?: boolean; disabled?: boolean;
  /** Set for a choice among others. The chosen one gets a check mark. */
  checked?: boolean;
}) {
  const close = useContext(CloseMenu);
  return <button type="button" className={danger ? "menu-item attention" : "menu-item"} disabled={disabled}
    role={checked === undefined ? "menuitem" : "menuitemradio"} aria-checked={checked}
    onPointerMove={event => event.currentTarget.focus({ preventScroll: true })}
    onClick={() => { close(); onSelect(); }}>
    {checked !== undefined && <span className="menu-mark">{checked && <CheckIcon size={14} aria-hidden />}</span>}
    {icon}<span className="menu-label">{children}</span>
    {hint && <span className="menu-hint">{hint}</span>}
  </button>;
}

export const MenuSeparator = () => <div className="menu-separator" role="separator" />;
export const MenuHeading = ({ children }: { children: ReactNode }) => <div className="menu-heading" role="presentation">{children}</div>;

/** A menu item whose choices live beside the parent menu. */
export function MenuSubmenu({ label, children }: { label: string; children: ReactNode }) {
  const [opened, setOpened] = useState<Opened>();
  const select = useContext(CloseMenu);
  const id = useId();
  function open(button: HTMLButtonElement, keyboard: boolean) {
    setOpened({ at: button, opener: button, keyboard });
  }
  return <>
    <button type="button" className="menu-item" role="menuitem" aria-haspopup="menu" aria-expanded={!!opened}
      aria-controls={opened ? id : undefined} onPointerEnter={event => {
        if (event.pointerType === "touch") return;
        event.currentTarget.focus({ preventScroll: true });
        if (!opened) open(event.currentTarget, false);
      }}
      onClick={event => open(event.currentTarget, true)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === "ArrowRight") open(event.currentTarget, true);
        else if (opened && (event.key === "ArrowLeft" || event.key === "Escape")) setOpened(undefined);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onBlur={event => {
        if (opened && !(event.relatedTarget instanceof Node && document.getElementById(id)?.contains(event.relatedTarget))) setOpened(undefined);
      }}>
      <span className="menu-label">{label}</span><CaretRightIcon size={12} aria-hidden />
    </button>
    {opened && <MenuPanel {...opened} label={label} align="start" close={() => setOpened(undefined)} submenu={{ id, select }}>{children}</MenuPanel>}
  </>;
}
