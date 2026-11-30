import { useState, type ReactNode } from "react";
import { CpuIcon, DatabaseIcon, GlobeIcon, PlugsConnectedIcon, ShieldCheckIcon, SlidersHorizontalIcon, WrenchIcon } from "@phosphor-icons/react";
import type { Lang } from "./i18n";
import { settingsWords } from "./words";

const groups = [
  { id: "general", label: "general", Icon: SlidersHorizontalIcon },
  { id: "sources", label: "sources", Icon: DatabaseIcon },
  { id: "models", label: "models", Icon: CpuIcon },
  { id: "agents", label: "agents", Icon: PlugsConnectedIcon },
  { id: "background", label: "backendAndConnection", Icon: GlobeIcon },
  { id: "privacy", label: "privacy", Icon: ShieldCheckIcon },
  { id: "maintenance", label: "maintenance", Icon: WrenchIcon },
] as const;
export type Panel = typeof groups[number]["id"];
const groupPreference = "tacit.settings.group";

export function SettingsLayout({ lang, initialPanel, children }: {
  lang: Lang;
  initialPanel?: Panel;
  children: (panel: Panel, select: (next: Panel) => void) => ReactNode;
}) {
  const t = settingsWords(lang);
  const [panel, setPanel] = useState(() => {
    const saved = localStorage.getItem(groupPreference);
    return initialPanel ?? groups.find(group => group.id === saved)?.id ?? "general";
  });
  function select(next: Panel) {
    localStorage.setItem(groupPreference, next);
    setPanel(next);
  }
  return <div className="settings-page">
    <h1>{t.title}</h1>
    <nav className="settings-groups" aria-label={t.title}>
      {groups.map(({ id, label, Icon }) => <button type="button" key={id} aria-current={panel === id ? "page" : undefined} onClick={() => select(id)}>
        <Icon size={16} aria-hidden="true" /><span>{t[label]}</span>
      </button>)}
    </nav>
    <div className="settings-panel" key={panel}>
      <div className="settings-form">
        {children(panel, select)}
      </div>
    </div>
  </div>;
}
