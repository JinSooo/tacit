import { ArrowCircleUpIcon, BroomIcon, PowerIcon, SunDimIcon, TranslateIcon } from "@phosphor-icons/react";
import { useContext, useEffect, useRef, useState } from "react";
import { api } from "../api";
import { appearances, readAppearance, saveAppearance, type Appearance } from "../appearance";
import type { UpdateCheck } from "../settingsTypes";
import { useResource } from "../useResource";
import { canAnimate } from "../ui/motion";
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
      <LinkRow icon={<BroomIcon size={19} />} title={l("清理本机空间", "Free up space on this computer")} open={() => open({ page: "spaceCleanup" })} />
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
    <Row icon={<PowerIcon size={19} />} title={t.autoStart} help={<Help lang={lang} label={t.autoStart}>{t.l("关闭后，本次记录会继续。", "Recording continues for this session if you turn this off.")}</Help>}>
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
  return <Actions lang={lang}>{(run, busy) => <Row icon={<TranslateIcon size={19} />} title={t.language} help={<Help lang={lang} label={t.language}>{t.l(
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
  const [mirroring, setMirroring] = useState(false);
  const names: Record<Appearance, string> = { system: l("跟随系统", "Follow system"), light: l("浅色", "Light"), dark: l("深色", "Dark") };
  const title = l("外观", "Appearance");
  return <div className="row appearance-row">
    <span className="row-icon" aria-hidden><SunDimIcon size={19} /></span>
    <div className="row-text">{title}</div>
    <div className="appearance-choices" role="radiogroup" aria-label={title}>
      {appearances.map(option => <label key={option}>
        <input type="radio" name="tacit-appearance" checked={chosen.appearance === option} onChange={() => {
          const paper = document.documentElement.dataset;
          const previous = paper.theme;
          saveAppearance(option, chosen.accent);
          setChosen({ ...chosen, appearance: option });
          setMirroring(previous !== paper.theme && canAnimate());
        }} />
        <i aria-hidden>
          <span className="appearance-sample">
            {(option === "system" ? ["light", "dark"] : [option]).map(theme => <MiniTimeline key={theme} theme={theme} />)}
          </span>
          {chosen.appearance === option && mirroring && <span className="appearance-mirror" onAnimationEnd={event => {
            if (event.target === event.currentTarget) setMirroring(false);
          }}>
            <span /><span />
          </span>}
        </i>
        <span>{names[option]}</span>
      </label>)}
    </div>
  </div>;
}

/** Crop to the timeline itself. Keep the same 8-point margins in both halves of Follow system. */
const activityTicks = [3, 5, 6, 4, 2, 0, 0, 2, 4, 3, 0, 0, 0, 3, 5, 4, 6, 3, 4, 2, 0, 0, 2, 5, 4, 2];
const MiniTimeline = ({ theme }: { theme: string }) => <svg className="mini-timeline" data-theme={theme} viewBox="0 0 68 44" width="68" height="44">
  <rect className="mini-paper" width="68" height="44" />
  <rect className="mini-ink" x="8" y="8" width="20" height="3" rx="1.5" />
  {activityTicks.map((height, i) => height > 0 &&
    <rect key={i} className="mini-accent" x={8 + i * 2} y={17 - height / 2} width="1" height={height} />)}
  {[[23, 40], [31, 31]].map(([y, width]) => <g key={y}>
    <rect className="mini-time" x="8" y={y} width="8" height="1.5" rx=".75" />
    <rect className="mini-title" x="20" y={y} width={width} height="2" rx="1" />
    <rect className="mini-faint" x="20" y={y + 3.5} width={width - 8} height="1.5" rx=".75" />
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
  return <Row icon={<ArrowCircleUpIcon size={19} />} title={t.l("软件更新", "Software update")} detail={configured && local?.version ? t.l(`当前版本 ${local.version}`, `Current version ${local.version}`)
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
