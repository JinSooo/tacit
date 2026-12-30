import { useState } from "react";
import { useSettingsMemory, type Panel, type SettingsScope, type Subpage } from "./pages";
import { SettingsPage } from "./SettingsPage";

/** Settings as the window shows them, for component tests. Its own button stands in for the toolbar's. */
export function SettingsStage({ panel, page, ...given }: { panel: Panel; page?: Subpage } & Partial<SettingsScope>) {
  const [at, setAt] = useState<{ panel: Panel; path: Subpage[] }>({ panel, path: page ? [page] : [] });
  const [snapshot, update] = useState(given.snapshot);
  const memory = useSettingsMemory(given.generation ?? 0, page?.page === "backup" && page.id === "started");
  const scope: SettingsScope = {
    ...memory,
    lang: "en", update, preference: "auto", setPreference: async () => {}, ready: true, remote: false, canManage: true, generation: 0,
    open: page => setAt(now => ({ ...now, path: [...now.path, page] })),
    back: () => setAt(now => ({ ...now, path: now.path.slice(0, -1) })),
    show: (panel, page) => setAt({ panel, path: page ? [page] : [] }),
    openAuditTarget: async () => {}, searchSource: () => {}, resetReader: () => {},
    ...given, snapshot,
  };
  return <>
    <button type="button" onClick={scope.back}>Toolbar back</button>
    <SettingsPage key={at.panel} panel={at.panel} path={at.path} scope={scope} />
  </>;
}

/** The page in front. Covered pages stay in the document, hidden. */
export const frontPage = (container: ParentNode) =>
  [...container.querySelectorAll<HTMLElement>(".reader-layer")].filter(layer => layer.style.display !== "none").at(-1)!;
