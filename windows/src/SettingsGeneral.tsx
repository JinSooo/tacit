import { useState } from "react";
import { api } from "./api";
import type { Lang } from "./i18n";
import { Actions, Row, Section, Switch } from "./SettingsControls";
import type { LanguagePreference, LocalSettings, UpdateCheck } from "./settingsTypes";
import { settingsWords } from "./words";
import { useResource } from "./useResource";

export function SettingsGeneral({ lang, local, preference, setPreference }: {
  lang: Lang; local?: LocalSettings; preference: LanguagePreference;
  setPreference: (preference: LanguagePreference) => Promise<void>;
}) {
  const t = settingsWords(lang);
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
  const displayLanguage = t.l("显示语言", "Display language");
  const languages = { auto: t.systemLanguage, zh: "中文", en: "English" };
  return <Actions lang={lang}>{(run, busy) => <>
    <Section title={t.l("启动", "Startup")} footer={t.l(
      "开启后，登录这台电脑时 Tacit 会在托盘运行。关闭主窗口不会停止记录。",
      "If enabled, Tacit starts in the system tray when you sign in. Closing the main window keeps recording active.",
    )}>
      <Row title={t.autoStart} detail={autostart.error ? t.failed : undefined}>
        <Switch label={t.autoStart} checked={launchesOnLogin ?? false} disabled={busy || launchesOnLogin === undefined}
          change={() => void run(async () => { await api.setAutostart(!launchesOnLogin); setEnabled(!launchesOnLogin); })} />
      </Row>
    </Section>
    <Section title={t.language} footer={t.l("切换语言只影响之后的整理结果。", "Changing language applies only to future summaries.")}>
      <Row title={displayLanguage}>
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
