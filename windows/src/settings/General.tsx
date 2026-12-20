import { useContext, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { appearances, readAppearance, saveAppearance, type Appearance } from "../appearance";
import type { UpdateCheck } from "../settingsTypes";
import { useResource } from "../useResource";
import { settingsWords } from "../words";
import { BackupLink } from "./AutomaticBackup";
import { Actions, Help, LinkRow, Message, Row, Section, Select, Switch } from "./controls";
import { useSettings } from "./pages";
import { noteDiagnosticButton } from "../report/actions";
import { TrayUpdateCheck } from "../panel/update";

export function General() {
  const { lang, remote, open } = useSettings();
  const { l } = settingsWords(lang);
  return <>
    <Section>
      {!remote && <BackupLink />}
      <LinkRow title={l("清理本机空间", "Free up space on this computer")} open={() => open({ page: "spaceCleanup" })} />
    </Section>
    <Section>
      <Startup />
      <DisplayLanguage />
      <Look />
    </Section>
    <Section><SoftwareUpdate /></Section>
  </>;
}

function Startup() {
  const { lang } = useSettings();
  const t = settingsWords(lang);
  const [revision, refresh] = useState(0);
  const saved = useResource("autostart", api.autostart, 5_000, true, revision);
  const on = saved.data;
  return <Actions lang={lang}>{(run, busy) => <>
    <Row title={t.autoStart} help={<Help lang={lang} label={t.autoStart}>{t.l("关闭后，本次记录会继续。", "Recording continues for this session if you turn this off.")}</Help>}>
      <Switch label={t.autoStart} checked={on ?? false} disabled={busy || on === undefined}
        change={() => void run(async () => {
          try { await api.setAutostart(!on); } finally { refresh(n => n + 1); }
        })} />
    </Row>
    {saved.error && <Message attention>{t.l("读不到开机自启的设置。", "Couldn’t read whether Tacit starts at sign-in.")}</Message>}
  </>}</Actions>;
}

function DisplayLanguage() {
  const { lang, local, preference, setPreference } = useSettings();
  const t = settingsWords(lang);
  return <Actions lang={lang}>{(run, busy) => <Row title={t.language} help={<Help lang={lang} label={t.language}>{t.l(
    "切换后，新生成的整理结果也会使用所选语言。", "New summaries also use the selected language.",
  )}</Help>}>
    <Select label={t.l("显示语言", "Display language")} value={preference} disabled={busy || !local} change={next => void run(() => setPreference(next))}
      options={[{ value: "auto", label: t.systemLanguage }, { value: "zh", label: "中文" }, { value: "en", label: "English" }]} />
  </Row>}</Actions>;
}

function Look() {
  const { lang } = useSettings();
  const { l } = settingsWords(lang);
  const [chosen, setChosen] = useState(readAppearance);
  const names: Record<Appearance, string> = { system: l("跟随系统", "Follow system"), light: l("浅色", "Light"), dark: l("深色", "Dark") };
  const title = l("外观", "Appearance");
  return <div className="row appearance-row">
    <div className="row-text">{title}</div>
    <div className="appearance-choices" role="radiogroup" aria-label={title}>
      {appearances.map(option => <label key={option}>
        <input type="radio" name="tacit-appearance" checked={chosen.appearance === option} onChange={() => {
          saveAppearance(option, chosen.accent);
          setChosen({ ...chosen, appearance: option });
        }} />
        <i aria-hidden>{(option === "system" ? ["light", "dark"] : [option]).map(theme => <MiniTimeline key={theme} theme={theme} />)}</i>
        <span>{names[option]}</span>
      </label>)}
    </div>
  </div>;
}

/** The timeline in small: sidebar, date, the day's activity, and two segments. Change it when the timeline changes. */
const MiniTimeline = ({ theme }: { theme: string }) => <svg className="mini-timeline" data-theme={theme} viewBox="0 0 68 44" width="68" height="44">
  <rect className="mini-paper" width="68" height="44" /><rect className="mini-sidebar" width="13" height="44" />
  <rect className="mini-ink" x="21" y="8" width="20" height="3" rx="1.5" />
  {[[21, 9], [34, 5], [43, 13]].map(([x, width]) => <rect key={x} className="mini-accent" x={x} y="15" width={width} height="2" rx="1" />)}
  <circle className="mini-ring" cx="23.5" cy="23.5" r="1.85" /><circle className="mini-faint" cx="23.5" cy="34.5" r="2.5" />
  {[[22, 28], [33, 22]].map(([y, width]) => <g key={y}>
    <rect className="mini-title" x="30" y={y} width={width} height="2" rx="1" /><rect className="mini-faint" x="30" y={y + 5} width={width - 8} height="1.5" rx=".75" />
  </g>)}
</svg>;

function SoftwareUpdate() {
  const { lang, local } = useSettings();
  const t = settingsWords(lang);
  const [checked, setChecked] = useState<UpdateCheck>();
  const [busy, setBusy] = useState<"check" | "install">();
  const [failed, setFailed] = useState(false);
  const trayCheck = useContext(TrayUpdateCheck);
  const consumer = useRef({});
  useEffect(() => {
    if (!trayCheck || (trayCheck.consumer && trayCheck.consumer !== consumer.current)) return;
    trayCheck.consumer = consumer.current;
    let active = true;
    setBusy("check");
    setFailed(false);
    void trayCheck.result.then(result => {
      if (!active) return;
      setChecked(result);
      setBusy(undefined);
    });
    return () => { active = false; };
  }, [trayCheck]);
  const configured = local?.updaterConfigured !== false && checked?.status !== "not_configured";
  const noticed = useResource("settings-update-notice", api.settingsUpdateNotice, 30_000, configured && !checked).data;
  const version = checked?.status === "available" ? checked.version : !checked ? noticed?.version : undefined;
  return <Row title={t.l("软件更新", "Software update")} detail={configured && local?.version ? t.l(`当前版本 ${local.version}`, `Current version ${local.version}`)
    : t.l("开发版", "Development build")}>
    {failed && <span className="attention" role="alert">{t.updateFailed}</span>}
    {checked?.status === "current" && <span className="settings-value" role="status">{t.currentUpdate}</span>}
    {checked?.status === "unreachable" && <span className="settings-value" role="status">{t.l("暂时连不上", "Couldn’t connect")}</span>}
    {version
      ? <button type="button" className="button" disabled={!!busy} onClick={() => {
        setBusy("install");
        setFailed(false);
        void api.installUpdate().catch(() => { setBusy(undefined); setFailed(true); });
      }}>{busy ? t.updating : t.updateTo(version)}</button>
      : busy === "check" ? <span className="spinner" role="status" aria-label={t.l("正在检查…", "Checking…")} />
      : configured && checked?.status !== "current" && <button type="button" className="button" disabled={!!busy} onClick={async () => {
        noteDiagnosticButton("update.check");
        setBusy("check");
        setFailed(false);
        try { setChecked(await api.checkUpdate()); }
        catch { setChecked({ status: "unreachable" }); }
        finally { setBusy(undefined); }
      }}>{t.checkUpdate}</button>}
  </Row>;
}
