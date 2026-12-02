import { useState } from "react";
import { CaretLeft, CaretRight, Plus } from "@phosphor-icons/react";
import { AGENT_SESSIONS } from "../../packages/record/agent-tools";
import { api } from "./api";
import { audioWords } from "./audioWords";
import type { Source, StatusSnapshot } from "./backendTypes";
import { stringsFor, type Lang } from "./i18n";
import { SettingsExtensions, extensionStatus } from "./SettingsExtensions";
import { AudioDetail } from "./SettingsAudio";
import { Actions, dateTime, Row, Section, Switch } from "./SettingsControls";
import { settingsWords } from "./words";
import { maintenanceErrorText } from "./maintenanceErrors";

const sourceKeys = { "agent-sessions": "agentSessions", browser: "browser", screen: "screen" } as const;
export function Sources({ lang, snapshot, update }: { lang: Lang; snapshot?: StatusSnapshot; update: (snapshot: StatusSnapshot) => void }) {
  const t = settingsWords(lang);
  const s = stringsFor(lang);
  const [page, choose] = useState<Source | "add" | { extension: string }>();
  const [screenRun, setScreenRun] = useState<{ time: string; result: string }>();
  const extensions = snapshot?.extensionSources;
  const wechatAdded = snapshot?.settings.wechatAdded ?? false;
  const titles = { "agent-sessions": s.aiSessions, browser: s.browser, screen: s.screen, ocr: s.screenText, audio: s.audio, wechat: s.wechat };
  const a = audioWords(lang);
  const notes = {
    "agent-sessions": t.l("记录 AI 会话里你说的话和 AI 工具的最终回复。", "Records your messages and the AI tool’s final replies."),
    browser: t.l("记录受支持的浏览器的访问记录。", "Records visits in supported browsers."),
    screen: t.l("记录前台应用、窗口标题和新出现的文字。", "Records the active app, window title, and new text."),
    ocr: t.screenTextNote,
    wechat: t.l("微信在最前面时，按会话记录看得到的消息。", "Records visible messages by conversation when WeChat is active."),
    audio: a.note,
  };
  const ocrLanguageStatus = { chinese: s.recording, english: t.englishOnly, other: t.noChineseRecognition, none: t.noRecognizer };
  function status(id: Source) {
    if (!snapshot) return {};
    if (id === "audio") {
      const audio = snapshot.audio;
      const enabled = snapshot.settings.audio;
      const problems = a.problems(audio);
      const attention = problems.length > 0 && audio.failure !== "model_downloading";
      const summary = !enabled ? s.disabled : snapshot.paused ? s.paused : problems[0] ?? a.summary(audio);
      return { enabled, active: false, summary, result: undefined, error: enabled && !snapshot.paused && attention, time: dateTime(audio.lastSavedAt, lang) };
    }
    if (id === "wechat") {
      const enabled = snapshot.settings.wechat;
      const { added, error, lastRunAt } = snapshot.wechat;
      const result = error ? t.wechatErrors[error] : added ? t.wechatReadMessages(added) : undefined;
      const summary = !enabled ? s.disabled : snapshot.paused ? s.paused
        : result ?? (lastRunAt ? s.recording : t.wechatWaiting);
      return { enabled, active: false, summary, result, error: enabled && !snapshot.paused && Boolean(error), time: dateTime(lastRunAt, lang) };
    }
    if (id === "ocr") {
      const enabled = snapshot.settings.ocr;
      const language = snapshot.screen.ocrLanguage;
      const limited = enabled && snapshot.settings.screen && language !== "chinese";
      const summary = !enabled ? s.disabled : !snapshot.settings.screen ? t.screenFirst : snapshot.paused ? s.paused
        : ocrLanguageStatus[language];
      return { enabled, active: false, summary, result: undefined, error: limited, time: undefined };
    }
    const key = sourceKeys[id];
    const enabled = snapshot.settings[key];
    const run = snapshot[key];
    const error = "lastError" in run ? run.lastError : "error" in run ? run.error : undefined;
    const warning = "warning" in run ? run.warning : undefined;
    const active = "running" in run && run.running;
    const result = error || warning || (id === "screen" ? screenRun?.result : undefined) || ("accepted" in run && run.accepted != null
      ? run.accepted ? s.addedRecords(run.accepted) : s.noNewRecords
      : "acceptedTotal" in run && run.acceptedTotal ? t.l(`累计发送 ${run.acceptedTotal.toLocaleString()} 条`, `${run.acceptedTotal.toLocaleString()} sent in total`) : undefined);
    const summary = !enabled ? s.disabled : snapshot.paused ? s.paused : active ? s.syncing : result || (id === "screen" ? s.recording : s.notRunYet);
    return { enabled, active, summary, result, error: enabled && Boolean(error || warning), time: dateTime(id === "screen" && screenRun && screenRun.time > (run.lastRunAt ?? "") ? screenRun.time : run.lastRunAt, lang) };
  }
  return <Actions lang={lang} errorText={maintenanceErrorText}>{(run, busy) => {
    function toggle(id: Source, enabled?: boolean) {
      return <Switch label={titles[id]} checked={enabled ?? false} disabled={busy || !snapshot}
        change={() => void run(async () => update(await api.source(id, !enabled)))} />;
    }
    if (!page) {
      const groups: { title: string; ids: Source[] }[] = [
        { title: t.conversations, ids: ["agent-sessions", "wechat", "audio"] },
        { title: t.desktopEvents, ids: ["browser", "screen", "ocr"] },
      ];
      return <>
        <header className="settings-page-heading settings-source-list-heading">
          <h1>{t.sources}</h1>
          {snapshot && (!wechatAdded || extensions) && <button type="button" className="text-button" disabled={busy} onClick={() => choose("add")}>
            <Plus size={14} aria-hidden="true" /> {t.addSource}
          </button>}
        </header>
        {groups.map(({ title, ids }) => <Section title={title} key={title}>{ids.filter(id => id !== "wechat" || wechatAdded).map(id => {
          const current = status(id);
          return <Row key={id} title={<button type="button" className="settings-source-link" aria-label={titles[id]} aria-description={current.summary} onClick={() => choose(id)}>
            <span className="settings-source-label">{titles[id]}
              {current.summary && <span className={current.error ? "row-sub attention" : "row-sub"}>{current.summary}</span>}
            </span>
            {current.time && <span className="row-sub">{current.time}</span>}
            <CaretRight size={14} aria-hidden="true" />
          </button>}>{toggle(id, current.enabled)}</Row>;
        })}</Section>)}
        {!!extensions?.items.length && <Section title={t.l("本地文件插件", "Local file plugins")}>
          {extensions.items.map(item => {
            const summary = extensionStatus(item, Boolean(snapshot?.paused), lang);
            const time = dateTime(item.lastRunAt, lang);
            return <Row key={item.id} title={<button type="button" className="settings-source-link"
              aria-label={item.name} aria-description={summary} onClick={() => choose({ extension: item.id })}>
              <span className="settings-source-label">{item.name}
                <span className={item.enabled && item.error ? "row-sub attention" : "row-sub"}>{summary}</span>
              </span>
              {time && <span className="row-sub">{time}</span>}
              <CaretRight size={14} aria-hidden="true" />
            </button>}>
              <Switch label={item.name} checked={item.enabled} disabled={busy || !extensions.available && !item.enabled}
                change={() => void run(async () => {
                  await api.manageExtension({ action: "enable", id: item.id, enabled: !item.enabled });
                  update(await api.status());
                })} />
            </Row>;
          })}
        </Section>}
      </>;
    }

    const adding = page === "add";
    const extension = typeof page === "object" ? extensions?.items.find(item => item.id === page.extension) : undefined;
    const openExtension = (id: string) => choose({ extension: id });
    const heading = <div className="settings-source-heading">
      <button type="button" className="text-button neutral" disabled={adding && busy} onClick={() => choose(undefined)}>
        <CaretLeft size={12} aria-hidden="true" /> {t.l("全部数据源", "All sources")}
      </button>
      <h2>{adding ? t.addSource : typeof page === "string" ? titles[page] : extension?.name}</h2>
    </div>;
    if (adding) return <>
      {heading}
      {!wechatAdded && <Section>
        <Row title={titles.wechat} detail={notes.wechat}>
          <button type="button" className="text-button" disabled={busy || !snapshot || wechatAdded}
            onClick={() => void run(async () => {
              update(await api.source("wechat", true));
              choose(undefined);
            })}>{t.addAndEnableSource}</button>
        </Row>
      </Section>}
      {extensions && <SettingsExtensions key="add" lang={lang} snapshot={snapshot} update={update}
        close={() => choose(undefined)} open={openExtension} />}
    </>;

    if (typeof page === "object") return <>{heading}{extension && <SettingsExtensions key={extension.id}
      lang={lang} snapshot={snapshot} source={extension} update={update} close={() => choose(undefined)} open={openExtension} />}</>;

    const source = page;
    const selected = status(source);
    return <>
      {heading}
      <Section>
        <Row title={titles[source]} detail={notes[source]}>{toggle(source, selected.enabled)}</Row>
      </Section>
      {source === "audio" ? <AudioDetail lang={lang} ready={snapshot?.hub.state === "running"} audio={snapshot?.audio} busy={busy} run={run} />
        : source === "ocr" ? selected.enabled && snapshot && snapshot.screen.ocrLanguage !== "chinese" && <Section>
          <Row title={snapshot.screen.ocrLanguage === "none" ? t.addRecognizer : t.addChinese}>
            <button type="button" className="text-button" disabled={busy} onClick={() => void run(api.openLanguageSettings)}>{t.openLanguageSettings}</button>
          </Row>
        </Section> : source === "wechat" ? selected.enabled && <Section>
          <Row title={t.wechatLastRead} detail={selected.time || s.notRunYet} />
          {selected.result && <Row title={t.result} detail={<span className={selected.error ? "attention" : undefined} role="status">{selected.result}</span>} />}
        </Section> : selected.enabled && <Section>
          <Row title={t.lastRun} detail={selected.time || s.notRunYet}>
            <button type="button" className="text-button" disabled={busy || selected.active || snapshot?.paused || snapshot?.hub.state !== "running"}
              onClick={() => void run(async () => {
                const next = await api.runSource(source);
                update(next);
                if (source === "screen") {
                  const sent = next.screen.acceptedTotal - (snapshot?.screen.acceptedTotal ?? 0);
                  setScreenRun({ time: new Date().toISOString(), result: sent > 0 ? s.addedRecords(sent) : s.noNewRecords });
                }
              })}>{selected.active || busy ? s.syncing : t.run}</button>
          </Row>
          {selected.result && <Row title={t.result} detail={<span className={selected.error ? "attention" : undefined} role="status">{selected.result}</span>} />}
          {source === "agent-sessions" && <Row title={t.supportedTools} detail={AGENT_SESSIONS.map(tool => tool.label).join(lang === "zh" ? "、" : ", ")} />}
        </Section>}
    </>;
  }}</Actions>;
}
