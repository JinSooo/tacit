import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** Reading pages stay mounted below the settings, so the settings have a place of their own. */
export interface ToolbarSlots { leading: HTMLElement | null; trailing: HTMLElement | null; settings: HTMLElement | null }
export const ToolbarContext = createContext<ToolbarSlots | undefined>(undefined);

/** Several reading pages are mounted on top of each other. Only the front one may fill the window's toolbar. */
export const FrontPage = createContext(true);

/** Controls of a page that belong in the window's toolbar. A page rendered without a window keeps them in place. */
export function ToolbarItems({ place = "trailing", children }: { place?: keyof ToolbarSlots; children: ReactNode }) {
  const slots = useContext(ToolbarContext), front = useContext(FrontPage);
  if (!slots) return <div className="toolbar-inline">{children}</div>;
  const target = slots[place];
  return front && target ? createPortal(children, target) : null;
}
