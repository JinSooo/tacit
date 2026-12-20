import { CaretLeftIcon, DatabaseIcon, GlobeIcon, ListBulletsIcon, ShieldCheckIcon, SlidersHorizontalIcon, SparkleIcon, WrenchIcon } from "@phosphor-icons/react";
import { MenuButton, MenuItem } from "../ui/Menu";
import type { Lang } from "../i18n";
import { settingsWords, words } from "../words";
import { panels, panelTitle, type Panel } from "./pages";

const icons = { general: SlidersHorizontalIcon, sources: DatabaseIcon, ai: SparkleIcon, devices: GlobeIcon, privacy: ShieldCheckIcon, advanced: WrenchIcon };

type Props = { lang: Lang; panel: Panel; select: (next: Panel) => void };

/** Takes the place of the sidebar's own list while settings are open. */
export function SettingsNavigation({ lang, panel, select, back, returnLabel }: Props & { back: () => void; returnLabel: string }) {
  return <nav className="navigation settings-groups" aria-label={settingsWords(lang).title}>
    <button type="button" className="nav-row settings-back" onClick={back} title={returnLabel}>
      <CaretLeftIcon size={16} aria-hidden />{returnLabel}
    </button>
    {panels.map(id => {
      const Icon = icons[id];
      return <button type="button" className="nav-row" key={id} aria-current={panel === id ? "page" : undefined} onClick={() => select(id)}>
        <Icon size={16} aria-hidden /><span>{panelTitle(id, lang)}</span>
      </button>;
    })}
  </nav>;
}

/** The same choice in the toolbar, while the sidebar is hidden. */
export function SettingsPicker({ lang, panel, select }: Props) {
  return <MenuButton className="icon-button settings-picker" label={words(lang).settingsCategories} icon={<ListBulletsIcon size={18} aria-hidden />}>
    {panels.map(id => <MenuItem key={id} checked={id === panel} onSelect={() => select(id)}>{panelTitle(id, lang)}</MenuItem>)}
  </MenuButton>;
}
