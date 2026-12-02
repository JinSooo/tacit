import { useState } from "react";
import { DesktopIcon, MoonIcon, SunIcon } from "@phosphor-icons/react";
import { api } from "./api";
import { accents, appearances, readAppearance, saveAppearance, type Accent, type Appearance } from "./appearance";
import type { Lang } from "./i18n";
import { Actions, Help, Row, Section, Switch } from "./SettingsControls";
import type { LanguagePreference, LocalSettings, UpdateCheck } from "./settingsTypes";
import { settingsWords } from "./words";
import { useResource } from "./useResource";

export function SettingsGeneral({ lang, local, preference, setPreference }: {
  lang: Lang; local?: LocalSettings; preference: LanguagePreference;
  setPreference: (preference: LanguagePreference) => Promise<void>;
}) {
  const t = settingsWords(lang);
  const [{ appearance, accent }, setAppearance] = useState(readAppearance);
  function changeLook(nextAppearance: Appearance, nextAccent: Accent) {
    saveAppearance(nextAppearance, nextAccent);
    setAppearance({ appearance: nextAppearance, accent: nextAccent });
  }
  const autostart = useResource("autostart", api.autostart);
  const [enabled, setEnabled] = useState<boolean>();
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [updateFailed, setUpdateFailed] = useState(false);
  const probe = useResource("updater", api.checkUpdate);
  const [result, setResult] = useState<UpdateCheck>();
  const updater = result ?? probe.data;
  const availableVersion = updater?.status === "available" ? updater.version : undefined;
  const updateMessage = updateFailed ? t.updateFailed
    : result?.status === "current" ? t.currentUpdate : result?.status === "unreachable" ? t.noUpdateConnection : undefined;
  const launchesOnLogin = enabled ?? autostart.data;
  const displayLanguage = t.language;
  const languages = { auto: t.systemLanguage, zh: "中文", en: "English" };
  const appearanceLabel = t.l("外观", "Appearance");
  const appearanceOptions = {
    system: { label: t.l("跟随系统", "Follow system"), Icon: DesktopIcon },
    light: { label: t.l("浅色", "Light"), Icon: SunIcon },
    dark: { label: t.l("深色", "Dark"), Icon: MoonIcon },
  };
  const accentLabel = t.l("主题色", "Accent color");
  const accentLabels = { jade: t.l("铜绿", "Jade"), blue: t.l("雾蓝", "Mist blue"), plum: t.l("梅紫", "Plum") };
  return <Actions lang={lang}>{(run, busy) => <>
    <Section title={appearanceLabel}>
      <div className="settings-appearance" role="radiogroup" aria-label={appearanceLabel}>
        {appearances.map(option => {
          const { label, Icon } = appearanceOptions[option];
          return <label className="appearance-option" key={option}>
            <input type="radio" name="tacit-appearance" checked={appearance === option} onChange={() => changeLook(option, accent)} />
            <span><Icon size={17} aria-hidden />{label}</span>
          </label>;
        })}
      </div>
      <Row title={accentLabel}>
        <span className="muted">{accentLabels[accent]}</span>
        <div className="settings-swatches" role="radiogroup" aria-label={accentLabel}>
          {accents.map(option => <label className="appearance-option" data-swatch={option} key={option} title={accentLabels[option]}>
            <input type="radio" name="tacit-accent" aria-label={accentLabels[option]} checked={accent === option}
              onChange={() => changeLook(appearance, option)} />
            <span aria-hidden />
          </label>)}
        </div>
      </Row>
    </Section>
    <Section title={t.l("偏好设置", "Preferences")}>
      <Row title={<>{t.autoStart} <Help lang={lang} label={t.autoStart}>{t.l(
        "登录这台电脑时 Tacit 会在托盘运行。关闭主窗口后会继续记录。",
        "Tacit starts in the system tray when you sign in. Recording continues when you close the main window.",
      )}</Help></>} detail={autostart.error ? <span role="alert" className="attention">{t.failed}</span> : undefined}>
        <Switch label={t.autoStart} checked={launchesOnLogin ?? false} disabled={busy || launchesOnLogin === undefined}
          change={() => void run(async () => { await api.setAutostart(!launchesOnLogin); setEnabled(!launchesOnLogin); })} />
      </Row>
      <Row title={<>{displayLanguage} <Help lang={lang} label={displayLanguage}>{t.l(
        "已有的整理结果保留原来的语言。", "Existing summaries keep their original language.",
      )}</Help></>}>
        <div className="settings-language" role="radiogroup" aria-label={displayLanguage}>
          {(["auto", "zh", "en"] as const).map(option => <label key={option}>
            <input type="radio" name="tacit-display-language" value={option} checked={preference === option}
              disabled={busy || !local} onChange={() => void run(() => setPreference(option))} />
            <span>{languages[option]}</span>
          </label>)}
        </div>
      </Row>
    </Section>
    <Section title={t.l("关于", "About")}>
      <Row title={t.version} detail={updateMessage ? <span role={updateFailed ? "alert" : "status"}>{updateMessage}</span> : undefined}>
        {local?.version && <span className="mono-numbers">{local.version}</span>}
        {availableVersion
          ? <button type="button" className="text-button" disabled={updating} onClick={() => {
            setUpdating(true);
            setUpdateFailed(false);
            void api.installUpdate().catch(() => {
              setUpdating(false);
              setUpdateFailed(true);
            });
          }}>{updating ? t.updating : t.updateTo(availableVersion)}</button>
          : updater && updater.status !== "not_configured" && <button type="button" className="text-button" disabled={checking} onClick={async () => {
            setChecking(true);
            setUpdateFailed(false);
            try { setResult(await api.checkUpdate()); }
            finally { setChecking(false); }
          }}>{checking ? t.working : t.checkUpdate}</button>}
      </Row>
    </Section>
  </>}</Actions>;
}
