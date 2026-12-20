import { useState } from "react";
import { api } from "../api";
import type { AudioRun } from "../backendTypes";
import { audioWords } from "../audioWords";
import { ConfirmDialog } from "../ConfirmDialog";
import type { Lang } from "../i18n";
import { LinkRow, Message, Row, Section } from "./controls";
import { audioInterruption, interruptionIntervals } from "../captureStatus";
import { useSettings } from "./pages";
import { modeLabel, transcriptionTitle } from "./Transcription";
import { useTranscription } from "./TranscriptionApi";
import { useResource } from "../useResource";
import { settingsWords } from "../words";

/** The Recording source: which microphone, how long original audio is kept, and a way to delete all of it. */
export function AudioDetail({ lang, ready, paused, audio, busy, run }: {
  lang: Lang; ready: boolean; paused: boolean; audio?: AudioRun; busy: boolean; run: (operation: () => Promise<void>) => Promise<void>;
}) {
  const t = audioWords(lang), { l } = settingsWords(lang);
  const { open } = useSettings();
  const { status: transcription } = useTranscription();
  const [revision, refresh] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [scheduled, setScheduled] = useState(false);
  const kept = useResource("audio-retention", api.audioRetention, 0, ready).data;
  const microphones = useResource("audio-microphones", api.microphones, 5_000, true, revision);
  const issue = !paused && audioInterruption(audio, lang);
  const intervals = paused ? [] : interruptionIntervals(audio, lang);
  // The Mac's order: problems, then what to do about an interruption, then when it happened. While paused only
  // storage and upkeep failures matter.
  const problems = audio ? (paused ? t.maintenanceProblems(audio) : t.problems(audio)) : [];
  const storedSetting = microphones.data?.setting;
  const setting = !storedSetting || storedSetting === "auto" ? "builtin" : storedSetting;
  const devices = microphones.data?.devices ?? [];
  const known = setting === "builtin" || setting === "system" || devices.some(device => device.id === setting);
  return <>
    <Section title={t.inputDevice}>
      <Row title={t.microphone} detail={audio?.micDevice ?? undefined}>
        <select className="value-select" aria-label={t.microphone} value={setting} disabled={busy || !microphones.data}
          onChange={event => void run(async () => { await api.setMicrophone(event.target.value); refresh(n => n + 1); })}>
          <option value="builtin">{devices.some(device => device.built_in) ? t.builtIn : t.automatic}</option>
          <option value="system">{t.system}</option>
          {devices.map(device => <option key={device.id} value={device.id}>{device.name}</option>)}
          {microphones.data && !microphones.data.listed && <option value="" disabled>{t.cantListDevices}</option>}
          {!known && <option value={setting} disabled>{t.disconnected}</option>}
        </select>
      </Row>
      {!paused && audio?.micIssue === "blocked" && <Row title={l("麦克风权限", "Microphone access")}>
        <span className="attention">{l("未授权", "Not granted")}</span>
        <button type="button" className="button" disabled={busy}
          onClick={() => void run(api.openMicrophoneSettings)}>{t.openPrivacy}</button>
      </Row>}
      {problems.map(text => <Message key={text} attention={text !== t.downloadingSpeechModel}>{text}</Message>)}
      {issue && <Message attention>{issue.guidance}</Message>}
      {intervals.map(text => <Message key={text}>{text}</Message>)}
    </Section>
    <Section>
      <LinkRow title={transcriptionTitle(lang)} value={transcription ? modeLabel(lang, transcription.settings.mode) : undefined}
        open={() => open({ page: "transcription" })} />
    </Section>
    <Section footer={scheduled ? <span role="status">{t.scheduled}</span> : undefined}>
      <LinkRow title={t.originalRetention} value={kept === undefined ? undefined : kept === 0 ? t.never : l(`${kept} 天`, kept === 1 ? "1 day" : `${kept} days`)}
        open={() => open({ page: "audioRetention" })} />
      <Row title={l("全部原始音频", "All original audio")}>
        <button type="button" className="link attention" disabled={busy || !ready} onClick={() => setConfirm(true)}>{l("删除…", "Delete…")}</button>
      </Row>
    </Section>
    {confirm && <ConfirmDialog title={t.confirmDelete} close={() => setConfirm(false)}>
      <p>{t.deleteNote}</p>
      <div className="dialog-actions">
        <button type="button" className="button" autoFocus onClick={() => setConfirm(false)}>{t.cancel}</button>
        <button type="button" className="button attention" disabled={busy}
          onClick={() => void run(async () => { await api.purgeAudio(); setScheduled(true); setConfirm(false); })}>{t.delete}</button>
      </div>
    </ConfirmDialog>}
  </>;
}
