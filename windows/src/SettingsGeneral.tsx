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
  return <Actions lang={lang}>{(run, busy) => <Section>
    <Row title={t.language}><select aria-label={t.language} value={preference} disabled={busy || !local}
      onChange={event => void run(() => setPreference(event.target.value as LanguagePreference))}>
      <option value="auto">{t.systemLanguage}</option><option value="zh">中文</option><option value="en">English</option>
    </select></Row>
    <Row title={t.autoStart} detail={autostart.error ? t.failed : undefined}>
      <Switch label={t.autoStart} checked={launchesOnLogin ?? false} disabled={busy || launchesOnLogin === undefined}
        change={() => void run(async () => { await api.setAutostart(!launchesOnLogin); setEnabled(!launchesOnLogin); })} />
    </Row>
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
  </Section>}</Actions>;
}
