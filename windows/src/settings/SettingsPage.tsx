import { Activity, useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";
import { pairingExpired } from "../captureStatus";
import { words } from "../words";
import { aiPages, aiPanels } from "./aiPages";
import { LinkRow, Section } from "./controls";
import { dataPages, dataPanels } from "./dataPages";
import { panelTitle, SettingsContext, useSettings, type PageDefinition, type Panel, type SettingsScope, type Subpage } from "./pages";

const panelPages: Record<Panel, ComponentType> = { ...dataPanels, ...aiPanels };
const subpages: Record<Subpage["page"], PageDefinition> = { ...dataPages, ...aiPages };

/** What the toolbar calls the page in front. */
export function settingsTitle(panel: Panel, page: Subpage | undefined, scope: Pick<SettingsScope, "lang" | "snapshot">) {
  return page ? subpages[page.page].title(scope, page.id) : panelTitle(panel, scope.lang);
}

/**
 * One of the six settings pages and whatever was opened from it, each on its own scrolling layer. The covered ones keep
 * what was typed and unfolded there, and read nothing until they are back in front.
 */
export function SettingsPage({ panel, path, covered, scope }: {
  panel: Panel; path: Subpage[]; scope: SettingsScope;
  /** A record opened from settings lies on top. */
  covered?: boolean;
}) {
  const openers = useRef<(Element | null)[]>([]);
  const depth = useRef(path.length);
  useLayoutEffect(() => {
    const returned = path.length < depth.current;
    depth.current = path.length;
    const opener = openers.current[path.length];
    if (returned && opener instanceof HTMLElement) opener.focus({ preventScroll: true });
  }, [path.length]);
  // These pages depend entirely on the remote service. Local preferences and the repair page stay usable.
  const expired = pairingExpired(scope.snapshot?.remote);
  const Panel = expired && panel === "ai" ? PairingRequired : panelPages[panel];
  return <SettingsContext.Provider value={{ ...scope, open: page => {
    openers.current[path.length] = document.activeElement;
    scope.open(page);
  } }}>
    <Layer title={settingsTitle(panel, undefined, scope)} front={path.length === 0} covered={covered}><Panel /></Layer>
    {path.map((page, index) => {
      const needsService = (page.page in aiPages && page.page !== "backend") || page.page === "audit";
      const Page = expired && needsService ? PairingRequired : subpages[page.page].Page;
      return <Layer key={`${index}:${page.page}:${page.id ?? ""}`} title={settingsTitle(panel, page, scope)} front={index === path.length - 1} covered={covered}>
        <Page id={page.id} />
      </Layer>;
    })}
  </SettingsContext.Provider>;
}

function PairingRequired() {
  const { lang, open } = useSettings();
  const t = words(lang);
  return <Section><LinkRow title={t.pairingExpired} value={t.openBackend} open={() => open({ page: "backend" })} /></Section>;
}

function Layer({ title, front, covered, children }: { title: string; front: boolean; covered?: boolean; children: ReactNode }) {
  return <Activity mode={front ? "visible" : "hidden"}>
    <div className="reader-layer" inert={covered}><section className="settings-page" aria-label={title}>{children}</section></div>
  </Activity>;
}
