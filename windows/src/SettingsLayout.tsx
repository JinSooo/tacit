import { ArrowLeftIcon, CpuIcon, DatabaseIcon, GlobeIcon, PlugsConnectedIcon, ShieldCheckIcon, SlidersHorizontalIcon, WrenchIcon } from "@phosphor-icons/react";
import type { Lang } from "./i18n";
import { settingsWords, words } from "./words";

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

export function settingsPanel(value = localStorage.getItem(groupPreference)) {
  return groups.find(group => group.id === value)?.id ?? "general";
}

export function rememberSettingsPanel(panel: Panel) {
  localStorage.setItem(groupPreference, panel);
}

export function settingsPanelTitle(panel: Panel, lang: Lang) {
  const group = groups.find(group => group.id === panel)!;
  return settingsWords(lang)[group.label];
}

type Props = {
  lang: Lang;
  panel: Panel;
  select: (next: Panel) => void;
};

export function SettingsNavigation({ lang, panel, select, back }: Props & { back: () => void }) {
  const t = settingsWords(lang);
  return <nav className="navigation settings-groups" aria-label={t.title}>
    <button type="button" className="nav-row settings-back" onClick={back}>
      <ArrowLeftIcon size={16} aria-hidden="true" />{words(lang).back}
    </button>
    {groups.map(({ id, label, Icon }) => <button type="button" className="nav-row" key={id} aria-current={panel === id ? "page" : undefined} onClick={() => select(id)}>
      <Icon size={16} aria-hidden="true" /><span>{t[label]}</span>
    </button>)}
  </nav>;
}

export function SettingsPicker({ lang, panel, select }: Props) {
  const t = settingsWords(lang);
  return <select className="settings-picker" aria-label={t.title} value={panel} onChange={event => select(settingsPanel(event.target.value))}>
    {groups.map(({ id, label }) => <option key={id} value={id}>{t[label]}</option>)}
  </select>;
}
