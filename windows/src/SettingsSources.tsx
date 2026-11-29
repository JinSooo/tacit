import { useState } from "react";
import { CaretRight } from "@phosphor-icons/react";
import { AGENT_SESSIONS } from "../../packages/record/agent-tools";
import { api } from "./api";
import { audioWords } from "./audioWords";
import type { Source, StatusSnapshot } from "./backendTypes";
import { stringsFor, type Lang } from "./i18n";
import { AudioDetail } from "./SettingsAudio";
import { Actions, dateTime, Row, Section, Switch } from "./SettingsControls";
import { settingsWords } from "./words";

const sourceKeys = { "agent-sessions": "agentSessions", browser: "browser", screen: "screen" } as const;
export function Sources({ lang, snapshot, update }: { lang: Lang; snapshot?: StatusSnapshot; update: (snapshot: StatusSnapshot) => void }) {
  const t = settingsWords(lang);
  const s = stringsFor(lang);
  const [source, choose] = useState<Source>("agent-sessions");
  const [screenRun, setScreenRun] = useState<{ time: string; result: string }>();
  const titles = { "agent-sessions": s.aiSessions, browser: s.browser, screen: s.screen, ocr: s.screenText, audio: s.audio, wechat: s.wechat };
  const ocrLanguageStatus = { chinese: s.recording, english: t.englishOnly, other: t.noChineseRecognition, none: t.noRecognizer };
  const a = audioWords(lang);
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
  const selected = status(source);
  return <Actions lang={lang}>{(run, busy) => <div className="settings-sources">
    <div>{([ [t.conversations, ["agent-sessions", "wechat", "audio"]], [t.desktopEvents, ["browser", "screen", "ocr"]] ] as [string, Source[]][]).map(([title, ids]) =>
      <Section title={title} key={title}>{ids.map(id => {
        const current = status(id);
        return <Row key={id} title={<button type="button" className="settings-source-link" aria-pressed={source === id} onClick={() => choose(id)}>
          {titles[id]}<CaretRight size={12} aria-hidden="true" />
        </button>} detail={<span className={current.error ? "attention" : undefined}>{current.summary}</span>}>
          <Switch label={titles[id]} checked={current.enabled ?? false} disabled={busy || !snapshot}
            change={() => void run(async () => update(await api.source(id, !current.enabled)))} />
        </Row>;
      })}</Section>)}</div>
    {source === "audio" ? <div>
      <Section title={titles[source]}><Row title={a.note} /></Section>
      <AudioDetail lang={lang} ready={snapshot?.hub.state === "running"} audio={snapshot?.audio} busy={busy} run={run} />
    </div> : source === "ocr" ? <Section title={titles[source]}>
      <Row title={t.screenTextNote} />
      {snapshot && snapshot.screen.ocrLanguage !== "chinese" && <Row title={snapshot.screen.ocrLanguage === "none" ? t.addRecognizer : t.addChinese}>
        <button type="button" className="text-button" disabled={busy} onClick={() => void run(api.openLanguageSettings)}>{t.openLanguageSettings}</button>
      </Row>}
    </Section> : source === "wechat" ? <Section title={titles[source]}>
      <Row title={t.wechatLastRead} detail={selected.time || s.notRunYet} />
      {selected.enabled && selected.result && <Row title={t.result} detail={<span className={selected.error ? "attention" : undefined} role="status">{selected.result}</span>} />}
    </Section> : <Section title={titles[source]}>
      <Row title={t.lastRun} detail={selected.time || s.notRunYet}>
        <button type="button" className="text-button" disabled={busy || !selected.enabled || selected.active || snapshot?.paused || snapshot?.hub.state !== "running"}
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
  </div>}</Actions>;
}
