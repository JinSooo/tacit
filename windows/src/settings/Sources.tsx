import { ClockCounterClockwiseIcon } from "@phosphor-icons/react";
import { VisualSettings } from "./Visual";
import { useState, type ReactNode } from "react";
import { WINDOWS_WECHAT_SOURCE } from "../../../packages/record/desktop-sources";
import { SourceBadge, SourceIcon } from "../SourceIcons";
import { api } from "../api";
import { audioWords } from "../audioWords";
import { audioInterruption } from "../captureStatus";
import type { Source, StatusSnapshot } from "../backendTypes";
import { stringsFor, type Lang } from "../i18n";
import { maintenanceErrorText } from "../maintenanceErrors";
import { settingsWords } from "../words";
import { AudioDetail } from "./AudioSource";
import { Actions, dateTime, LinkRow, Message, Row, Section, Switch, type Run } from "./controls";
import { ExclusionSettings } from "./ExclusionSettings";
import { SessionTools, sessionOverview, useSessionTools, useSourceHealth } from "./SessionTools";
import { extensionStatus, pluginResult, SettingsExtensions } from "./Extensions";
import { useSettings } from "./pages";
import { cloudNotice, modeSummary } from "./Transcription";
import { useTranscription } from "./TranscriptionApi";

/** Screen text, text recognition and the browser only say what was open when, so they share one page. */
const standard = ["audio", "agent-sessions"] as const, activity = ["screen", "ocr", "browser"] as const;
const builtIn: readonly string[] = [...standard, ...activity, "wechat"];
const sourceGlyphs: Record<string, string> = {
  audio: "wave", "agent-sessions": "sparkle", screen: "app-window", ocr: "file-text", browser: "globe",
};

function SourceMark({ id }: { id: string }) {
  const { lang } = useSettings();
  return id === "wechat" ? <SourceIcon app={{ source: WINDOWS_WECHAT_SOURCE }} lang={lang} size={28} />
    : <SourceBadge glyph={sourceGlyphs[id] ?? "plugs-connected"} />;
}

function sourceNames(lang: Lang): Record<Source, string> {
  const s = stringsFor(lang);
  return { "agent-sessions": s.aiSessions, browser: s.browser, screen: s.screen, ocr: s.screenText, audio: s.audio, wechat: s.wechat };
}

export function sourceTitle(id: string | undefined, lang: Lang, snapshot?: StatusSnapshot) {
  return (sourceNames(lang) as Record<string, string>)[id ?? ""]
    ?? snapshot?.extensionSources?.items.find(item => item.id === id)?.name ?? settingsWords(lang).sources;
}

/** What each source reads. */
function sourceNotes(lang: Lang): Record<Source, string> {
  const t = settingsWords(lang);
  return {
    "agent-sessions": t.l("记录 AI 会话里你说的话和 AI 工具的最终回复。", "Records your messages and the AI tool’s final replies."),
    browser: t.l("Chrome、Edge、Firefox 等浏览器的访问记录。", "Records visits in Chrome, Edge, Firefox, and other supported browsers."),
    screen: t.l("记录应用、窗口标题、网址和文字。使用本机后台时默认加密保存窗口截图，需要系统识字功能。", "Records the active app, window title, URL and text. The local background service saves encrypted window screenshots by default. This requires Windows text recognition."),
    ocr: t.screenTextNote,
    wechat: t.l("记下微信里正打开的聊天，切到别的应用时也尽量记；没点开的聊天不记。", "Records the conversation open in WeChat and, when possible, messages that arrive while you use other apps. Conversations you haven’t opened are not recorded."),
    audio: audioWords(lang).note,
  };
}

interface SourceStatus { enabled: boolean; running: boolean; summary: string; result?: string; attention: boolean; time?: string }

function sourceStatus(id: Source, snapshot: StatusSnapshot, lang: Lang): SourceStatus {
  const t = settingsWords(lang), s = stringsFor(lang), { settings, paused } = snapshot;
  const pausedText = t.l("记录暂停中", "Recording paused");
  if (id === "audio") {
    // The Mac's line: an interruption first, then the first problem, then progress, then today's count.
    const a = audioWords(lang), audio = snapshot.audio, problems = a.problems(audio);
    const problem = audioInterruption(audio, lang)?.headline ?? problems.find(text => text !== a.downloadingSpeechModel);
    const line = problem ?? problems[0] ?? a.summary(audio);
    const permission = audio.micIssue === "blocked" ? t.l("需要麦克风权限", "Microphone permission required") : undefined;
    return {
      enabled: settings.audio, running: false, result: paused && !problem ? undefined : line || undefined,
      summary: !settings.audio ? audio.modelsReady === false ? a.firstSpeechModelDownload : s.disabled
        : permission ?? problem ?? (paused ? pausedText : line),
      attention: settings.audio && (permission !== undefined || problem !== undefined),
    };
  }
  if (id === "wechat") {
    const { added, chat, error, lastRunAt } = snapshot.wechat;
    const failure = error == null ? undefined : t.wechatErrors[error] ?? t.l("运行失败", "Couldn't run");
    const result = failure ?? (added ? t.wechatReadMessages(added, chat) : undefined);
    return {
      enabled: settings.wechat, running: false, result, time: dateTime(lastRunAt, lang),
      // As on the Mac, the row falls back to what the source records when there is nothing new to say.
      summary: !settings.wechat ? t.l("微信窗口里打开的聊天", "The open chat in WeChat")
        : failure ?? (paused ? pausedText : result ?? t.l("微信窗口里打开的聊天", "The open chat in WeChat")),
      attention: settings.wechat && error != null,
    };
  }
  if ((id === "screen" || id === "ocr" || id === "browser") && snapshot.screenExclusionsBlocked && settings[id]) {
    const reason = t.l("排除列表无法读取，已暂停记录", "Recording paused because exclusions couldn't be read");
    return { enabled: true, running: false, summary: reason, result: reason, attention: true };
  }
  if (id === "ocr") {
    const language = snapshot.screen.ocrLanguage;
    const recognizes = { chinese: s.recording, english: t.englishOnly, other: t.noChineseRecognition, none: t.noRecognizer };
    return {
      enabled: settings.ocr, running: false,
      summary: !settings.ocr ? s.disabled : !settings.screen ? t.screenFirst : paused ? pausedText : recognizes[language],
      attention: settings.ocr && settings.screen && language !== "chinese",
    };
  }
  const enabled = settings[id === "agent-sessions" ? "agentSessions" : id];
  let running = false, problem: string | null | undefined, result: string | undefined, lastRun: string | null | undefined;
  if (id === "screen") {
    const { acceptedTotal, lastRunAt } = snapshot.screen;
    result = acceptedTotal ? t.l(`累计发送 ${acceptedTotal.toLocaleString()} 条`, `${acceptedTotal.toLocaleString()} sent in total`) : undefined;
    lastRun = lastRunAt;
  } else {
    const run = id === "browser" ? snapshot.browser : snapshot.agentSessions;
    running = run.running;
    problem = run.error;
    result = pluginResult(run, lang);
    lastRun = run.lastRunAt;
  }
  return {
    enabled, running, result, time: dateTime(lastRun, lang), attention: enabled && problem != null,
    summary: !enabled ? s.disabled : problem != null ? result ?? t.l("运行失败", "Couldn't run") : paused ? pausedText : running ? t.l("正在运行", "Running") : result || (id === "screen" ? s.recording : s.notRunYet),
  };
}

/** Sources grouped by how they are added. A row opens the source, its switch only turns it on or off. */
export function Sources() {
  const { lang, snapshot, update, open } = useSettings();
  const t = settingsWords(lang), { l } = t;
  const health = useSourceHealth(snapshot);
  const { sessions } = useSessionTools(snapshot);
  const { status: transcription } = useTranscription();
  if (!snapshot) return null;
  const sessionHint = snapshot.settings.agentSessions && !snapshot.paused ? sessionOverview(sessions, health, lang) : undefined;
  const wechatHint = snapshot.settings.wechat && !snapshot.paused && health?.issues.some(issue => issue.kind === "wechat_ocr_only")
    ? l("微信最近都在截图认字，可能读不全", "Recent WeChat messages were read from screenshots, so some may be missing.") : undefined;
  const on = activity.filter(id => sourceStatus(id, snapshot, lang).enabled).length;
  const limited = activity.some(id => sourceStatus(id, snapshot, lang).attention);
  const wechat = sourceNames(lang).wechat;
  return <Actions lang={lang} errorText={maintenanceErrorText}>{(run, busy) => <>
    <Section title={l("基础记录", "Standard sources")}>
      {standard.map(id => <SourceRow key={id} id={id} run={run} busy={busy} hint={id === "agent-sessions" ? sessionHint : undefined}
        how={id === "audio" && transcription ? modeSummary(lang, transcription.settings.mode) : undefined} />)}
      <LinkRow icon={<SourceMark id="screen" />} title={l("屏幕和网页", "Screen and web")} open={() => open({ page: "screenSources" })}
        value={limited ? l("需要处理", "Needs attention") : on ? l(`已开 ${on} 项`, `${on} on`) : l("都关着", "All off")} attention={limited ? "value" : undefined} />
    </Section>
    <Section title={l("数据源插件", "Source plugins")}>
      {snapshot.settings.wechatAdded ? <SourceRow id="wechat" run={run} busy={busy} origin={l("内置", "Built in")} hint={wechatHint} />
        : <Row icon={<SourceMark id="wechat" />} title={wechat} detail={l("只记录微信窗口里打开的聊天。", "Records the open chat in WeChat.")}>
          <button type="button" className="button" aria-label={l(`添加并开启${wechat}`, `Add and enable ${wechat}`)} disabled={busy}
            onClick={() => void run(async () => { update(await api.source("wechat", true)); open({ page: "source", id: "wechat" }); })}>{t.addAndEnableSource}</button>
        </Row>}
      {snapshot.extensionSources?.items.map(item => <LinkRow key={item.id} icon={<SourceMark id={item.id} />} title={item.name} label={[item.name, item.origin === "git" ? "Git" : item.origin === "local" ? l("本地", "Local") : "",
          extensionStatus(item, snapshot.paused, lang), l("查看详情", "View details")].filter(Boolean).join(l("，", ", "))}
        detail={extensionStatus(item, snapshot.paused, lang)} value={item.origin === "git" ? "Git" : item.origin === "local" ? l("本地", "Local") : undefined} attention={item.enabled && item.error != null ? "detail" : undefined} open={() => open({ page: "source", id: item.id })}>
        <Switch label={[item.name, item.origin === "git" ? "Git" : item.origin === "local" ? l("本地", "Local") : "",
          extensionStatus(item, snapshot.paused, lang), l("查看详情", "View details")].filter(Boolean).join(l("，", ", "))} checked={item.enabled} disabled={busy || !snapshot.extensionSources!.available && !item.enabled}
          change={() => void run(async () => {
            await api.manageExtension({ action: "enable", id: item.id, enabled: !item.enabled });
            update(await api.status());
          })} />
      </LinkRow>)}
    </Section>
    <Section><LinkRow icon={<ClockCounterClockwiseIcon size={19} />} title={l("补录与整理历史", "Import and summarize history")} open={() => open({ page: "catchUp" })} /></Section>
  </>}</Actions>;
}

/** Sources › Screen and web. */
export function ScreenSources() {
  const { lang, snapshot } = useSettings();
  return snapshot ? <Actions lang={lang} errorText={maintenanceErrorText}>{(run, busy) => <>
    <Section>{activity.map(id => <SourceRow key={id} id={id} run={run} busy={busy} />)}</Section>
    <VisualSettings lang={lang} />
    <ExclusionSettings />
  </>}</Actions> : null;
}

function SourceRow({ id, origin, run, busy, hint, how }: { id: Source; origin?: string; run: Run; busy: boolean; hint?: string; how?: string }) {
  const { lang, snapshot, open } = useSettings();
  const status = sourceStatus(id, snapshot!, lang), name = sourceNames(lang)[id];
  const { l } = settingsWords(lang);
  const summary = [how, status.summary].filter(Boolean).join(" · ");
  const label = [name, summary, hint, origin].filter(Boolean).join(l("，", " "));
  return <LinkRow icon={<SourceMark id={id} />} title={name} label={label + l("，查看详情", ", View details")}
    detail={<>{summary}{hint && <>{" "}<span className="session-note muted">{hint}</span></>}</>}
    attention={status.attention ? "detail" : undefined} value={origin && <small>{origin}</small>} open={() => open({ page: "source", id })}>
    <SourceSwitch id={id} run={run} busy={busy} />
  </LinkRow>;
}

function SourceSwitch({ id, run, busy }: { id: Source; run: Run; busy: boolean }) {
  const { lang, snapshot, update } = useSettings();
  const { enabled } = sourceStatus(id, snapshot!, lang);
  return <Switch label={sourceNames(lang)[id]} checked={enabled} disabled={busy} change={() => void run(async () => update(await api.source(id, !enabled)))} />;
}

/** One source: what it reads, how the last run went, and what can be chosen for it. */
export function SourcePage({ id = "" }: { id?: string }) {
  const { lang, snapshot, update, back, open } = useSettings();
  if (!snapshot) return null;
  if (!builtIn.includes(id)) {
    const source = snapshot.extensionSources?.items.find(item => item.id === id);
    return source ? <SettingsExtensions lang={lang} snapshot={snapshot} source={source} update={update} close={back} open={id => open({ page: "source", id })} /> : null;
  }
  return <BuiltInSource id={id as Source} snapshot={snapshot} />;
}

function BuiltInSource({ id, snapshot }: { id: Source; snapshot: StatusSnapshot }) {
  const { lang, update, ready } = useSettings();
  const t = settingsWords(lang), s = stringsFor(lang), { l } = t;
  const status = sourceStatus(id, snapshot, lang);
  const { status: transcription } = useTranscription();
  const note = id === "audio" && transcription?.settings.mode === "cloud" ? cloudNotice(lang, transcription.settings) : sourceNotes(lang)[id];
  // Screen text has no run of its own to report, so what this run sent is counted here.
  const [screenRun, setScreenRun] = useState<{ time: string; result: string }>();
  const result = id === "screen" && !status.attention && screenRun ? screenRun.result : status.result;
  const combineScan = id === "agent-sessions" && !status.attention;
  const lastRun = id === "screen" && screenRun ? dateTime(screenRun.time, lang) : status.time;
  const paused = snapshot.paused && id !== "wechat";
  const runInfo = paused ? [lastRun, s.paused].filter(Boolean).join(" · ")
    : status.running ? s.sourceRunning : [lastRun || s.notRunYet, combineScan ? result : undefined].filter(Boolean).join(" · ");
  const download = id === "audio" && !status.enabled && snapshot.audio.modelsReady === false
    ? audioWords(lang).firstSpeechModelDownload : undefined;
  const value = (text: ReactNode, attention = false) => <span className={attention ? "attention" : "settings-value"} role={attention ? "alert" : "status"}>{text}</span>;
  return <Actions lang={lang} errorText={maintenanceErrorText}>{(run, busy) => <>
    <Section footer={id === "wechat" ? l("即使关闭自动记录，仍可把微信合并转发出来的聊天（.zip）拖进 Tacit。",
      "Even with automatic recording off, you can still drop a chat forwarded from WeChat (.zip) onto Tacit.") : undefined}>
      <Row icon={<SourceMark id={id} />} title={sourceNames(lang)[id]} detail={<>{note}{download && <div>{download}</div>}</>}><SourceSwitch id={id} run={run} busy={busy} /></Row>
    </Section>
    {!status.enabled ? null
      : id === "ocr" && snapshot.screenExclusionsBlocked ? <Section><Message attention>{status.summary}</Message></Section>
      : id === "ocr" ? snapshot.screen.ocrLanguage !== "chinese" && <Section>
        <Message attention>{snapshot.screen.ocrLanguage === "none" ? t.addRecognizer : t.addChinese}</Message>
        <Row title={l("系统语言", "System languages")}>
          <button type="button" className="button" disabled={busy} onClick={() => void run(api.openLanguageSettings)}>{t.openLanguageSettings}</button>
        </Row>
      </Section>
      : <Section>
        {result && !combineScan && <Row title={l("状态", "Status")}>{value(result, status.attention)}</Row>}
        {id !== "audio" && <Row title={id === "agent-sessions" ? l("上次扫描", "Last scan") : id === "wechat" ? t.wechatLastRead : t.lastRun}>
          {value(runInfo)}
          {id !== "wechat" && !paused && <button type="button" className="button" disabled={busy || status.running || !ready || ((id === "screen" || id === "browser") && snapshot.screenExclusionsBlocked)} onClick={() => void run(async () => {
            const next = await api.runSource(id);
            update(next);
            if (id !== "screen") return;
            const sent = next.screen.acceptedTotal - snapshot.screen.acceptedTotal;
            setScreenRun({ time: new Date().toISOString(), result: sent > 0 ? s.addedRecords(sent) : s.noNewRecords });
          })}>{t.run}</button>}
        </Row>}
      </Section>}
    {id === "audio" && <AudioDetail lang={lang} ready={ready} paused={snapshot.paused || !status.enabled} audio={snapshot.audio} busy={busy} run={run} />}
    {id === "agent-sessions" && <SessionTools snapshot={snapshot} busy={busy} run={run} />}
  </>}</Actions>;
}
